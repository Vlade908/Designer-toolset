use std::convert::Infallible;

use axum::{
    extract::{Path, State},
    http::{HeaderMap, StatusCode},
    response::sse::{Event, KeepAlive, Sse},
    Json,
};
use chrono::{Duration, Utc};
use futures::stream::{self, Stream, StreamExt};
use tokio_stream::wrappers::BroadcastStream;
use uuid::Uuid;

use crate::domain::models::{
    CreateJobRequest, CreateJobResponse, ExecutionMode, JobEvent, JobRecord, JobStatus,
    JobStatusResponse, LedgerState, Operation, QueueMessage,
};
use crate::error::AppError;
use crate::http::{resolve_identity, AppState};

pub async fn create_job(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(req): Json<CreateJobRequest>,
) -> Result<(StatusCode, Json<CreateJobResponse>), AppError> {
    let identity = resolve_identity(&headers, &state.config);
    let policy = state.config.tiers.policy(identity.tier)?;

    let idempotency_key = headers
        .get("idempotency-key")
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|s| !s.is_empty() && s.len() <= 128)
        .ok_or_else(|| {
            AppError::bad_request(
                "MISSING_IDEMPOTENCY_KEY",
                "errors.job.missingIdempotencyKey",
                "header Idempotency-Key obrigatório",
            )
        })?
        .to_owned();

    if req.operation == Operation::Inpaint
        && policy.ownership_attestation_required_for_inpaint
        && req.ownership_attestation != Some(true)
    {
        return Err(AppError::unprocessable(
            "OWNERSHIP_ATTESTATION_REQUIRED",
            "errors.job.ownershipAttestationRequired",
            "operação inpaint exige ownershipAttestation: true",
        ));
    }

    if let Some(roi) = &req.normalized_roi {
        roi.validate()?;
    }

    // Valida posse do asset fonte (anti-IDOR).
    let source = {
        let guard = state.assets.read().await;
        guard.get(&req.source_asset_id).cloned()
    }
    .ok_or_else(|| {
        AppError::not_found(
            "ASSET_NOT_FOUND",
            "errors.asset.notFound",
            "sourceAssetId não encontrado",
        )
    })?;
    if source.owner_subject != identity.subject || source.expires_at < Utc::now() {
        return Err(AppError::not_found(
            "ASSET_NOT_FOUND",
            "errors.asset.notFound",
            "sourceAssetId não encontrado",
        ));
    }

    let mask_object_key = if let Some(mask_id) = &req.mask_asset_id {
        let mask = {
            let guard = state.assets.read().await;
            guard.get(mask_id).cloned()
        }
        .ok_or_else(|| {
            AppError::not_found(
                "MASK_ASSET_NOT_FOUND",
                "errors.asset.notFound",
                "maskAssetId não encontrado",
            )
        })?;
        if mask.owner_subject != identity.subject {
            return Err(AppError::not_found(
                "MASK_ASSET_NOT_FOUND",
                "errors.asset.notFound",
                "maskAssetId não encontrado",
            ));
        }
        Some(mask.object_key)
    } else {
        None
    };

    let candidate_job_id = Uuid::now_v7().to_string();
    let reserve = state
        .ledger
        .reserve(&identity.subject, identity.tier, &idempotency_key, &candidate_job_id)
        .await?;

    if reserve.reused_idempotency {
        let existing_job_id = reserve.entry.job_id.clone();
        let expires_at = {
            let guard = state.jobs.read().await;
            guard
                .get(&existing_job_id)
                .map_or_else(|| Utc::now() + Duration::seconds(state.config.asset_ttl_seconds as i64), |j| j.expires_at)
        };
        return Ok((
            StatusCode::ACCEPTED,
            Json(CreateJobResponse {
                job_id: existing_job_id.clone(),
                status: JobStatus::Queued,
                queue_lane: reserve.entry.queue_lane,
                effective_execution_mode: ExecutionMode::Server,
                ledger_entry_id: reserve.entry.id,
                events_url: format!("/api/v1/jobs/{existing_job_id}/events"),
                expires_at,
            }),
        ));
    }

    let now = Utc::now();
    let expires_at = now + Duration::seconds(state.config.asset_ttl_seconds as i64);
    let job_record = JobRecord {
        job_id: candidate_job_id.clone(),
        owner_subject: identity.subject.clone(),
        operation: req.operation,
        status: JobStatus::Queued,
        stage: "queued".to_owned(),
        percent: 0,
        queue_lane: reserve.entry.queue_lane,
        ledger_entry_id: reserve.entry.id.clone(),
        ledger_state: LedgerState::Reserved,
        error_code: None,
        result: None,
        created_at: now,
        updated_at: now,
        expires_at,
    };

    state
        .jobs
        .write()
        .await
        .insert(candidate_job_id.clone(), job_record);

    // Fases 0–3: mesmo quando o cliente pede local_webgpu ou auto, o fallback efetivo é server-side (ADR-0002).
    let effective_execution_mode = match req.execution_mode {
        ExecutionMode::Server | ExecutionMode::Auto | ExecutionMode::LocalWebgpu => {
            ExecutionMode::Server
        }
    };

    let msg = QueueMessage {
        job_id: candidate_job_id.clone(),
        owner_subject: identity.subject,
        queue_lane: reserve.entry.queue_lane,
        ledger_entry_id: reserve.entry.id.clone(),
        operation: req.operation,
        execution_mode: effective_execution_mode,
        source_object_key: source.object_key,
        source_width: source.width,
        source_height: source.height,
        mask_object_key,
        normalized_roi: req.normalized_roi,
        params: req.params,
        created_at: now,
        expires_at,
    };

    if let Err(err) = state.queue.enqueue(&msg).await {
        // Estorno automático garantido se não for possível publicar na fila.
        let _ = state.ledger.refund(&reserve.entry.id, "enqueue_failed").await;
        if let Some(job) = state.jobs.write().await.get_mut(&candidate_job_id) {
            job.status = JobStatus::Failed;
            job.stage = "enqueue_failed".to_owned();
            job.ledger_state = LedgerState::Refunded;
            job.error_code = Some("ENQUEUE_FAILED".to_owned());
        }
        return Err(err);
    }

    let queued_event = JobEvent {
        job_id: candidate_job_id.clone(),
        event: "job.queued".to_owned(),
        stage: "queued".to_owned(),
        percent: 0,
        ledger_state: Some(LedgerState::Reserved),
        error_code: None,
        result: None,
        timestamp: now,
    };
    let _ = state.queue.publish_event(&queued_event).await;

    Ok((
        StatusCode::ACCEPTED,
        Json(CreateJobResponse {
            job_id: candidate_job_id.clone(),
            status: JobStatus::Queued,
            queue_lane: reserve.entry.queue_lane,
            effective_execution_mode: ExecutionMode::Server,
            ledger_entry_id: reserve.entry.id,
            events_url: format!("/api/v1/jobs/{candidate_job_id}/events"),
            expires_at,
        }),
    ))
}

pub async fn get_job(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(job_id): Path<String>,
) -> Result<Json<JobStatusResponse>, AppError> {
    let identity = resolve_identity(&headers, &state.config);
    let job = {
        let guard = state.jobs.read().await;
        guard.get(&job_id).cloned()
    }
    .ok_or_else(|| AppError::not_found("JOB_NOT_FOUND", "errors.job.notFound", "job não encontrado"))?;

    if job.owner_subject != identity.subject {
        return Err(AppError::not_found(
            "JOB_NOT_FOUND",
            "errors.job.notFound",
            "job não encontrado",
        ));
    }

    Ok(Json(JobStatusResponse::from(&job)))
}

pub async fn cancel_job(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(job_id): Path<String>,
) -> Result<Json<JobStatusResponse>, AppError> {
    let identity = resolve_identity(&headers, &state.config);
    let (ledger_entry_id, was_terminal) = {
        let guard = state.jobs.read().await;
        let job = guard.get(&job_id).ok_or_else(|| {
            AppError::not_found("JOB_NOT_FOUND", "errors.job.notFound", "job não encontrado")
        })?;
        if job.owner_subject != identity.subject {
            return Err(AppError::not_found(
                "JOB_NOT_FOUND",
                "errors.job.notFound",
                "job não encontrado",
            ));
        }
        (job.ledger_entry_id.clone(), job.status.is_terminal())
    };

    if !was_terminal {
        let _ = state
            .queue
            .mark_cancelled(&job_id, state.config.asset_ttl_seconds)
            .await;
        let new_state = state
            .ledger
            .refund(&ledger_entry_id, "user_cancelled")
            .await
            .unwrap_or(LedgerState::Refunded);

        let now = Utc::now();
        {
            let mut guard = state.jobs.write().await;
            if let Some(job) = guard.get_mut(&job_id) {
                if !job.status.is_terminal() {
                    job.status = JobStatus::Cancelled;
                    job.stage = "cancelled".to_owned();
                    job.ledger_state = new_state;
                    job.updated_at = now;
                }
            }
        }
        let cancelled_event = JobEvent {
            job_id: job_id.clone(),
            event: "job.cancelled".to_owned(),
            stage: "cancelled".to_owned(),
            percent: 0,
            ledger_state: Some(new_state),
            error_code: None,
            result: None,
            timestamp: now,
        };
        let _ = state.queue.publish_event(&cancelled_event).await;
    }

    let updated = {
        let guard = state.jobs.read().await;
        guard.get(&job_id).cloned()
    }
    .ok_or_else(|| AppError::not_found("JOB_NOT_FOUND", "errors.job.notFound", "job não encontrado"))?;

    Ok(Json(JobStatusResponse::from(&updated)))
}

pub async fn job_events_sse(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(job_id): Path<String>,
) -> Result<Sse<impl Stream<Item = Result<Event, Infallible>>>, AppError> {
    let identity = resolve_identity(&headers, &state.config);
    {
        let guard = state.jobs.read().await;
        let job = guard.get(&job_id).ok_or_else(|| {
            AppError::not_found("JOB_NOT_FOUND", "errors.job.notFound", "job não encontrado")
        })?;
        if job.owner_subject != identity.subject {
            return Err(AppError::not_found(
                "JOB_NOT_FOUND",
                "errors.job.notFound",
                "job não encontrado",
            ));
        }
    }

    let last_event_id = headers
        .get("last-event-id")
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|s| !s.is_empty());

    let rx = state.queue.subscribe(&job_id).await;
    let replay = state.queue.events_since(&job_id, last_event_id).await?;

    let replay_stream = stream::iter(replay).map(|stored| {
        let json = serde_json::to_string(&stored.event).unwrap_or_else(|_| "{}".to_owned());
        Ok::<Event, Infallible>(
            Event::default()
                .id(stored.id)
                .event(stored.event.event)
                .data(json),
        )
    });

    let live_stream = BroadcastStream::new(rx).filter_map(|msg| async move {
        let stored = msg.ok()?;
        let json = serde_json::to_string(&stored.event).unwrap_or_else(|_| "{}".to_owned());
        Some(Ok::<Event, Infallible>(
            Event::default()
                .id(stored.id)
                .event(stored.event.event)
                .data(json),
        ))
    });

    let combined = replay_stream.chain(live_stream);
    Ok(Sse::new(combined).keep_alive(KeepAlive::default()))
}
