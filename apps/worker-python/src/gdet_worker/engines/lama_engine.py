from __future__ import annotations

import gc
import hashlib
import io
import uuid
from collections.abc import Callable
from pathlib import Path
from typing import Any, Literal

import numpy as np
from numpy.typing import NDArray
from PIL import Image, ImageFilter

from gdet_worker.contracts import (
    BoundingBox,
    JobMessage,
    JobResult,
    LayerProvenance,
    NormalizedRoi,
    Offset,
)
from gdet_worker.engines.birefnet_engine import (
    InferenceOomError,
    OnnxSessionLike,
    UnsupportedOperationError,
    _create_onnx_session,
    _is_oom_error,
    resolve_expected_sha256,
    verify_model_sha256,
)
from gdet_worker.stub_engine import JobCancelledError, StubExecutionOutput, compute_inpaint_roi_box

LAMA_INPUT_SIZE = (512, 512)
MODEL_NAME = "lama-fp32"
MODEL_VERSION = "1.0"


def extract_mask_and_roi_box(
    orig_size: tuple[int, int],
    mask_bytes: bytes | None,
    normalized_roi: NormalizedRoi | None,
    padding_px: int,
) -> tuple[NDArray[np.uint8], tuple[int, int, int, int]]:
    """Extrai máscara binária uint8 (0 ou 255) e caixa ROI expandida + alinhada a múltiplo de 8."""
    orig_w, orig_h = orig_size
    if mask_bytes is not None:
        with Image.open(io.BytesIO(mask_bytes)) as m_img:
            rgba = m_img.convert("RGBA")
            if rgba.size != orig_size:
                rgba = rgba.resize(orig_size, Image.Resampling.NEAREST)
            rgba_arr = np.asarray(rgba, dtype=np.uint8)
        # Aceita máscara pintada via canal alpha (PNG transparente) ou luminância (preto/branco).
        alpha = rgba_arr[:, :, 3]
        gray = rgba_arr[:, :, :3].mean(axis=2)
        if int(alpha.min()) < 255:
            active = (alpha >= 128) & (gray >= 32)
        else:
            active = gray >= 128

        ys, xs = np.nonzero(active)
        if len(xs) == 0 or len(ys) == 0:
            msg = "EMPTY_INPAINT_MASK"
            raise ValueError(msg)

        full_mask = np.where(active, np.uint8(255), np.uint8(0))
        x0 = int(xs.min())
        x1 = int(xs.max()) + 1
        y0 = int(ys.min())
        y1 = int(ys.max()) + 1

        left = max(0, x0 - padding_px)
        top = max(0, y0 - padding_px)
        right = min(orig_w, x1 + padding_px)
        bottom = min(orig_h, y1 + padding_px)

        w = max(8, right - left)
        h = max(8, bottom - top)
        aligned_w = min(orig_w, ((w + 7) // 8) * 8)
        aligned_h = min(orig_h, ((h + 7) // 8) * 8)
        if left + aligned_w > orig_w:
            left = max(0, orig_w - aligned_w)
        if top + aligned_h > orig_h:
            top = max(0, orig_h - aligned_h)
        return full_mask[top : top + aligned_h, left : left + aligned_w], (
            left,
            top,
            aligned_w,
            aligned_h,
        )

    left, top, aligned_w, aligned_h = compute_inpaint_roi_box(
        orig_w, orig_h, normalized_roi, padding_px
    )
    roi_mask = np.zeros((aligned_h, aligned_w), dtype=np.uint8)
    roi_r = normalized_roi or NormalizedRoi(x=0.25, y=0.25, width=0.5, height=0.5)
    rx0 = max(0, int(roi_r.x * orig_w) - left)
    ry0 = max(0, int(roi_r.y * orig_h) - top)
    rx1 = min(aligned_w, int((roi_r.x + roi_r.width) * orig_w) - left)
    ry1 = min(aligned_h, int((roi_r.y + roi_r.height) * orig_h) - top)
    roi_mask[ry0:ry1, rx0:rx1] = 255
    return roi_mask, (left, top, aligned_w, aligned_h)


def build_feathered_alpha(roi_mask_u8: NDArray[np.uint8], feather_px: int) -> NDArray[np.uint8]:
    """Suaviza apenas a borda externa da máscara mantendo núcleo 255 e fundo distante 0."""
    if feather_px <= 0:
        return roi_mask_u8
    img = Image.fromarray(roi_mask_u8)
    dilated = img.filter(ImageFilter.MaxFilter(size=5))
    blurred = dilated.filter(ImageFilter.GaussianBlur(radius=float(feather_px)))
    blurred_arr = np.asarray(blurred, dtype=np.uint8)
    combined: NDArray[np.uint8] = np.maximum(roi_mask_u8, blurred_arr)
    return combined


def preprocess_lama(
    roi_rgb: Image.Image,
    roi_mask_u8: NDArray[np.uint8],
    *,
    image_dtype: Any = np.float32,
    mask_dtype: Any = np.float32,
) -> tuple[NDArray[Any], NDArray[Any]]:
    """Prepara tensores `image` [1,3,512,512] e `mask` [1,1,512,512] para o LaMa ONNX."""
    img_512 = roi_rgb.convert("RGB").resize(LAMA_INPUT_SIZE, Image.Resampling.BILINEAR)
    img_arr = np.asarray(img_512, dtype=np.float32) / 255.0
    img_nchw = np.expand_dims(np.transpose(img_arr, (2, 0, 1)), axis=0)

    mask_512 = Image.fromarray(roi_mask_u8).resize(LAMA_INPUT_SIZE, Image.Resampling.NEAREST)
    mask_bin = (np.asarray(mask_512, dtype=np.float32) >= 128.0).astype(np.float32)
    mask_nchw = mask_bin[np.newaxis, np.newaxis, :, :]

    return (
        np.ascontiguousarray(img_nchw.astype(image_dtype, copy=False)),
        np.ascontiguousarray(mask_nchw.astype(mask_dtype, copy=False)),
    )


def postprocess_lama(raw_output: NDArray[Any], roi_size: tuple[int, int]) -> Image.Image:
    """Converte saída [1,3,512,512] (em [0,1] ou [0,255]) para RGB no tamanho do ROI."""
    out = np.asarray(raw_output, dtype=np.float32)
    out = np.squeeze(out)
    if out.ndim != 3 or out.shape[0] != 3:
        msg = f"Shape inesperado na saida do LaMa: {raw_output.shape}"
        raise ValueError(msg)

    if float(np.max(out)) > 1.5:
        out = out / 255.0

    hwc = np.transpose(np.clip(out, 0.0, 1.0), (1, 2, 0))
    u8 = np.rint(hwc * 255.0).astype(np.uint8)
    result_img = Image.fromarray(u8)
    if result_img.size != roi_size:
        result_img = result_img.resize(roi_size, Image.Resampling.LANCZOS)
    return result_img


class LaMaEngine:
    """Engine de Remoção de Objetos / Limpeza (Inpainting) via LaMa ONNX (Apache-2.0)."""

    def __init__(
        self,
        model_path: str | Path,
        *,
        manifest_path: str | Path | None = None,
        expected_sha256: str | None = None,
        device: Literal["auto", "cuda", "cpu"] = "auto",
        cuda_mem_limit_mb: int = 5632,
        padding_px: int = 128,
        feather_px: int = 8,
        session: OnnxSessionLike | None = None,
    ) -> None:
        self._model_path = Path(model_path)
        self._device = device
        self._cuda_mem_limit_mb = cuda_mem_limit_mb
        self._padding_px = max(16, padding_px)
        self._feather_px = max(0, feather_px)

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

        inputs = self._session.get_inputs()
        if len(inputs) < 2:
            msg = f"LaMa ONNX requer 2 entradas (image e mask), encontradas {len(inputs)}."
            raise RuntimeError(msg)

        # Mapeia nomes de entrada de forma resiliente (ex.: "image"/"mask").
        image_meta = next((m for m in inputs if "mask" not in m.name.lower()), inputs[0])
        mask_meta = next((m for m in inputs if m.name != image_meta.name), inputs[1])

        self._image_input_name = image_meta.name
        self._mask_input_name = mask_meta.name
        self._image_dtype: Any = np.float16 if "float16" in image_meta.type else np.float32
        self._mask_dtype: Any = np.float16 if "float16" in mask_meta.type else np.float32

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
        if job.operation != "inpaint":
            msg = f"LaMaEngine suporta apenas 'inpaint' (recebido: {job.operation!r})."
            raise UnsupportedOperationError(msg)
        if self._session is None:
            msg = "Sessao ONNX do LaMa ja foi encerrada."
            raise RuntimeError(msg)

        padding = int(job.params.get("paddingPx", self._padding_px))
        feather = int(job.params.get("blendFeatherPx", self._feather_px))

        try:
            if is_cancelled():
                raise JobCancelledError(f"job {job.job_id} cancelado antes da carga")
            on_progress("loading_sanitized_input", 15)

            with Image.open(io.BytesIO(sanitized_source_bytes)) as src:
                src_rgb = src.convert("RGB")
                orig_size = src_rgb.size
                roi_mask_u8, (left, top, box_w, box_h) = extract_mask_and_roi_box(
                    orig_size,
                    mask_bytes,
                    job.normalized_roi,
                    max(0, padding),
                )
                roi_rgb = src_rgb.crop((left, top, left + box_w, top + box_h))

            if is_cancelled():
                raise JobCancelledError(f"job {job.job_id} cancelado no recorte ROI")
            on_progress("extracting_roi_512", 35)

            image_tensor, mask_tensor = preprocess_lama(
                roi_rgb,
                roi_mask_u8,
                image_dtype=self._image_dtype,
                mask_dtype=self._mask_dtype,
            )

            if is_cancelled():
                raise JobCancelledError(f"job {job.job_id} cancelado antes da inferencia")
            on_progress("lama_inference", 70)

            try:
                outputs = self._session.run(
                    None,
                    {
                        self._image_input_name: image_tensor,
                        self._mask_input_name: mask_tensor,
                    },
                )
            except Exception as exc:
                if _is_oom_error(exc):
                    raise InferenceOomError("INFERENCE_OOM") from exc
                raise
            finally:
                del image_tensor, mask_tensor

            if not outputs:
                msg = "Sessao ONNX do LaMa retornou saida vazia."
                raise RuntimeError(msg)

            if is_cancelled():
                raise JobCancelledError(f"job {job.job_id} cancelado antes do feathering")
            on_progress("feathering_patch_layer", 90)

            inpainted_rgb = postprocess_lama(outputs[0], (box_w, box_h))
            feathered_alpha = build_feathered_alpha(roi_mask_u8, max(0, feather))
            patch_rgba = inpainted_rgb.convert("RGBA")
            patch_rgba.putalpha(Image.fromarray(feathered_alpha))

            buf = io.BytesIO()
            patch_rgba.save(buf, format="PNG")
            out_bytes = buf.getvalue()
            digest = hashlib.sha256(out_bytes).hexdigest()

            asset_id = str(uuid.uuid4())
            object_key = f"results/lama/{asset_id}.png"
            result = JobResult(
                layerType="patch",
                assetId=asset_id,
                objectKey=object_key,
                mimeType="image/png",
                sha256=digest,
                offset=Offset(x=left, y=top),
                boundingBox=BoundingBox(width=box_w, height=box_h),
                provenance=LayerProvenance(
                    model=MODEL_NAME,
                    modelVersion=MODEL_VERSION,
                    executionMode="server",
                ),
            )
            return StubExecutionOutput(object_bytes=out_bytes, result=result)
        finally:
            gc.collect()
