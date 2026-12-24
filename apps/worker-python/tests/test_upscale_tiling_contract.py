from __future__ import annotations

import io
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from typing import Any

import numpy as np
import pytest
from numpy.typing import NDArray
from PIL import Image

from gdet_worker.contracts import JobMessage
from gdet_worker.engines.birefnet_engine import InferenceOomError, UnsupportedOperationError
from gdet_worker.engines.realesrgan_engine import RealEsrganEngine
from gdet_worker.engines.router import MultiModelRouter
from gdet_worker.stub_engine import JobCancelledError
from gdet_worker.tiling import (
    TiledUpscaleAccumulator,
    compute_tile_grid,
    make_feather_weight_2d,
)


@dataclass
class _FakeInputMeta:
    name: str = "input"
    type: str = "tensor(float16)"


class _FakeUpscaleSession:
    """Simula upscale 4x determinístico por repetição de pixels."""

    def __init__(self, *, fail_oom: bool = False) -> None:
        self._fail_oom = fail_oom
        self.calls = 0

    def get_inputs(self) -> list[Any]:
        return [_FakeInputMeta()]

    def get_providers(self) -> list[str]:
        return ["CPUExecutionProvider"]

    def run(
        self,
        output_names: list[str] | None,
        input_feed: dict[str, NDArray[Any]],
    ) -> list[NDArray[Any]]:
        del output_names
        if self._fail_oom:
            raise RuntimeError("BFCArena out of memory")
        self.calls += 1
        x = input_feed["input"].astype(np.float32)
        up = np.repeat(np.repeat(x, 4, axis=2), 4, axis=3)
        return [up]


class _StubRouterEngine:
    def __init__(self, key: str) -> None:
        self.key = key
        self.closed = False
        self.calls = 0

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
        self.calls += 1
        return self.key


def _make_png(width: int, height: int, *, with_alpha: bool = False) -> bytes:
    if with_alpha:
        img = Image.new("RGBA", (width, height), color=(120, 180, 240, 255))
        img.putpixel((0, 0), (120, 180, 240, 0))
    else:
        arr = np.zeros((height, width, 3), dtype=np.uint8)
        arr[:, :, 0] = np.linspace(0, 255, width, dtype=np.uint8)[np.newaxis, :]
        arr[:, :, 1] = np.linspace(0, 255, height, dtype=np.uint8)[:, np.newaxis]
        arr[:, :, 2] = 128
        img = Image.fromarray(arr)
    buf = io.BytesIO()
    img.save(buf, format="PNG")
    return buf.getvalue()


def _make_job(operation: str = "upscale", scale_factor: int = 4) -> JobMessage:
    now = datetime.now(UTC)
    return JobMessage(
        jobId="job-upscale-1",
        ownerSubject="subj-1",
        queueLane="standard",
        ledgerEntryId="ledger-1",
        operation=operation,  # type: ignore[arg-type]
        executionMode="server",
        sourceObjectKey="assets/local/src.png",
        sourceWidth=160,
        sourceHeight=120,
        params={"scaleFactor": scale_factor},
        createdAt=now,
        expiresAt=now + timedelta(minutes=30),
    )


def test_compute_tile_grid_covers_small_exact_and_non_multiple_images() -> None:
    small = compute_tile_grid(100, 80, tile_size=256, overlap=32)
    assert len(small) == 1
    assert (small[0].x0, small[0].y0, small[0].x1, small[0].y1) == (0, 0, 100, 80)

    grid = compute_tile_grid(300, 200, tile_size=128, overlap=32)
    assert len(grid) == 6
    assert max(t.x1 for t in grid) == 300
    assert max(t.y1 for t in grid) == 200


def test_hann_blending_is_seam_free_and_preserves_outer_borders() -> None:
    w, h = 160, 120
    tiles = compute_tile_grid(w, h, tile_size=96, overlap=16)
    acc = TiledUpscaleAccumulator(w * 4, h * 4)
    const_tile = np.full((96 * 4, 96 * 4, 3), 0.75, dtype=np.float32)

    for tile in tiles:
        tw4 = tile.width * 4
        th4 = tile.height * 4
        weights = make_feather_weight_2d(
            tw4,
            th4,
            16 * 4,
            has_left=tile.x0 > 0,
            has_top=tile.y0 > 0,
            has_right=tile.x1 < w,
            has_bottom=tile.y1 < h,
        )
        acc.add_tile(const_tile[:th4, :tw4, :], tile.x0 * 4, tile.y0 * 4, weights)

    blended = acc.finalize_u8()
    expected = int(round(0.75 * 255))
    assert np.max(np.abs(blended.astype(np.int32) - expected)) <= 1


def test_realesrgan_engine_upscales_4x_2x_and_preserves_alpha() -> None:
    session = _FakeUpscaleSession()
    engine = RealEsrganEngine(
        "unused.onnx",
        tile_size=96,
        tile_overlap=16,
        session=session,
    )
    progress: list[tuple[str, int]] = []
    out4 = engine.run(
        _make_job("upscale", scale_factor=4),
        _make_png(160, 120, with_alpha=False),
        on_progress=lambda stage, pct: progress.append((stage, pct)),
        is_cancelled=lambda: False,
    )
    assert out4.result.layer_type == "raster"
    assert out4.result.bounding_box.width == 640
    assert out4.result.bounding_box.height == 480
    assert out4.result.provenance.model == "realesrgan-x4plus-fp16"
    assert session.calls == 4
    assert any(stage == "tiling_inference" for stage, _ in progress)

    out2 = engine.run(
        _make_job("upscale", scale_factor=2),
        _make_png(160, 120, with_alpha=True),
        on_progress=lambda _s, _p: None,
        is_cancelled=lambda: False,
    )
    assert out2.result.bounding_box.width == 320
    assert out2.result.bounding_box.height == 240
    with Image.open(io.BytesIO(out2.object_bytes)) as img2:
        assert img2.mode == "RGBA"
        assert img2.getchannel("A").getpixel((0, 0)) == 0


def test_realesrgan_engine_handles_cancel_oom_and_unsupported_op() -> None:
    oom_engine = RealEsrganEngine("unused.onnx", session=_FakeUpscaleSession(fail_oom=True))
    with pytest.raises(InferenceOomError, match="INFERENCE_OOM"):
        oom_engine.run(
            _make_job("upscale"),
            _make_png(64, 64),
            on_progress=lambda _s, _p: None,
            is_cancelled=lambda: False,
        )

    ok_engine = RealEsrganEngine(
        "unused.onnx", tile_size=64, tile_overlap=16, session=_FakeUpscaleSession()
    )
    with pytest.raises(UnsupportedOperationError):
        ok_engine.run(
            _make_job("remove_bg"),
            _make_png(64, 64),
            on_progress=lambda _s, _p: None,
            is_cancelled=lambda: False,
        )

    checks = 0

    def cancel_mid_tiles() -> bool:
        nonlocal checks
        checks += 1
        return checks >= 3

    with pytest.raises(JobCancelledError):
        ok_engine.run(
            _make_job("upscale"),
            _make_png(128, 128),
            on_progress=lambda _s, _p: None,
            is_cancelled=cancel_mid_tiles,
        )


def test_multimodel_router_lru_1_evicts_previous_engine_on_switch() -> None:
    created: list[_StubRouterEngine] = []

    def make_engine(key: str) -> _StubRouterEngine:
        eng = _StubRouterEngine(key)
        created.append(eng)
        return eng

    router = MultiModelRouter(
        {
            "remove_bg": lambda: make_engine("remove_bg"),
            "upscale": lambda: make_engine("upscale"),
        }
    )

    assert (
        router.run(_make_job("remove_bg"), b"", on_progress=None, is_cancelled=None) == "remove_bg"
    )
    assert router.eviction_count == 0
    assert (
        router.run(_make_job("remove_bg"), b"", on_progress=None, is_cancelled=None) == "remove_bg"
    )
    assert router.eviction_count == 0
    assert len(created) == 1

    assert router.run(_make_job("upscale"), b"", on_progress=None, is_cancelled=None) == "upscale"
    assert router.eviction_count == 1
    assert created[0].closed is True
    assert created[1].closed is False
    assert router.active_key == "upscale"
