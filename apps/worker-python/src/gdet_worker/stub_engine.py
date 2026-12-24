from __future__ import annotations

import hashlib
import io
import time
import uuid
from collections.abc import Callable
from dataclasses import dataclass
from typing import Literal

from PIL import Image, ImageDraw

from gdet_worker.contracts import (
    BoundingBox,
    JobMessage,
    JobResult,
    LayerProvenance,
    NormalizedRoi,
    Offset,
)


class StubSimulatedFailure(RuntimeError):
    """Erro intencional para validar estorno automático de cota no gateway."""


class JobCancelledError(RuntimeError):
    """Interrupção controlada quando o usuário cancela o job em andamento."""


@dataclass(frozen=True)
class StubExecutionOutput:
    object_bytes: bytes
    result: JobResult


def compute_inpaint_roi_box(
    image_width: int,
    image_height: int,
    roi: NormalizedRoi | None,
    padding_px: int,
) -> tuple[int, int, int, int]:
    """Projeta ROI normalizado [0..1] em pixels originais com padding e alinhamento de 8px."""
    if roi is None:
        roi = NormalizedRoi(x=0.25, y=0.25, width=0.5, height=0.5)

    left = max(0, int(roi.x * image_width) - padding_px)
    top = max(0, int(roi.y * image_height) - padding_px)
    right = min(image_width, int((roi.x + roi.width) * image_width) + padding_px)
    bottom = min(image_height, int((roi.y + roi.height) * image_height) + padding_px)

    w = max(8, right - left)
    h = max(8, bottom - top)

    # Alinha dimensões ao múltiplo de 8 exigido por arquiteturas tipo LaMa.
    aligned_w = min(image_width, ((w + 7) // 8) * 8)
    aligned_h = min(image_height, ((h + 7) // 8) * 8)

    if left + aligned_w > image_width:
        left = max(0, image_width - aligned_w)
    if top + aligned_h > image_height:
        top = max(0, image_height - aligned_h)

    return (left, top, aligned_w, aligned_h)


class StubInferenceEngine:
    """Engine determinístico em CPU para a Fase 0 (sem pesos e sem GPU)."""

    def __init__(self, step_delay_ms: int = 400, default_padding_px: int = 128) -> None:
        self._step_delay_s = max(0, step_delay_ms) / 1000.0
        self._default_padding_px = default_padding_px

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
        stages = [
            ("loading_sanitized_input", 20),
            ("stub_inference_step_1", 45),
            ("stub_inference_step_2", 75),
            ("encoding_output_layer", 95),
        ]

        for stage, percent in stages:
            if is_cancelled():
                raise JobCancelledError(f"job {job.job_id} cancelado em {stage}")
            on_progress(stage, percent)
            if self._step_delay_s > 0:
                time.sleep(self._step_delay_s)

        if is_cancelled():
            raise JobCancelledError(f"job {job.job_id} cancelado antes do encode")

        if bool(job.params.get("simulateFailure", False)):
            raise StubSimulatedFailure("STUB_SIMULATED_FAILURE")

        with Image.open(io.BytesIO(sanitized_source_bytes)) as src:
            src_rgba = src.convert("RGBA")
            out_img, layer_type, offset_x, offset_y = self._build_dummy_layer(job, src_rgba)

        buf = io.BytesIO()
        out_img.save(buf, format="PNG")
        out_bytes = buf.getvalue()
        digest = hashlib.sha256(out_bytes).hexdigest()

        asset_id = str(uuid.uuid4())
        object_key = f"results/stub/{asset_id}.png"
        result = JobResult(
            layerType=layer_type,
            assetId=asset_id,
            objectKey=object_key,
            mimeType="image/png",
            sha256=digest,
            offset=Offset(x=offset_x, y=offset_y),
            boundingBox=BoundingBox(width=out_img.width, height=out_img.height),
            provenance=LayerProvenance(
                model=f"stub-{job.operation}",
                modelVersion="0.1.0-stub",
                executionMode="server",
            ),
        )
        return StubExecutionOutput(object_bytes=out_bytes, result=result)

    def _build_dummy_layer(
        self,
        job: JobMessage,
        src_rgba: Image.Image,
    ) -> tuple[Image.Image, Literal["raster", "mask", "patch"], int, int]:
        if job.operation == "remove_bg":
            # Produz máscara alpha sintética preservando dimensões originais.
            mask = Image.new("L", src_rgba.size, color=255)
            draw = ImageDraw.Draw(mask)
            w, h = src_rgba.size
            margin_x = max(1, w // 10)
            margin_y = max(1, h // 10)
            draw.rectangle((0, 0, w, margin_y), fill=0)
            draw.rectangle((0, h - margin_y, w, h), fill=0)
            draw.rectangle((0, 0, margin_x, h), fill=0)
            draw.rectangle((w - margin_x, 0, w, h), fill=0)
            rgba_mask = Image.new("RGBA", src_rgba.size, color=(255, 255, 255, 0))
            rgba_mask.putalpha(mask)
            return rgba_mask, "mask", 0, 0

        if job.operation == "upscale":
            raw_factor = int(job.params.get("scaleFactor", 2))
            factor = 4 if raw_factor == 4 else 2
            # Teto de segurança no stub para manter baixo uso de CPU/RAM local.
            target_w = min(src_rgba.width * factor, 4096)
            target_h = min(src_rgba.height * factor, 4096)
            resized = src_rgba.resize((target_w, target_h), Image.Resampling.BILINEAR)
            return resized, "raster", 0, 0

        # inpaint -> patch ROI preservando 100% da imagem fora da área recortada.
        padding = int(job.params.get("paddingPx", self._default_padding_px))
        left, top, box_w, box_h = compute_inpaint_roi_box(
            src_rgba.width,
            src_rgba.height,
            job.normalized_roi,
            max(0, padding),
        )
        patch = src_rgba.crop((left, top, left + box_w, top + box_h)).copy()
        draw = ImageDraw.Draw(patch)
        draw.rectangle(
            (0, 0, max(0, box_w - 1), max(0, box_h - 1)), outline=(34, 197, 94, 255), width=2
        )
        return patch, "patch", left, top
