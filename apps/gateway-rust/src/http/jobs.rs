use std::collections::HashMap;
use std::convert::Infallible;

use axum::{
    extract::{Path, State},
    http::{HeaderMap, StatusCode},
    response::sse::{Event, KeepAlive, Sse},
    Json,
};
use chrono::{Duration, Utc};
use futures::stream::{Stream, StreamExt};
use serde_json::Value;
use uuid::Uuid;

use crate::config::TierPolicy;
use crate::domain::ephemeral::JobTransition;
use crate::domain::models::{
    CreateJobRequest, CreateJobResponse, ExecutionMode, JobEvent, JobRecord, JobStatus,
    JobStatusResponse, LedgerState, Operation, QueueMessage,
};
use crate::domain::sanitizer::validate_inpaint_mask_png;
use crate::error::AppError;
use crate::http::{resolve_identity, AppState};

/// Valida fator de escala e teto de megapixels de saída do upscale contra a política do tier
/// antes de reservar qualquer crédito no ledger (zero hardcode).
pub fn validate_upscale_request(
    source_w: u32,
    source_h: u32,
    params: &HashMap<String, Value>,
    policy: &TierPolicy,
) -> Result<u8, AppError> {
    let raw_factor = match params.get("scaleFactor") {
        Some(v) => v
            .as_u64()
            .and_then(|n| u8::try_from(n).ok())
            .ok_or_else(|| {
                AppError::unprocessable(
                    "UNSUPPORTED_SCALE_FACTOR",
                    "errors.job.unsupportedScaleFactor",
                    "scaleFactor inválido",
                )
            })?,
        None => 2,
    };

    if !policy.allowed_upscale_factors.contains(&raw_factor) {
        return Err(AppError::unprocessable(
            "UNSUPPORTED_SCALE_FACTOR",
            "errors.job.unsupportedScaleFactor",
            "fator de escala não permitido para o tier atual",
        ));
    }

    let factor_u32 = u32::from(raw_factor);
    let out_w = source_w.checked_mul(factor_u32).ok_or_else(|| {
        AppError::unprocessable(
            "UPSCALE_OUTPUT_EXCEEDS_TIER",
            "errors.job.upscaleExceedsTier",
            "overflow ao calcular largura de saída do upscale",
        )
    })?;
    let out_h = source_h.checked_mul(factor_u32).ok_or_else(|| {
        AppError::unprocessable(
            "UPSCALE_OUTPUT_EXCEEDS_TIER",
            "errors.job.upscaleExceedsTier",
            "overflow ao calcular altura de saída do upscale",
        )
    })?;
    let out_pixels = out_w.checked_mul(out_h).ok_or_else(|| {
        AppError::unprocessable(
            "UPSCALE_OUTPUT_EXCEEDS_TIER",
            "errors.job.upscaleExceedsTier",
            "overflow ao calcular megapixels de saída",
        )
    })?;
    let max_pixels = policy
        .max_upscale_output_megapixels
        .checked_mul(1_000_000)
        .ok_or_else(|| AppError::internal("overflow em max_upscale_output_megapixels"))?;

    if out_pixels > max_pixels {
        return Err(AppError::unprocessable(
            "UPSCALE_OUTPUT_EXCEEDS_TIER",
            "errors.job.upscaleExceedsTier",
            "resolução de saída excede o limite do tier atual",
        ));
    }

    Ok(raw_factor)
}

pub async fn create_job(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(req): Json<CreateJobRequest>,
) -> Result<(StatusCode, Json<CreateJobResponse>), AppError> {
    let identity = resolve_identity(&headers, &state).await?;
    if !state.config.cloud_worker_enabled {
        tracing::warn!(
            operation = req.operation.as_str(),
            "job rejeitado: CLOUD_WORKER_ENABLED=false (nenhum worker ativo neste ambiente)"
        );
        return Err(AppError::unavailable_with_code(
            "CLOUD_WORKER_OFFLINE",
            "errors.job.cloudWorkerOffline",
            "worker de processamento em nuvem indisponível neste ambiente",
        ));
    }
    if identity.tier == crate::config::TierName::Free && state.config.free_tier_paused {
        return Err(AppError::unavailable_with_code(
            "FREE_TIER_PAUSED",
            "errors.quota.freeTierPaused",
            "fila gratuita temporariamente pausada para proteção de orçamento",
        ));
    }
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
    let source = state
        .ephemeral
        .get_asset(&req.source_asset_id)
        .await?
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

    if req.operation == Operation::Upscale {
        let _ = validate_upscale_request(source.width, source.height, &req.params, policy)?;
    }

    let mask_object_key = if let Some(mask_id) = &req.mask_asset_id {
        let mask = state
            .ephemeral
            .get_asset(mask_id)
            .await?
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

    if req.operation == Operation::Inpaint {
        if let Some(mask_key) = &mask_object_key {
            let mask_bytes = state.storage.get_object(mask_key).await?;
            let max_cov = policy.max_inpaint_mask_coverage_percent;
            let _permit = state
                .sanitizer_semaphore
                .clone()
                .acquire_owned()
                .await
                .map_err(|_| AppError::unavailable("validador de máscara sobrecarregado"))?;
            let _cov = tokio::task::spawn_blocking(move || {
                validate_inpaint_mask_png(&mask_bytes, max_cov)
            })
            .await
            .map_err(|err| AppError::internal(format!("falha ao validar máscara: {err}")))??;
        } else if let Some(roi) = &req.normalized_roi {
            let roi_cov_pct = roi.width * roi.height * 100.0;
            if roi_cov_pct > f64::from(policy.max_inpaint_mask_coverage_percent) {
                return Err(AppError::unprocessable(
                    "INPAINT_MASK_TOO_LARGE",
                    "errors.job.inpaintMaskTooLarge",
                    "região ROI excede a cobertura máxima do tier atual",
                ));
            }
        }
    }

    let candidate_job_id = Uuid::now_v7().to_string();
    let now = Utc::now();
    let expires_at = now + Duration::seconds(state.config.asset_ttl_seconds as i64);
    let reserve = state
        .ledger
        .reserve(
            &identity.subject,
            identity.tier,
            &idempotency_key,
            &candidate_job_id,
            req.operation,
            expires_at,
        )
        .await?;

    if reserve.reused_idempotency {
        let existing_job_id = reserve.entry.job_id.clone();
        let reused_expires_at = state
            .ephemeral
            .get_job(&existing_job_id)
            .await
            .ok()
            .flatten()
            .map_or(reserve.entry.expires_at, |j| j.expires_at);
        return Ok((
            StatusCode::ACCEPTED,
            Json(CreateJobResponse {
                job_id: existing_job_id.clone(),
                status: JobStatus::Queued,
                queue_lane: reserve.entry.queue_lane,
                effective_execution_mode: ExecutionMode::Server,
                ledger_entry_id: reserve.entry.id,
                events_url: format!("/api/v1/jobs/{existing_job_id}/events"),
                expires_at: reused_expires_at,
            }),
        ));
    }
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

    state.ephemeral.put_job(job_record).await?;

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
        let _ = state
            .ephemeral
            .update_job_if_non_terminal(
                &candidate_job_id,
                JobTransition {
                    status: JobStatus::Failed,
                    stage: "enqueue_failed".to_owned(),
                    percent: Some(0),
                    ledger_state: LedgerState::Refunded,
                    error_code: Some("ENQUEUE_FAILED".to_owned()),
                    result: None,
                    updated_at: Utc::now(),
                },
            )
            .await;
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
    let identity = resolve_identity(&headers, &state).await?;
    let job = state
        .ephemeral
        .get_job(&job_id)
        .await?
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
    let identity = resolve_identity(&headers, &state).await?;
    let (ledger_entry_id, was_terminal) = {
        let job = state.ephemeral.get_job(&job_id).await?.ok_or_else(|| {
            AppError::not_found("JOB_NOT_FOUND", "errors.job.notFound", "job não encontrado")
        })?;
        if job.owner_subject != identity.subject {
            return Err(AppError::not_found(
                "JOB_NOT_FOUND",
                "errors.job.notFound",
                "job não encontrado",
            ));
        }
        (job.ledger_entry_id, job.status.is_terminal())
    };

    if !was_terminal {
        let now = Utc::now();
        let updated_opt = state
            .ephemeral
            .update_job_if_non_terminal(
                &job_id,
                JobTransition {
                    status: JobStatus::Cancelled,
                    stage: "cancelled".to_owned(),
                    percent: None,
                    ledger_state: LedgerState::Refunded,
                    error_code: None,
                    result: None,
                    updated_at: now,
                },
            )
            .await?;

        if updated_opt.is_some() {
            let _ = state
                .queue
                .mark_cancelled(&job_id, state.config.asset_ttl_seconds)
                .await;
            let new_state = state
                .ledger
                .refund(&ledger_entry_id, "user_cancelled")
                .await
                .unwrap_or(LedgerState::Refunded);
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
    }

    let updated = state
        .ephemeral
        .get_job(&job_id)
        .await?
        .ok_or_else(|| AppError::not_found("JOB_NOT_FOUND", "errors.job.notFound", "job não encontrado"))?;

    Ok(Json(JobStatusResponse::from(&updated)))
}

pub async fn job_events_sse(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(job_id): Path<String>,
) -> Result<Sse<impl Stream<Item = Result<Event, Infallible>>>, AppError> {
    let identity = resolve_identity(&headers, &state).await?;
    {
        let job = state.ephemeral.get_job(&job_id).await?.ok_or_else(|| {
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

    let event_stream = state
        .queue
        .event_stream(&job_id, last_event_id)
        .await?
        .map(|stored| {
            let json = serde_json::to_string(&stored.event).unwrap_or_else(|_| "{}".to_owned());
            Ok::<Event, Infallible>(
                Event::default()
                    .id(stored.id)
                    .event(stored.event.event)
                    .data(json),
            )
        });

    Ok(Sse::new(event_stream).keep_alive(KeepAlive::default()))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::{QueueLane, QuotaPeriod};

    fn policy(max_out_mp: u32) -> TierPolicy {
        TierPolicy {
            quota_period: QuotaPeriod::Daily,
            quota_limit: 15,
            max_upload_bytes: 15_728_640,
            max_input_megapixels: 12,
            max_upscale_output_megapixels: max_out_mp,
            max_inpaint_mask_coverage_percent: 35,
            allowed_upscale_factors: vec![2, 4],
            max_concurrent_jobs: 1,
            queue_lane: QueueLane::Standard,
            allowed_execution_modes: vec!["server".to_owned()],
            local_web_gpu_enabled: false,
            batch_jobs_enabled: false,
            ownership_attestation_required_for_inpaint: true,
            monthly_price_cents: 0,
            currency: "USD".to_owned(),
            provider_price_ids: HashMap::new(),
        }
    }

    #[test]
    fn validates_upscale_scale_factor_and_tier_megapixels() {
        let free = policy(16);
        let pro = policy(64);

        let mut p2 = HashMap::new();
        p2.insert("scaleFactor".to_owned(), Value::from(2));
        let mut p4 = HashMap::new();
        p4.insert("scaleFactor".to_owned(), Value::from(4));
        let mut p8 = HashMap::new();
        p8.insert("scaleFactor".to_owned(), Value::from(8));

        // 1920x1080 = 2.07 MP -> 2x = 8.29 MP (ok free), 4x = 33.17 MP (bloqueia free, ok pro).
        assert_eq!(validate_upscale_request(1920, 1080, &p2, &free).ok(), Some(2));
        assert!(matches!(
            validate_upscale_request(1920, 1080, &p4, &free),
            Err(AppError::UnprocessableEntity {
                code: "UPSCALE_OUTPUT_EXCEEDS_TIER",
                ..
            })
        ));
        assert_eq!(validate_upscale_request(1920, 1080, &p4, &pro).ok(), Some(4));
        assert!(matches!(
            validate_upscale_request(512, 512, &p8, &pro),
            Err(AppError::UnprocessableEntity {
                code: "UNSUPPORTED_SCALE_FACTOR",
                ..
            })
        ));
    }
}
