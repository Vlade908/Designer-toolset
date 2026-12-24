use axum::{extract::State, http::HeaderMap, Json};

use crate::domain::models::{EntitlementsResponse, TierFeaturesResponse, TierLimitsResponse};
use crate::error::AppError;
use crate::http::{resolve_identity, AppState};

pub async fn get_me(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<EntitlementsResponse>, AppError> {
    let identity = resolve_identity(&headers, &state.config);
    let policy = state.config.tiers.policy(identity.tier)?;
    let quota = state.ledger.snapshot(&identity.subject, identity.tier).await?;

    Ok(Json(EntitlementsResponse {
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
        },
    }))
}
