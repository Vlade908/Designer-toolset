pub mod assets;
pub mod entitlements;
pub mod health;
pub mod jobs;

use std::collections::HashMap;
use std::sync::Arc;

use axum::{
    http::{header, HeaderMap, HeaderValue, Method},
    routing::{get, post},
    Router,
};
use tokio::sync::{RwLock, Semaphore};
use tower_http::{
    cors::{AllowOrigin, CorsLayer},
    set_header::SetResponseHeaderLayer,
    trace::TraceLayer,
};

use crate::adapters::{queue::JobQueue, storage::ObjectStorage};
use crate::config::{AppConfig, TierName};
use crate::domain::ledger::QuotaLedger;
use crate::domain::models::{AssetRecord, JobRecord};

#[derive(Clone)]
pub struct AppState {
    pub config: Arc<AppConfig>,
    pub ledger: Arc<QuotaLedger>,
    pub storage: Arc<dyn ObjectStorage>,
    pub queue: Arc<dyn JobQueue>,
    pub assets: Arc<RwLock<HashMap<String, AssetRecord>>>,
    pub jobs: Arc<RwLock<HashMap<String, JobRecord>>>,
    pub sanitizer_semaphore: Arc<Semaphore>,
}

#[derive(Debug, Clone)]
pub struct RequestIdentity {
    pub subject: String,
    pub subject_type: &'static str,
    pub tier: TierName,
}

/// Resolve identidade e tier do chamador.
/// Em `APP_ENV=local`, permite `X-GDET-Subject` e `X-GDET-Tier` para facilitar testes locais.
/// Em staging/production, os headers de override são ignorados e usa sessão segura/padrão `free`.
pub fn resolve_identity(headers: &HeaderMap, config: &AppConfig) -> RequestIdentity {
    let local_subject = if config.is_local() {
        headers
            .get("x-gdet-subject")
            .and_then(|v| v.to_str().ok())
            .map(str::trim)
            .filter(|s| !s.is_empty() && s.len() <= 128)
            .map(ToOwned::to_owned)
    } else {
        None
    };

    let subject = local_subject.unwrap_or_else(|| "local-anon-session".to_owned());

    let tier = if config.is_local() {
        headers
            .get("x-gdet-tier")
            .and_then(|v| v.to_str().ok())
            .and_then(TierName::from_header)
            .unwrap_or(TierName::Free)
    } else {
        TierName::Free
    };

    let subject_type = match tier {
        TierName::Free => "anonymous_session",
        TierName::Pro | TierName::Studio => "authenticated_account",
    };

    RequestIdentity {
        subject,
        subject_type,
        tier,
    }
}

pub fn build_router(state: AppState) -> Router {
    let allowed_origins: Vec<HeaderValue> = state
        .config
        .cors_allowed_origins
        .iter()
        .filter_map(|origin| HeaderValue::from_str(origin).ok())
        .collect();

    let cors = CorsLayer::new()
        .allow_origin(AllowOrigin::list(allowed_origins))
        .allow_methods([Method::GET, Method::POST, Method::DELETE, Method::OPTIONS])
        .allow_headers([
            header::CONTENT_TYPE,
            header::ACCEPT,
            header::HeaderName::from_static("idempotency-key"),
            header::HeaderName::from_static("last-event-id"),
            header::HeaderName::from_static("x-gdet-subject"),
            header::HeaderName::from_static("x-gdet-tier"),
        ]);

    Router::new()
        .route("/healthz", get(health::healthz))
        .route("/readyz", get(health::readyz))
        .route("/api/v1/entitlements/me", get(entitlements::get_me))
        .route("/api/v1/assets/upload", post(assets::upload_asset))
        .route(
            "/api/v1/assets/{asset_id}",
            get(assets::get_asset).delete(assets::delete_asset),
        )
        .route(
            "/api/v1/assets/{asset_id}/proxy",
            get(assets::get_asset_proxy),
        )
        .route(
            "/api/v1/assets/{asset_id}/export",
            get(assets::export_transparent_png),
        )
        .route(
            "/api/v1/assets/{asset_id}/composite",
            get(assets::export_patch_composite_png),
        )
        .route("/api/v1/jobs", post(jobs::create_job))
        .route(
            "/api/v1/jobs/{job_id}",
            get(jobs::get_job).delete(jobs::cancel_job),
        )
        .route("/api/v1/jobs/{job_id}/events", get(jobs::job_events_sse))
        .layer(cors)
        .layer(SetResponseHeaderLayer::overriding(
            header::X_CONTENT_TYPE_OPTIONS,
            HeaderValue::from_static("nosniff"),
        ))
        .layer(SetResponseHeaderLayer::overriding(
            header::X_FRAME_OPTIONS,
            HeaderValue::from_static("DENY"),
        ))
        .layer(SetResponseHeaderLayer::overriding(
            header::REFERRER_POLICY,
            HeaderValue::from_static("no-referrer"),
        ))
        .layer(TraceLayer::new_for_http())
        .with_state(state)
}
