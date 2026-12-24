from __future__ import annotations

import json
import logging
import signal
import sys
import time
from typing import Any, Protocol

import boto3
import redis

from gdet_worker.config import WorkerConfig
from gdet_worker.contracts import JobEvent, JobMessage
from gdet_worker.engines.birefnet_engine import (
    BiRefNetEngine,
    InferenceOomError,
    UnsupportedOperationError,
)
from gdet_worker.engines.lama_engine import LaMaEngine
from gdet_worker.engines.realesrgan_engine import RealEsrganEngine
from gdet_worker.engines.router import MultiModelRouter
from gdet_worker.scheduler import WeightedFairScheduler
from gdet_worker.stub_engine import (
    JobCancelledError,
    StubExecutionOutput,
    StubInferenceEngine,
    StubSimulatedFailure,
)

logger = logging.getLogger("gdet_worker")


class InferenceEngine(Protocol):
    def run(
        self,
        job: JobMessage,
        sanitized_source_bytes: bytes,
        *,
        on_progress: Any,
        is_cancelled: Any,
        mask_bytes: bytes | None = None,
    ) -> StubExecutionOutput: ...


def _configure_logging() -> None:
    logging.basicConfig(
        level=logging.INFO,
        format='{"level":"%(levelname)s","logger":"%(name)s","message":"%(message)s"}',
        stream=sys.stdout,
    )


def _publish_status(r: redis.Redis[str], stream: str, event: JobEvent) -> None:
    payload = event.model_dump_json(by_alias=True, exclude_none=True)
    r.xadd(stream, {"payload": payload})


def _pop_next_job(
    r: redis.Redis[str],
    config: WorkerConfig,
    scheduler: WeightedFairScheduler,
    cursors: dict[str, str],
) -> tuple[str, str, dict[str, Any]] | None:
    preferred, fallback = scheduler.next_order()
    streams = {
        "priority": config.priority_stream,
        "standard": config.standard_stream,
    }
    for lane in (preferred, fallback):
        stream_key = streams[lane]
        res = r.xread({stream_key: cursors[stream_key]}, count=1, block=50)
        if res:
            for s_name, entries in res:
                if entries:
                    entry_id, fields = entries[0]
                    cursors[s_name] = entry_id
                    return (stream_key, entry_id, fields)
    return None


def _build_engine(config: WorkerConfig) -> InferenceEngine:
    if config.worker_engine == "birefnet":
        engine = BiRefNetEngine(
            model_path=config.birefnet_model_path,
            manifest_path=config.birefnet_manifest_path,
            expected_sha256=config.birefnet_model_sha256,
            device=config.birefnet_device,
            cuda_mem_limit_mb=config.ort_cuda_mem_limit_mb,
        )
        logger.info("BiRefNetEngine carregada providers=%s", engine.active_providers)
        return engine

    if config.worker_engine == "realesrgan":
        upscaler = RealEsrganEngine(
            model_path=config.realesrgan_model_path,
            manifest_path=config.birefnet_manifest_path,
            expected_sha256=config.realesrgan_model_sha256,
            device=config.realesrgan_device,
            cuda_mem_limit_mb=config.ort_cuda_mem_limit_mb,
            tile_size=config.upscale_tile_size,
            tile_overlap=config.upscale_tile_overlap,
        )
        logger.info("RealEsrganEngine carregada providers=%s", upscaler.active_providers)
        return upscaler

    if config.worker_engine == "lama":
        inpainter = LaMaEngine(
            model_path=config.lama_model_path,
            manifest_path=config.birefnet_manifest_path,
            expected_sha256=config.lama_model_sha256,
            device=config.lama_device,
            cuda_mem_limit_mb=config.ort_cuda_mem_limit_mb,
            padding_px=config.inpaint_padding_px,
            feather_px=config.inpaint_feather_px,
        )
        logger.info("LaMaEngine carregada providers=%s", inpainter.active_providers)
        return inpainter

    if config.worker_engine == "gpu":
        logger.info("MultiModelRouter LRU-1 pronto (remove_bg + upscale + inpaint sob demanda)")
        return MultiModelRouter(
            {
                "remove_bg": lambda: BiRefNetEngine(
                    model_path=config.birefnet_model_path,
                    manifest_path=config.birefnet_manifest_path,
                    expected_sha256=config.birefnet_model_sha256,
                    device=config.birefnet_device,
                    cuda_mem_limit_mb=config.ort_cuda_mem_limit_mb,
                ),
                "upscale": lambda: RealEsrganEngine(
                    model_path=config.realesrgan_model_path,
                    manifest_path=config.birefnet_manifest_path,
                    expected_sha256=config.realesrgan_model_sha256,
                    device=config.realesrgan_device,
                    cuda_mem_limit_mb=config.ort_cuda_mem_limit_mb,
                    tile_size=config.upscale_tile_size,
                    tile_overlap=config.upscale_tile_overlap,
                ),
                "inpaint": lambda: LaMaEngine(
                    model_path=config.lama_model_path,
                    manifest_path=config.birefnet_manifest_path,
                    expected_sha256=config.lama_model_sha256,
                    device=config.lama_device,
                    cuda_mem_limit_mb=config.ort_cuda_mem_limit_mb,
                    padding_px=config.inpaint_padding_px,
                    feather_px=config.inpaint_feather_px,
                ),
            }
        )

    logger.info("StubInferenceEngine carregada (CPU-only)")
    return StubInferenceEngine(
        step_delay_ms=config.stub_step_delay_ms,
        default_padding_px=config.inpaint_padding_px,
    )


def main() -> None:
    _configure_logging()
    config = WorkerConfig.from_env()
    running = True

    def _handle_signal(_signum: int, _frame: Any) -> None:
        nonlocal running
        running = False

    signal.signal(signal.SIGTERM, _handle_signal)
    signal.signal(signal.SIGINT, _handle_signal)

    engine = _build_engine(config)
    r = redis.Redis.from_url(config.redis_url, decode_responses=True)
    s3 = boto3.client(
        "s3",
        endpoint_url=config.s3_endpoint,
        aws_access_key_id=config.s3_access_key,
        aws_secret_access_key=config.s3_secret_key,
        region_name=config.s3_region,
    )
    scheduler = WeightedFairScheduler(
        priority_weight=config.wfq_priority_weight,
        standard_weight=config.wfq_standard_weight,
    )
    cursors: dict[str, str] = {
        config.priority_stream: "0-0",
        config.standard_stream: "0-0",
    }

    logger.info("gdet-worker iniciado engine=%s (egress zero)", config.worker_engine)

    while running:
        try:
            item = _pop_next_job(r, config, scheduler, cursors)
            if item is None:
                time.sleep(0.1)
                continue

            stream_key, entry_id, fields = item
            raw_payload = fields.get("payload")
            if not raw_payload:
                continue

            job = JobMessage.model_validate(json.loads(raw_payload))
            logger.info(
                "processando job_id=%s op=%s lane=%s", job.job_id, job.operation, job.queue_lane
            )

            def is_cancelled(job_id: str = job.job_id) -> bool:
                return bool(r.exists(f"job:cancel:{job_id}"))

            def on_progress(stage: str, percent: int, job_id: str = job.job_id) -> None:
                _publish_status(
                    r,
                    config.status_stream,
                    JobEvent(
                        jobId=job_id,
                        event="job.progress",
                        stage=stage,
                        percent=percent,
                    ),
                )

            _publish_status(
                r,
                config.status_stream,
                JobEvent(
                    jobId=job.job_id,
                    event="job.started",
                    stage="started",
                    percent=5,
                ),
            )

            obj = s3.get_object(Bucket=config.s3_bucket, Key=job.source_object_key)
            source_bytes: bytes = obj["Body"].read()
            mask_bytes: bytes | None = None
            if job.mask_object_key:
                mask_obj = s3.get_object(Bucket=config.s3_bucket, Key=job.mask_object_key)
                mask_bytes = mask_obj["Body"].read()

            try:
                output = engine.run(
                    job,
                    source_bytes,
                    on_progress=on_progress,
                    is_cancelled=is_cancelled,
                    mask_bytes=mask_bytes,
                )
            except JobCancelledError:
                _publish_status(
                    r,
                    config.status_stream,
                    JobEvent(
                        jobId=job.job_id,
                        event="job.cancelled",
                        stage="cancelled",
                        percent=0,
                    ),
                )
                r.xdel(stream_key, entry_id)
                continue
            except StubSimulatedFailure as exc:
                _publish_status(
                    r,
                    config.status_stream,
                    JobEvent(
                        jobId=job.job_id,
                        event="job.failed",
                        stage="failed",
                        percent=0,
                        errorCode=str(exc),
                    ),
                )
                r.xdel(stream_key, entry_id)
                continue
            except InferenceOomError:
                _publish_status(
                    r,
                    config.status_stream,
                    JobEvent(
                        jobId=job.job_id,
                        event="job.failed",
                        stage="failed",
                        percent=0,
                        errorCode="INFERENCE_OOM",
                    ),
                )
                r.xdel(stream_key, entry_id)
                continue
            except UnsupportedOperationError:
                _publish_status(
                    r,
                    config.status_stream,
                    JobEvent(
                        jobId=job.job_id,
                        event="job.failed",
                        stage="failed",
                        percent=0,
                        errorCode="OPERATION_NOT_IMPLEMENTED",
                    ),
                )
                r.xdel(stream_key, entry_id)
                continue

            s3.put_object(
                Bucket=config.s3_bucket,
                Key=output.result.object_key,
                Body=output.object_bytes,
                ContentType=output.result.mime_type,
            )

            _publish_status(
                r,
                config.status_stream,
                JobEvent(
                    jobId=job.job_id,
                    event="job.completed",
                    stage="completed",
                    percent=100,
                    result=output.result,
                ),
            )
            r.xdel(stream_key, entry_id)
        except Exception as exc:  # noqa: BLE001
            logger.warning("erro no loop do worker: %s", type(exc).__name__)
            time.sleep(0.5)


if __name__ == "__main__":
    main()
