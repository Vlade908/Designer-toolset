from __future__ import annotations

from datetime import UTC, datetime
from typing import Any, Literal

from pydantic import BaseModel, ConfigDict, Field


class CamelModel(BaseModel):
    model_config = ConfigDict(populate_by_name=True, extra="forbid")


class NormalizedRoi(CamelModel):
    x: float = Field(ge=0.0, le=1.0)
    y: float = Field(ge=0.0, le=1.0)
    width: float = Field(gt=0.0, le=1.0)
    height: float = Field(gt=0.0, le=1.0)


class Offset(CamelModel):
    x: int = Field(ge=0)
    y: int = Field(ge=0)


class BoundingBox(CamelModel):
    width: int = Field(ge=1)
    height: int = Field(ge=1)


class LayerProvenance(CamelModel):
    model: str
    model_version: str = Field(alias="modelVersion")
    execution_mode: Literal["server", "local_webgpu"] = Field(alias="executionMode")


class JobResult(CamelModel):
    layer_type: Literal["raster", "mask", "patch"] = Field(alias="layerType")
    asset_id: str = Field(alias="assetId")
    object_key: str = Field(alias="objectKey")
    mime_type: Literal["image/png", "image/webp"] = Field(alias="mimeType")
    sha256: str = Field(pattern=r"^[a-f0-9]{64}$")
    offset: Offset
    bounding_box: BoundingBox = Field(alias="boundingBox")
    provenance: LayerProvenance


class JobMessage(CamelModel):
    job_id: str = Field(alias="jobId")
    owner_subject: str = Field(alias="ownerSubject")
    queue_lane: Literal["priority", "standard"] = Field(alias="queueLane")
    ledger_entry_id: str = Field(alias="ledgerEntryId")
    operation: Literal["remove_bg", "upscale", "inpaint"]
    execution_mode: Literal["server", "local_webgpu", "auto"] = Field(alias="executionMode")
    source_object_key: str = Field(alias="sourceObjectKey")
    source_width: int = Field(alias="sourceWidth", ge=1)
    source_height: int = Field(alias="sourceHeight", ge=1)
    mask_object_key: str | None = Field(default=None, alias="maskObjectKey")
    normalized_roi: NormalizedRoi | None = Field(default=None, alias="normalizedRoi")
    params: dict[str, Any] = Field(default_factory=dict)
    created_at: datetime = Field(alias="createdAt")
    expires_at: datetime = Field(alias="expiresAt")


class JobEvent(CamelModel):
    job_id: str = Field(alias="jobId")
    event: Literal[
        "job.queued",
        "job.started",
        "job.progress",
        "job.completed",
        "job.failed",
        "job.cancelled",
    ]
    stage: str
    percent: int = Field(ge=0, le=100)
    ledger_state: Literal["reserved", "committed", "refunded"] | None = Field(
        default=None, alias="ledgerState"
    )
    error_code: str | None = Field(default=None, alias="errorCode")
    result: JobResult | None = None
    timestamp: datetime = Field(default_factory=lambda: datetime.now(UTC))
