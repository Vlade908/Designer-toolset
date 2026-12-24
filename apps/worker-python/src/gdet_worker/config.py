from __future__ import annotations

import os
from dataclasses import dataclass
from typing import Literal

WorkerEngine = Literal["stub", "birefnet", "realesrgan", "lama", "gpu"]
DeviceMode = Literal["auto", "cuda", "cpu"]


def _parse_device(raw: str, name: str) -> DeviceMode:
    val = raw.strip().lower()
    if val not in {"auto", "cuda", "cpu"}:
        msg = f"{name} invalido: {val!r}. Permitidos: auto, cuda, cpu."
        raise ValueError(msg)
    if val == "cuda":
        return "cuda"
    if val == "cpu":
        return "cpu"
    return "auto"


@dataclass(frozen=True)
class WorkerConfig:
    worker_engine: WorkerEngine
    redis_url: str
    s3_endpoint: str
    s3_bucket: str
    s3_region: str
    s3_access_key: str
    s3_secret_key: str
    wfq_priority_weight: int
    wfq_standard_weight: int
    stub_step_delay_ms: int
    birefnet_model_path: str
    birefnet_manifest_path: str
    birefnet_model_sha256: str | None
    birefnet_device: DeviceMode
    realesrgan_model_path: str
    realesrgan_model_sha256: str | None
    realesrgan_device: DeviceMode
    upscale_tile_size: int
    upscale_tile_overlap: int
    lama_model_path: str
    lama_model_sha256: str | None
    lama_device: DeviceMode
    inpaint_padding_px: int
    inpaint_feather_px: int
    ort_cuda_mem_limit_mb: int
    priority_stream: str = "jobs:priority"
    standard_stream: str = "jobs:standard"
    status_stream: str = "job:status_events"

    @classmethod
    def from_env(cls) -> WorkerConfig:
        raw_engine = os.getenv("WORKER_ENGINE", "stub").strip().lower()
        engine_map: dict[str, WorkerEngine] = {
            "stub": "stub",
            "birefnet": "birefnet",
            "realesrgan": "realesrgan",
            "lama": "lama",
            "gpu": "gpu",
        }
        if raw_engine not in engine_map:
            msg = (
                f"WORKER_ENGINE invalido: {raw_engine!r}. "
                "Permitidos: stub, birefnet, realesrgan, lama, gpu."
            )
            raise ValueError(msg)
        engine = engine_map[raw_engine]

        birefnet_device = _parse_device(os.getenv("BIREFNET_DEVICE", "auto"), "BIREFNET_DEVICE")
        realesrgan_device = _parse_device(
            os.getenv("REALESRGAN_DEVICE", "auto"), "REALESRGAN_DEVICE"
        )
        lama_device = _parse_device(os.getenv("LAMA_DEVICE", "auto"), "LAMA_DEVICE")

        priority_weight = max(1, int(os.getenv("WFQ_PRIORITY_WEIGHT", "4")))
        standard_weight = max(1, int(os.getenv("WFQ_STANDARD_WEIGHT", "1")))
        delay_ms = max(0, int(os.getenv("STUB_STEP_DELAY_MS", "400")))
        mem_limit_mb = max(512, int(os.getenv("ORT_CUDA_MEM_LIMIT_MB", "5632")))

        tile_size = min(512, max(64, int(os.getenv("UPSCALE_TILE_SIZE", "256"))))
        raw_overlap = max(0, int(os.getenv("UPSCALE_TILE_OVERLAP", "32")))
        tile_overlap = min(raw_overlap, tile_size // 2)

        inpaint_padding = min(512, max(16, int(os.getenv("INPAINT_ROI_PADDING_PX", "128"))))
        inpaint_feather = min(64, max(0, int(os.getenv("INPAINT_FEATHER_PX", "8"))))

        return cls(
            worker_engine=engine,
            redis_url=os.getenv("REDIS_URL", "redis://localhost:6379"),
            s3_endpoint=os.getenv("S3_ENDPOINT", "http://localhost:9000"),
            s3_bucket=os.getenv("S3_BUCKET", "gdet-ephemeral"),
            s3_region=os.getenv("S3_REGION", "us-east-1"),
            s3_access_key=os.getenv("S3_ACCESS_KEY", "minioadmin"),
            s3_secret_key=os.getenv("S3_SECRET_KEY", "minioadmin"),
            wfq_priority_weight=priority_weight,
            wfq_standard_weight=standard_weight,
            stub_step_delay_ms=delay_ms,
            birefnet_model_path=os.getenv(
                "BIREFNET_MODEL_PATH", "models/weights/birefnet/model_fp16.onnx"
            ),
            birefnet_manifest_path=os.getenv(
                "BIREFNET_MANIFEST_PATH", "models/weights/manifest.sha256.json"
            ),
            birefnet_model_sha256=os.getenv("BIREFNET_MODEL_SHA256", "").strip() or None,
            birefnet_device=birefnet_device,
            realesrgan_model_path=os.getenv(
                "REALESRGAN_MODEL_PATH", "models/weights/realesrgan/realesrgan_x4plus_fp16.onnx"
            ),
            realesrgan_model_sha256=os.getenv("REALESRGAN_MODEL_SHA256", "").strip() or None,
            realesrgan_device=realesrgan_device,
            upscale_tile_size=tile_size,
            upscale_tile_overlap=tile_overlap,
            lama_model_path=os.getenv("LAMA_MODEL_PATH", "models/weights/lama/lama_fp32.onnx"),
            lama_model_sha256=os.getenv("LAMA_MODEL_SHA256", "").strip() or None,
            lama_device=lama_device,
            inpaint_padding_px=inpaint_padding,
            inpaint_feather_px=inpaint_feather,
            ort_cuda_mem_limit_mb=mem_limit_mb,
        )
