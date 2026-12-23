from __future__ import annotations

import os
from dataclasses import dataclass


@dataclass(frozen=True)
class WorkerConfig:
    worker_engine: str
    redis_url: str
    s3_endpoint: str
    s3_bucket: str
    s3_region: str
    s3_access_key: str
    s3_secret_key: str
    wfq_priority_weight: int
    wfq_standard_weight: int
    stub_step_delay_ms: int
    priority_stream: str = "jobs:priority"
    standard_stream: str = "jobs:standard"
    status_stream: str = "job:status_events"
    inpaint_padding_px: int = 128

    @classmethod
    def from_env(cls) -> WorkerConfig:
        engine = os.getenv("WORKER_ENGINE", "stub").strip().lower()
        if engine != "stub":
            msg = f"Fase 0 aceita apenas WORKER_ENGINE=stub (recebido: {engine!r})."
            raise ValueError(msg)

        priority_weight = max(1, int(os.getenv("WFQ_PRIORITY_WEIGHT", "4")))
        standard_weight = max(1, int(os.getenv("WFQ_STANDARD_WEIGHT", "1")))
        delay_ms = max(0, int(os.getenv("STUB_STEP_DELAY_MS", "400")))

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
        )
