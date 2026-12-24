from __future__ import annotations

import io
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from typing import Any

import numpy as np
import pytest
from numpy.typing import NDArray
from PIL import Image, ImageDraw

from gdet_worker.contracts import JobMessage, NormalizedRoi
from gdet_worker.engines.birefnet_engine import InferenceOomError, UnsupportedOperationError
from gdet_worker.engines.lama_engine import (
    LaMaEngine,
    build_feathered_alpha,
    extract_mask_and_roi_box,
    postprocess_lama,
)
from gdet_worker.engines.router import MultiModelRouter
from gdet_worker.stub_engine import JobCancelledError


@dataclass
class _FakeInputMeta:
    name: str
    type: str = "tensor(float32)"


class _FakeLaMaSession:
    def __init__(self, *, fail_oom: bool = False, scale_255: bool = True) -> None:
        self._fail_oom = fail_oom
        self._scale_255 = scale_255
        self.last_image_shape: tuple[int, ...] | None = None
        self.last_mask_shape: tuple[int, ...] | None = None

    def get_inputs(self) -> list[Any]:
        return [_FakeInputMeta(name="image"), _FakeInputMeta(name="mask")]

    def get_providers(self) -> list[str]:
        return ["CPUExecutionProvider"]

    def run(
        self,
        output_names: list[str] | None,
        input_feed: dict[str, NDArray[Any]],
    ) -> list[NDArray[Any]]:
        del output_names
        if self._fail_oom:
            raise RuntimeError("CUDA out of memory")
        img = input_feed["image"]
        msk = input_feed["mask"]
        self.last_image_shape = img.shape
        self.last_mask_shape = msk.shape
        fill = 180.0 if self._scale_255 else 0.7
        out = np.full_like(img, fill, dtype=np.float32)
        return [out]


class _StubRouterEngine:
    def __init__(self, key: str) -> None:
        self.key = key
        self.closed = False

    @property
    def active_providers(self) -> list[str]:
        return ["CPUExecutionProvider"]

    def close(self) -> None:
        self.closed = True

    def run(
        self,
        job: JobMessage,
        sanitized_source_bytes: bytes,
        *,
        on_progress: Any,
        is_cancelled: Any,
        mask_bytes: bytes | None = None,
    ) -> Any:
        del job, sanitized_source_bytes, on_progress, is_cancelled, mask_bytes
        return self.key


def _make_source_png(width: int = 400, height: int = 300) -> bytes:
    img = Image.new("RGB", (width, height), (30, 80, 140))
    buf = io.BytesIO()
    img.save(buf, format="PNG")
    return buf.getvalue()


def _make_mask_png(width: int = 200, height: int = 150) -> bytes:
    # Máscara em resolução proxy (metade da original) com retângulo branco central.
    img = Image.new("RGBA", (width, height), (0, 0, 0, 0))
    draw = ImageDraw.Draw(img)
    draw.rectangle((80, 60, 120, 90), fill=(255, 255, 255, 255))
    buf = io.BytesIO()
    img.save(buf, format="PNG")
    return buf.getvalue()


def _make_job(operation: str = "inpaint", roi: NormalizedRoi | None = None) -> JobMessage:
    now = datetime.now(UTC)
    return JobMessage(
        jobId="job-lama-1",
        ownerSubject="subj-1",
        queueLane="standard",
        ledgerEntryId="ledger-1",
        operation=operation,  # type: ignore[arg-type]
        executionMode="server",
        sourceObjectKey="assets/local/src.png",
        sourceWidth=400,
        sourceHeight=300,
        normalizedRoi=roi,
        params={"paddingPx": 32, "blendFeatherPx": 6},
        createdAt=now,
        expiresAt=now + timedelta(minutes=30),
    )


def test_extract_mask_resizes_proxy_and_aligns_roi_to_8px() -> None:
    roi_mask, (left, top, box_w, box_h) = extract_mask_and_roi_box(
        (400, 300),
        _make_mask_png(200, 150),
        None,
        padding_px=32,
    )
    assert roi_mask.shape == (box_h, box_w)
    assert box_w % 8 == 0
    assert box_h % 8 == 0
    assert left >= 0 and top >= 0
    assert left + box_w <= 400 and top + box_h <= 300
    assert int(roi_mask.max()) == 255
    assert int(roi_mask.min()) == 0


def test_build_feathered_alpha_preserves_core_and_zero_border() -> None:
    mask = np.zeros((100, 100), dtype=np.uint8)
    mask[40:60, 40:60] = 255
    alpha = build_feathered_alpha(mask, feather_px=6)
    assert int(alpha[50, 50]) == 255
    assert int(alpha[0, 0]) == 0
    assert 0 < int(alpha[35, 50]) < 255


def test_postprocess_lama_normalizes_both_255_and_unit_ranges() -> None:
    out_255 = np.full((1, 3, 512, 512), 127.5, dtype=np.float32)
    img_255 = postprocess_lama(out_255, (128, 96))
    assert img_255.size == (128, 96)
    assert 125 <= img_255.getpixel((64, 48))[0] <= 130  # type: ignore[index]

    out_unit = np.full((1, 3, 512, 512), 0.5, dtype=np.float32)
    img_unit = postprocess_lama(out_unit, (128, 96))
    assert 125 <= img_unit.getpixel((64, 48))[0] <= 130  # type: ignore[index]


def test_lama_engine_run_returns_patch_layer_and_progress() -> None:
    session = _FakeLaMaSession(scale_255=True)
    engine = LaMaEngine("unused.onnx", session=session)
    stages: list[str] = []

    out = engine.run(
        _make_job("inpaint"),
        _make_source_png(400, 300),
        mask_bytes=_make_mask_png(200, 150),
        on_progress=lambda stage, _pct: stages.append(stage),
        is_cancelled=lambda: False,
    )

    assert session.last_image_shape == (1, 3, 512, 512)
    assert session.last_mask_shape == (1, 1, 512, 512)
    assert out.result.layer_type == "patch"
    assert out.result.provenance.model == "lama-fp32"
    assert stages == [
        "loading_sanitized_input",
        "extracting_roi_512",
        "lama_inference",
        "feathering_patch_layer",
    ]
    with Image.open(io.BytesIO(out.object_bytes)) as patch_img:
        assert patch_img.mode == "RGBA"
        assert patch_img.size == (out.result.bounding_box.width, out.result.bounding_box.height)
        assert patch_img.getchannel("A").getpixel((0, 0)) == 0


def test_lama_engine_oom_cancel_and_three_model_lru_router() -> None:
    oom_engine = LaMaEngine("unused.onnx", session=_FakeLaMaSession(fail_oom=True))
    with pytest.raises(InferenceOomError, match="INFERENCE_OOM"):
        oom_engine.run(
            _make_job("inpaint"),
            _make_source_png(200, 200),
            mask_bytes=_make_mask_png(200, 200),
            on_progress=lambda _s, _p: None,
            is_cancelled=lambda: False,
        )

    ok_engine = LaMaEngine("unused.onnx", session=_FakeLaMaSession())
    with pytest.raises(UnsupportedOperationError):
        ok_engine.run(
            _make_job("remove_bg"),
            _make_source_png(200, 200),
            on_progress=lambda _s, _p: None,
            is_cancelled=lambda: False,
        )

    calls = 0

    def cancel_second() -> bool:
        nonlocal calls
        calls += 1
        return calls >= 2

    with pytest.raises(JobCancelledError):
        ok_engine.run(
            _make_job("inpaint"),
            _make_source_png(200, 200),
            mask_bytes=_make_mask_png(200, 200),
            on_progress=lambda _s, _p: None,
            is_cancelled=cancel_second,
        )

    created: list[_StubRouterEngine] = []

    def factory(key: str) -> _StubRouterEngine:
        eng = _StubRouterEngine(key)
        created.append(eng)
        return eng

    router = MultiModelRouter(
        {
            "remove_bg": lambda: factory("remove_bg"),
            "upscale": lambda: factory("upscale"),
            "inpaint": lambda: factory("inpaint"),
        }
    )
    assert (
        router.run(_make_job("remove_bg"), b"", on_progress=None, is_cancelled=None) == "remove_bg"
    )
    assert router.run(_make_job("upscale"), b"", on_progress=None, is_cancelled=None) == "upscale"
    assert router.run(_make_job("inpaint"), b"", on_progress=None, is_cancelled=None) == "inpaint"
    assert router.eviction_count == 2
    assert created[0].closed and created[1].closed and not created[2].closed
