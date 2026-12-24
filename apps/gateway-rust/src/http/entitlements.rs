use axum::{
    extract::State,
    http::{header, HeaderMap},
    response::{IntoResponse, Response},
    Json,
};
use chrono::{Duration, Utc};
use uuid::Uuid;

use crate::config::TierName;
use crate::domain::billing::NewSession;
use crate::domain::models::{EntitlementsResponse, TierFeaturesResponse, TierLimitsResponse};
use crate::error::AppError;
use crate::http::{
    build_session_set_cookie, hash_session_token, resolve_identity, AppState, RequestIdentity,
};

pub async fn get_me(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Response, AppError> {
    let mut set_cookie_header = None;
    let identity = match resolve_identity(&headers, &state).await {
        Ok(id) => id,
        Err(AppError::Unauthorized { .. }) => {
            // Em staging/production, primeiro acesso emite sessão anônima assinada (free) via cookie HttpOnly.
            let subject = format!("anon_{}", Uuid::now_v7());
            let raw_token = format!("gdt_{}", Uuid::now_v7().simple());
            let token_hash = hash_session_token(&raw_token);
            let expires_at =
                Utc::now() + Duration::seconds(state.config.session_ttl_seconds as i64);
            let session = state
                .session_store
                .create_session(NewSession {
                    subject: subject.clone(),
                    token_hash,
                    subject_type: "anonymous_session".to_owned(),
                    email: None,
                    display_name: None,
                    expires_at,
                })
                .await?;
            set_cookie_header = Some(build_session_set_cookie(&raw_token, &state.config)?);
            RequestIdentity {
                subject: session.subject,
                subject_type: session.subject_type,
                tier: TierName::Free,
            }
        }
        Err(err) => return Err(err),
    };

    let policy = state.config.tiers.policy(identity.tier)?;
    let quota = state.ledger.snapshot(&identity.subject, identity.tier).await?;

    let mut resp = Json(EntitlementsResponse {
        subject_type: identity.subject_type,
        tier: identity.tier,
        quota,
        limits: TierLimitsResponse {
            max_upload_bytes: policy.max_upload_bytes,
            max_input_megapixels: policy.max_input_megapixels,
            max_upscale_output_megapixels: policy.max_upscale_output_megapixels,
            max_inpaint_mask_coverage_percent: policy.max_inpaint_mask_coverage_percent,
            allowed_upscale_factors: policy.allowed_upscale_factors.clone(),
            allowed_execution_modes: policy.allowed_execution_modes.clone(),
        },
        queue_lane: policy.queue_lane,
        features: TierFeaturesResponse {
            local_web_gpu_enabled: policy.local_web_gpu_enabled,
            batch_jobs_enabled: policy.batch_jobs_enabled,
            ownership_attestation_required_for_inpaint: policy
                .ownership_attestation_required_for_inpaint,
            free_tier_paused: state.config.free_tier_paused,
        },
    })
    .into_response();

    if let Some(cookie) = set_cookie_header {
        resp.headers_mut().append(header::SET_COOKIE, cookie);
    }
    Ok(resp)
}
