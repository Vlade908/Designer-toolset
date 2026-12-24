from __future__ import annotations

import gc
import hashlib
import io
import json
import uuid
from collections.abc import Callable
from pathlib import Path
from typing import Any, Literal, Protocol

import numpy as np
from numpy.typing import NDArray
from PIL import Image

from gdet_worker.contracts import (
    BoundingBox,
    JobMessage,
    JobResult,
    LayerProvenance,
    Offset,
)
from gdet_worker.stub_engine import JobCancelledError, StubExecutionOutput

IMAGENET_MEAN = np.array([0.485, 0.456, 0.406], dtype=np.float32).reshape(1, 1, 3)
IMAGENET_STD = np.array([0.229, 0.224, 0.225], dtype=np.float32).reshape(1, 1, 3)
BIREFNET_INPUT_SIZE = (1024, 1024)
MODEL_NAME = "birefnet-fp16"
MODEL_VERSION = "1.0"


class ModelIntegrityError(RuntimeError):
    """Falha na verificação SHA-256 ou ausência do arquivo de peso local."""


class InferenceOomError(RuntimeError):
    """Erro de memória VRAM/RAM recuperável (aciona estorno automático da cota)."""


class UnsupportedOperationError(RuntimeError):
    """Operação ainda não suportada pela engine ativa."""


class OnnxInputMeta(Protocol):
    name: str
    type: str


class OnnxSessionLike(Protocol):
    def get_inputs(self) -> list[OnnxInputMeta]: ...

    def get_providers(self) -> list[str]: ...

    def run(
        self,
        output_names: list[str] | None,
        input_feed: dict[str, NDArray[Any]],
    ) -> list[NDArray[Any]]: ...


def compute_sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as fh:
        while chunk := fh.read(1024 * 1024):
            digest.update(chunk)
    return digest.hexdigest()


def resolve_expected_sha256(
    model_path: Path,
    manifest_path: Path | None,
    env_sha256: str | None,
) -> str:
    if env_sha256:
        return env_sha256.strip().lower()

    if manifest_path is None or not manifest_path.is_file():
        msg = f"Manifest SHA-256 ausente: {manifest_path}"
        raise ModelIntegrityError(msg)

    raw = json.loads(manifest_path.read_text(encoding="utf-8"))
    models = raw.get("models", {})
    # Procura por chave relativa (ex.: birefnet/model_fp16.onnx) ou nome base.
    rel_key = f"{model_path.parent.name}/{model_path.name}"
    entry = models.get(rel_key) or models.get(model_path.name)
    if not isinstance(entry, dict) or not isinstance(entry.get("sha256"), str):
        msg = f"Entrada SHA-256 nao encontrada no manifest para {rel_key}"
        raise ModelIntegrityError(msg)
    return str(entry["sha256"]).strip().lower()


def verify_model_sha256(model_path: Path, expected_sha256: str) -> str:
    if not model_path.is_file():
        msg = f"Peso do modelo nao encontrado: {model_path}"
        raise ModelIntegrityError(msg)
    actual = compute_sha256(model_path)
    if actual != expected_sha256.strip().lower():
        msg = (
            f"Hash SHA-256 invalido para {model_path.name}: "
            f"esperado={expected_sha256[:12]}... atual={actual[:12]}..."
        )
        raise ModelIntegrityError(msg)
    return actual


def preprocess_birefnet(
    image: Image.Image,
    target_size: tuple[int, int] = BIREFNET_INPUT_SIZE,
    dtype: Any = np.float32,
) -> NDArray[Any]:
    """Converte para RGB, redimensiona para 1024x1024, normaliza ImageNet e retorna NCHW."""
    rgb = image.convert("RGB").resize(target_size, Image.Resampling.BILINEAR)
    arr = np.asarray(rgb, dtype=np.float32) / 255.0
    normalized = (arr - IMAGENET_MEAN) / IMAGENET_STD
    chw = np.transpose(normalized, (2, 0, 1))
    nchw = np.expand_dims(chw, axis=0)
    return np.ascontiguousarray(nchw.astype(dtype, copy=False))


def postprocess_birefnet(
    raw_output: NDArray[Any],
    original_size: tuple[int, int],
) -> Image.Image:
    """Converte logits ou probabilidades em máscara alpha RGBA preservando dimensões originais."""
    mask = np.asarray(raw_output, dtype=np.float32)
    mask = np.squeeze(mask)
    if mask.ndim != 2:
        msg = f"Shape inesperado na saida do BiRefNet: {raw_output.shape}"
        raise ValueError(msg)

    # Se a saída contiver logits (fora de [0, 1]), aplica sigmoid numericamente estável.
    if float(np.min(mask)) < -0.05 or float(np.max(mask)) > 1.05:
        clipped_logits = np.clip(mask, -40.0, 40.0)
        mask = 1.0 / (1.0 + np.exp(-clipped_logits))

    alpha_u8 = np.clip(mask * 255.0, 0.0, 255.0).astype(np.uint8)
    alpha_img = Image.fromarray(alpha_u8)
    if alpha_img.size != original_size:
        alpha_img = alpha_img.resize(original_size, Image.Resampling.BILINEAR)

    rgba_mask = Image.new("RGBA", original_size, color=(255, 255, 255, 0))
    rgba_mask.putalpha(alpha_img)
    return rgba_mask


def _is_oom_error(exc: Exception) -> bool:
    text = str(exc).lower()
    return any(
        token in text
        for token in (
            "out of memory",
            "bfc_arena",
            "bfcarena",
            "cudaerrormemoryallocation",
            "failed to allocate",
            "cublas_status_alloc_failed",
        )
    )


def _create_onnx_session(
    model_path: Path,
    device: Literal["auto", "cuda", "cpu"],
    cuda_mem_limit_mb: int,
) -> OnnxSessionLike:
    import onnxruntime as ort

    # Carrega DLLs CUDA/cuDNN instaladas via pip (wheels nvidia-*-cu12) quando suportado.
    if hasattr(ort, "preload_dlls"):
        try:
            ort.preload_dlls()
        except Exception:  # noqa: S110
            pass

    available = set(ort.get_available_providers())
    providers: list[Any] = []
    if device in {"auto", "cuda"} and "CUDAExecutionProvider" in available:
        providers.append(
            (
                "CUDAExecutionProvider",
                {
                    "gpu_mem_limit": int(cuda_mem_limit_mb) * 1024 * 1024,
                    "arena_extend_strategy": "kSameAsRequested",
                    "cudnn_conv_algo_search": "HEURISTIC",
                    "do_copy_in_default_stream": "1",
                },
            )
        )
    elif device == "cuda" and "CUDAExecutionProvider" not in available:
        msg = "BIREFNET_DEVICE=cuda solicitado, mas CUDAExecutionProvider nao esta disponivel."
        raise RuntimeError(msg)

    providers.append("CPUExecutionProvider")

    opts = ort.SessionOptions()
    opts.graph_optimization_level = ort.GraphOptimizationLevel.ORT_ENABLE_ALL
    # Mem pattern reduz fragmentacao e pico de VRAM no decoder ASPP do BiRefNet (1024x1024).
    opts.enable_mem_pattern = True

    session: OnnxSessionLike = ort.InferenceSession(
        str(model_path),
        sess_options=opts,
        providers=providers,
    )
    return session


class BiRefNetEngine:
    """Engine real de remoção de fundo com BiRefNet ONNX FP16 (MIT) e saída alpha não destrutiva."""

    def __init__(
        self,
        model_path: str | Path,
        *,
        manifest_path: str | Path | None = None,
        expected_sha256: str | None = None,
        device: Literal["auto", "cuda", "cpu"] = "auto",
        cuda_mem_limit_mb: int = 4096,
        session: OnnxSessionLike | None = None,
    ) -> None:
        self._model_path = Path(model_path)
        self._device = device
        self._cuda_mem_limit_mb = cuda_mem_limit_mb

        if session is not None:
            self._session: OnnxSessionLike | None = session
        else:
            expected = resolve_expected_sha256(
                self._model_path,
                Path(manifest_path) if manifest_path else None,
                expected_sha256,
            )
            verify_model_sha256(self._model_path, expected)
            self._session = _create_onnx_session(
                self._model_path,
                device=self._device,
                cuda_mem_limit_mb=self._cuda_mem_limit_mb,
            )

        input_meta = self._session.get_inputs()[0]
        self._input_name = input_meta.name
        self._input_dtype: Any = np.float16 if "float16" in input_meta.type else np.float32

    @property
    def active_providers(self) -> list[str]:
        if self._session is None:
            return []
        return list(self._session.get_providers())

    def close(self) -> None:
        self._session = None
        gc.collect()

    def run(
        self,
        job: JobMessage,
        sanitized_source_bytes: bytes,
        *,
        on_progress: Callable[[str, int], None],
        is_cancelled: Callable[[], bool],
        mask_bytes: bytes | None = None,
    ) -> StubExecutionOutput:
        del mask_bytes
        if job.operation != "remove_bg":
            msg = f"BiRefNetEngine suporta apenas 'remove_bg' (recebido: {job.operation!r})."
            raise UnsupportedOperationError(msg)
        if self._session is None:
            msg = "Sessao ONNX do BiRefNet ja foi encerrada."
            raise RuntimeError(msg)

        tensor: NDArray[Any] | None = None
        raw_out: NDArray[Any] | None = None
        try:
            if is_cancelled():
                raise JobCancelledError(f"job {job.job_id} cancelado antes da carga")
            on_progress("loading_sanitized_input", 15)

            with Image.open(io.BytesIO(sanitized_source_bytes)) as src:
                original_size = src.size
                if is_cancelled():
                    raise JobCancelledError(f"job {job.job_id} cancelado no preprocessamento")
                on_progress("preprocessing_1024", 35)
                tensor = preprocess_birefnet(src, BIREFNET_INPUT_SIZE, dtype=self._input_dtype)

            if is_cancelled():
                raise JobCancelledError(f"job {job.job_id} cancelado antes da inferencia")
            on_progress("birefnet_inference", 70)

            try:
                outputs = self._session.run(None, {self._input_name: tensor})
            except Exception as exc:
                if _is_oom_error(exc):
                    raise InferenceOomError("INFERENCE_OOM") from exc
                raise

            if not outputs:
                msg = "Sessao ONNX do BiRefNet retornou lista de saidas vazia."
                raise RuntimeError(msg)
            raw_out = outputs[0]

            if is_cancelled():
                raise JobCancelledError(f"job {job.job_id} cancelado antes do encode")
            on_progress("encoding_alpha_mask", 90)

            rgba_mask = postprocess_birefnet(raw_out, original_size)
            buf = io.BytesIO()
            rgba_mask.save(buf, format="PNG")
            out_bytes = buf.getvalue()
            digest = hashlib.sha256(out_bytes).hexdigest()

            asset_id = str(uuid.uuid4())
            object_key = f"results/birefnet/{asset_id}.png"
            result = JobResult(
                layerType="mask",
                assetId=asset_id,
                objectKey=object_key,
                mimeType="image/png",
                sha256=digest,
                offset=Offset(x=0, y=0),
                boundingBox=BoundingBox(width=original_size[0], height=original_size[1]),
                provenance=LayerProvenance(
                    model=MODEL_NAME,
                    modelVersion=MODEL_VERSION,
                    executionMode="server",
                ),
            )
            return StubExecutionOutput(object_bytes=out_bytes, result=result)
        finally:
            # Liberação explícita de buffers intermediários entre jobs para evitar crescimento RAM.
            del tensor
            del raw_out
            gc.collect()
