from __future__ import annotations

import hashlib
import io
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any

import numpy as np
import pytest
from numpy.typing import NDArray
from PIL import Image

from gdet_worker.contracts import JobMessage
from gdet_worker.engines.birefnet_engine import (
    BiRefNetEngine,
    InferenceOomError,
    ModelIntegrityError,
    UnsupportedOperationError,
    postprocess_birefnet,
    preprocess_birefnet,
    verify_model_sha256,
)
from gdet_worker.stub_engine import JobCancelledError


@dataclass
class _FakeInputMeta:
    name: str = "input_image"
    type: str = "tensor(float16)"


class _FakeOnnxSession:
    def __init__(self, *, fail_oom: bool = False) -> None:
        self._fail_oom = fail_oom
        self.received_shape: tuple[int, ...] | None = None
        self.received_dtype: np.dtype[Any] | None = None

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
            raise RuntimeError("CUDA out of memory: failed to allocate BFCArena buffer")
        tensor = input_feed["input_image"]
        self.received_shape = tensor.shape
        self.received_dtype = tensor.dtype
        # Retorna logits 1024x1024 com centro positivo e bordas negativas.
        out = np.full((1, 1, 1024, 1024), -8.0, dtype=np.float32)
        out[:, :, 256:768, 256:768] = 8.0
        return [out]


def _make_png(width: int = 320, height: int = 180) -> bytes:
    img = Image.new("RGB", (width, height), color=(20, 120, 220))
    buf = io.BytesIO()
    img.save(buf, format="PNG")
    return buf.getvalue()


def _make_job(operation: str = "remove_bg") -> JobMessage:
    now = datetime.now(UTC)
    return JobMessage(
        jobId="job-birefnet-1",
        ownerSubject="subj-1",
        queueLane="standard",
        ledgerEntryId="ledger-1",
        operation=operation,  # type: ignore[arg-type]
        executionMode="server",
        sourceObjectKey="assets/local/source.png",
        sourceWidth=320,
        sourceHeight=180,
        params={},
        createdAt=now,
        expiresAt=now + timedelta(minutes=30),
    )


def test_verify_model_sha256_accepts_valid_and_rejects_tampered(tmp_path: Path) -> None:
    fake_model = tmp_path / "model_fp16.onnx"
    payload = b"birefnet-test-bytes"
    fake_model.write_bytes(payload)
    expected = hashlib.sha256(payload).hexdigest()

    assert verify_model_sha256(fake_model, expected) == expected

    with pytest.raises(ModelIntegrityError):
        verify_model_sha256(fake_model, "0" * 64)


def test_preprocess_outputs_nchw_1024_with_requested_dtype() -> None:
    img = Image.new("RGB", (640, 360), color=(255, 128, 0))
    t_fp16 = preprocess_birefnet(img, dtype=np.float16)
    t_fp32 = preprocess_birefnet(img, dtype=np.float32)

    assert t_fp16.shape == (1, 3, 1024, 1024)
    assert t_fp16.dtype == np.float16
    assert t_fp32.shape == (1, 3, 1024, 1024)
    assert t_fp32.dtype == np.float32
    assert np.isfinite(t_fp32).all()


def test_postprocess_applies_sigmoid_and_restores_original_dimensions() -> None:
    logits = np.full((1, 1, 64, 64), -10.0, dtype=np.float32)
    logits[:, :, 16:48, 16:48] = 10.0
    mask_img = postprocess_birefnet(logits, original_size=(320, 180))

    assert mask_img.mode == "RGBA"
    assert mask_img.size == (320, 180)
    alpha = np.asarray(mask_img.getchannel("A"))
    assert int(alpha[0, 0]) < 5
    assert int(alpha[90, 160]) > 250


def test_birefnet_engine_run_returns_nondestructive_mask_and_progress() -> None:
    fake_session = _FakeOnnxSession()
    engine = BiRefNetEngine("unused.onnx", session=fake_session)
    stages: list[tuple[str, int]] = []

    out = engine.run(
        _make_job("remove_bg"),
        _make_png(320, 180),
        on_progress=lambda stage, pct: stages.append((stage, pct)),
        is_cancelled=lambda: False,
    )

    assert fake_session.received_shape == (1, 3, 1024, 1024)
    assert fake_session.received_dtype == np.float16
    assert out.result.layer_type == "mask"
    assert out.result.bounding_box.width == 320
    assert out.result.bounding_box.height == 180
    assert out.result.provenance.model == "birefnet-fp16"
    assert [s[0] for s in stages] == [
        "loading_sanitized_input",
        "preprocessing_1024",
        "birefnet_inference",
        "encoding_alpha_mask",
    ]


def test_birefnet_engine_maps_cuda_oom_and_cancellation_and_unsupported_ops() -> None:
    oom_engine = BiRefNetEngine("unused.onnx", session=_FakeOnnxSession(fail_oom=True))
    with pytest.raises(InferenceOomError, match="INFERENCE_OOM"):
        oom_engine.run(
            _make_job("remove_bg"),
            _make_png(64, 64),
            on_progress=lambda _s, _p: None,
            is_cancelled=lambda: False,
        )

    ok_engine = BiRefNetEngine("unused.onnx", session=_FakeOnnxSession())
    with pytest.raises(UnsupportedOperationError):
        ok_engine.run(
            _make_job("upscale"),
            _make_png(64, 64),
            on_progress=lambda _s, _p: None,
            is_cancelled=lambda: False,
        )

    calls = 0

    def cancel_on_second() -> bool:
        nonlocal calls
        calls += 1
        return calls >= 2

    with pytest.raises(JobCancelledError):
        ok_engine.run(
            _make_job("remove_bg"),
            _make_png(64, 64),
            on_progress=lambda _s, _p: None,
            is_cancelled=cancel_on_second,
        )
