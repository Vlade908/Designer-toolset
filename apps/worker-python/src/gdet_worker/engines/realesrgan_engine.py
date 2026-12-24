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
from PIL import Image

from gdet_worker.contracts import (
    BoundingBox,
    JobMessage,
    JobResult,
    LayerProvenance,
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
from gdet_worker.stub_engine import JobCancelledError, StubExecutionOutput
from gdet_worker.tiling import (
    TiledUpscaleAccumulator,
    compute_tile_grid,
    make_feather_weight_2d,
)

MODEL_NAME = "realesrgan-x4plus-fp16"
MODEL_VERSION = "1.0"
NATIVE_SCALE = 4
MIN_TILE_DIM = 16


def preprocess_realesrgan_tile(
    tile_rgb: NDArray[np.uint8], dtype: Any = np.float16
) -> NDArray[Any]:
    """Converte tile RGB uint8 (H, W, 3) em tensor NCHW float [0, 1]."""
    arr = tile_rgb.astype(np.float32) / 255.0
    chw = np.transpose(arr, (2, 0, 1))
    nchw = np.expand_dims(chw, axis=0)
    return np.ascontiguousarray(nchw.astype(dtype, copy=False))


def postprocess_realesrgan_tile(raw_output: NDArray[Any]) -> NDArray[np.float32]:
    """Converte saída NCHW (1, 3, 4H, 4W) para HWC float32 em [0, 1]."""
    out = np.asarray(raw_output, dtype=np.float32)
    out = np.squeeze(out)
    if out.ndim != 3 or out.shape[0] != 3:
        msg = f"Shape inesperado na saida do Real-ESRGAN: {raw_output.shape}"
        raise ValueError(msg)
    hwc = np.transpose(out, (1, 2, 0))
    clipped: NDArray[np.float32] = np.clip(hwc, 0.0, 1.0).astype(np.float32, copy=False)
    return clipped


class RealEsrganEngine:
    """Engine de Super Resolution Real-ESRGAN x4plus FP16 (BSD-3-Clause) com tiling + Hann."""

    def __init__(
        self,
        model_path: str | Path,
        *,
        manifest_path: str | Path | None = None,
        expected_sha256: str | None = None,
        device: Literal["auto", "cuda", "cpu"] = "auto",
        cuda_mem_limit_mb: int = 5632,
        tile_size: int = 256,
        tile_overlap: int = 32,
        session: OnnxSessionLike | None = None,
    ) -> None:
        self._model_path = Path(model_path)
        self._device = device
        self._cuda_mem_limit_mb = cuda_mem_limit_mb
        self._tile_size = min(512, max(64, tile_size))
        self._tile_overlap = max(0, min(tile_overlap, self._tile_size // 2))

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
        if job.operation != "upscale":
            msg = f"RealEsrganEngine suporta apenas 'upscale' (recebido: {job.operation!r})."
            raise UnsupportedOperationError(msg)
        if self._session is None:
            msg = "Sessao ONNX do Real-ESRGAN ja foi encerrada."
            raise RuntimeError(msg)

        raw_factor = int(job.params.get("scaleFactor", 2))
        target_factor = 4 if raw_factor == 4 else 2

        try:
            if is_cancelled():
                raise JobCancelledError(f"job {job.job_id} cancelado antes da carga")
            on_progress("loading_sanitized_input", 10)

            with Image.open(io.BytesIO(sanitized_source_bytes)) as src:
                rgba = src.convert("RGBA")
                orig_w, orig_h = rgba.size
                alpha_channel = rgba.getchannel("A")
                has_transparency = int(np.asarray(alpha_channel).min()) < 255
                rgb_arr = np.asarray(rgba.convert("RGB"), dtype=np.uint8)

            tiles = compute_tile_grid(
                orig_w,
                orig_h,
                tile_size=self._tile_size,
                overlap=self._tile_overlap,
            )
            total_tiles = len(tiles)
            out_w_4x = orig_w * NATIVE_SCALE
            out_h_4x = orig_h * NATIVE_SCALE
            accumulator = TiledUpscaleAccumulator(out_w_4x, out_h_4x)

            for idx, tile in enumerate(tiles):
                if is_cancelled():
                    raise JobCancelledError(
                        f"job {job.job_id} cancelado no tile {idx + 1}/{total_tiles}"
                    )

                crop = rgb_arr[tile.y0 : tile.y1, tile.x0 : tile.x1, :]
                th, tw, _ = crop.shape
                pad_r = max(0, MIN_TILE_DIM - tw)
                pad_b = max(0, MIN_TILE_DIM - th)
                if pad_r > 0 or pad_b > 0:
                    crop_in = np.pad(crop, ((0, pad_b), (0, pad_r), (0, 0)), mode="edge")
                else:
                    crop_in = crop

                tensor = preprocess_realesrgan_tile(crop_in, dtype=self._input_dtype)
                try:
                    outputs = self._session.run(None, {self._input_name: tensor})
                except Exception as exc:
                    if _is_oom_error(exc):
                        raise InferenceOomError("INFERENCE_OOM") from exc
                    raise
                finally:
                    del tensor

                if not outputs:
                    msg = "Sessao ONNX do Real-ESRGAN retornou saida vazia."
                    raise RuntimeError(msg)

                tile_out = postprocess_realesrgan_tile(outputs[0])
                # Descarta eventual padding aplicado a tiles menores que 16px.
                tile_out = tile_out[: th * NATIVE_SCALE, : tw * NATIVE_SCALE, :]
                weight_2d = make_feather_weight_2d(
                    tw * NATIVE_SCALE,
                    th * NATIVE_SCALE,
                    self._tile_overlap * NATIVE_SCALE,
                    has_left=tile.x0 > 0,
                    has_top=tile.y0 > 0,
                    has_right=tile.x1 < orig_w,
                    has_bottom=tile.y1 < orig_h,
                )
                accumulator.add_tile(
                    tile_out,
                    tile.x0 * NATIVE_SCALE,
                    tile.y0 * NATIVE_SCALE,
                    weight_2d,
                )
                del outputs, tile_out, weight_2d

                progress_pct = 15 + int(73 * (idx + 1) / total_tiles)
                on_progress("tiling_inference", min(88, progress_pct))

            if is_cancelled():
                raise JobCancelledError(f"job {job.job_id} cancelado antes do encode")
            on_progress("encoding_upscaled_output", 92)

            final_rgb_u8 = accumulator.finalize_u8()
            out_img = Image.fromarray(final_rgb_u8)
            final_w = orig_w * target_factor
            final_h = orig_h * target_factor
            if (out_img.width, out_img.height) != (final_w, final_h):
                out_img = out_img.resize((final_w, final_h), Image.Resampling.LANCZOS)

            if has_transparency:
                scaled_alpha = alpha_channel.resize((final_w, final_h), Image.Resampling.LANCZOS)
                out_rgba = out_img.convert("RGBA")
                out_rgba.putalpha(scaled_alpha)
                out_img = out_rgba

            buf = io.BytesIO()
            out_img.save(buf, format="PNG")
            out_bytes = buf.getvalue()
            digest = hashlib.sha256(out_bytes).hexdigest()

            asset_id = str(uuid.uuid4())
            object_key = f"results/realesrgan/{asset_id}.png"
            result = JobResult(
                layerType="raster",
                assetId=asset_id,
                objectKey=object_key,
                mimeType="image/png",
                sha256=digest,
                offset=Offset(x=0, y=0),
                boundingBox=BoundingBox(width=final_w, height=final_h),
                provenance=LayerProvenance(
                    model=MODEL_NAME,
                    modelVersion=MODEL_VERSION,
                    executionMode="server",
                ),
            )
            return StubExecutionOutput(object_bytes=out_bytes, result=result)
        finally:
            gc.collect()
