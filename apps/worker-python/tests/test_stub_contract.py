from __future__ import annotations

import io
from datetime import UTC, datetime, timedelta
from typing import Any

import pytest
from PIL import Image

from gdet_worker.contracts import JobEvent, JobMessage, NormalizedRoi
from gdet_worker.scheduler import WeightedFairScheduler
from gdet_worker.stub_engine import (
    JobCancelledError,
    StubInferenceEngine,
    StubSimulatedFailure,
    compute_inpaint_roi_box,
)


def _make_png(width: int = 128, height: int = 96) -> bytes:
    img = Image.new("RGBA", (width, height), color=(40, 80, 160, 255))
    buf = io.BytesIO()
    img.save(buf, format="PNG")
    return buf.getvalue()


def _make_job(
    operation: str,
    *,
    roi: NormalizedRoi | None = None,
    params: dict[str, Any] | None = None,
) -> JobMessage:
    now = datetime.now(UTC)
    return JobMessage(
        jobId="job-test-01",
        ownerSubject="subj-test",
        queueLane="standard",
        ledgerEntryId="ledger-01",
        operation=operation,  # type: ignore[arg-type]
        executionMode="server",
        sourceObjectKey="assets/local/2026-12-23/source.png",
        sourceWidth=128,
        sourceHeight=96,
        normalizedRoi=roi,
        params=params or {},
        createdAt=now,
        expiresAt=now + timedelta(minutes=30),
    )


def test_weighted_fair_scheduler_respects_4_to_1_ratio() -> None:
    scheduler = WeightedFairScheduler(priority_weight=4, standard_weight=1)
    picks = [scheduler.next_order()[0] for _ in range(10)]
    assert picks == [
        "priority",
        "priority",
        "priority",
        "priority",
        "standard",
        "priority",
        "priority",
        "priority",
        "priority",
        "standard",
    ]
    # Fallback deve apontar sempre para a fila oposta (zero GPU ociosa).
    pref, fallback = scheduler.next_order()
    assert pref != fallback


def test_stub_remove_bg_returns_mask_with_same_dimensions() -> None:
    engine = StubInferenceEngine(step_delay_ms=0)
    progress: list[tuple[str, int]] = []
    out = engine.run(
        _make_job("remove_bg"),
        _make_png(128, 96),
        on_progress=lambda stage, pct: progress.append((stage, pct)),
        is_cancelled=lambda: False,
    )
    assert out.result.layer_type == "mask"
    assert out.result.offset.x == 0
    assert out.result.offset.y == 0
    assert out.result.bounding_box.width == 128
    assert out.result.bounding_box.height == 96
    assert out.result.provenance.model == "stub-remove_bg"
    assert len(progress) == 4

    event = JobEvent(
        jobId="job-test-01",
        event="job.completed",
        stage="completed",
        percent=100,
        result=out.result,
    )
    serialized = event.model_dump_json(by_alias=True, exclude_none=True)
    assert '"layerType":"mask"' in serialized


def test_stub_upscale_returns_scaled_raster_layer() -> None:
    engine = StubInferenceEngine(step_delay_ms=0)
    out = engine.run(
        _make_job("upscale", params={"scaleFactor": 2}),
        _make_png(100, 80),
        on_progress=lambda _s, _p: None,
        is_cancelled=lambda: False,
    )
    assert out.result.layer_type == "raster"
    assert out.result.bounding_box.width == 200
    assert out.result.bounding_box.height == 160


def test_stub_inpaint_returns_aligned_roi_patch() -> None:
    engine = StubInferenceEngine(step_delay_ms=0)
    roi = NormalizedRoi(x=0.25, y=0.25, width=0.25, height=0.25)
    left, top, w, h = compute_inpaint_roi_box(256, 256, roi, padding_px=16)
    assert w % 8 == 0
    assert h % 8 == 0
    assert left + w <= 256
    assert top + h <= 256

    out = engine.run(
        _make_job("inpaint", roi=roi, params={"paddingPx": 16}),
        _make_png(256, 256),
        on_progress=lambda _s, _p: None,
        is_cancelled=lambda: False,
    )
    assert out.result.layer_type == "patch"
    assert out.result.offset.x == left
    assert out.result.offset.y == top
    assert out.result.bounding_box.width == w
    assert out.result.bounding_box.height == h


def test_stub_respects_cancellation_callback() -> None:
    engine = StubInferenceEngine(step_delay_ms=0)
    calls = 0

    def is_cancelled() -> bool:
        nonlocal calls
        calls += 1
        return calls >= 2

    with pytest.raises(JobCancelledError):
        engine.run(
            _make_job("remove_bg"),
            _make_png(64, 64),
            on_progress=lambda _s, _p: None,
            is_cancelled=is_cancelled,
        )


def test_stub_simulated_failure_triggers_refund_path() -> None:
    engine = StubInferenceEngine(step_delay_ms=0)
    with pytest.raises(StubSimulatedFailure, match="STUB_SIMULATED_FAILURE"):
        engine.run(
            _make_job("remove_bg", params={"simulateFailure": True}),
            _make_png(64, 64),
            on_progress=lambda _s, _p: None,
            is_cancelled=lambda: False,
        )
