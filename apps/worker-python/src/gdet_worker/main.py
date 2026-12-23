from __future__ import annotations

import json
import logging
import signal
import sys
import time
from typing import Any

import boto3
import redis

from gdet_worker.config import WorkerConfig
from gdet_worker.contracts import JobEvent, JobMessage
from gdet_worker.scheduler import WeightedFairScheduler
from gdet_worker.stub_engine import JobCancelledError, StubInferenceEngine, StubSimulatedFailure

logger = logging.getLogger("gdet_worker")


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


def main() -> None:
    _configure_logging()
    config = WorkerConfig.from_env()
    running = True

    def _handle_signal(_signum: int, _frame: Any) -> None:
        nonlocal running
        running = False

    signal.signal(signal.SIGTERM, _handle_signal)
    signal.signal(signal.SIGINT, _handle_signal)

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
    engine = StubInferenceEngine(
        step_delay_ms=config.stub_step_delay_ms,
        default_padding_px=config.inpaint_padding_px,
    )
    cursors: dict[str, str] = {
        config.priority_stream: "0-0",
        config.standard_stream: "0-0",
    }

    logger.info("gdet-worker iniciado em modo stub (CPU-only, egress zero)")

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

            try:
                output = engine.run(
                    job,
                    source_bytes,
                    on_progress=on_progress,
                    is_cancelled=is_cancelled,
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
