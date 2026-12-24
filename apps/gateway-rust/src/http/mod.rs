pub mod assets;
pub mod billing;
pub mod entitlements;
pub mod health;
pub mod jobs;

use std::collections::HashMap;
use std::sync::Arc;

use axum::{
    extract::DefaultBodyLimit,
    http::{header, HeaderMap, HeaderValue, Method},
    routing::{get, post},
    Router,
};
use chrono::Utc;
use hmac::{Hmac, Mac};
use sha2::{Digest, Sha256};
use subtle::ConstantTimeEq;
use tokio::sync::{RwLock, Semaphore};
use tower_http::{
    cors::{AllowOrigin, CorsLayer},
    set_header::SetResponseHeaderLayer,
    trace::TraceLayer,
};

use crate::adapters::{billing::BillingProvider, queue::JobQueue, storage::ObjectStorage};
use crate::config::{AppConfig, TierName};
use crate::domain::billing::{BillingStore, SessionStore};
use crate::domain::ledger::LedgerStore;
use crate::domain::models::{AssetRecord, JobRecord};
use crate::error::AppError;

type HmacSha256 = Hmac<Sha256>;

pub const SESSION_COOKIE_NAME: &str = "gdet_session";
const MAX_WEBHOOK_BODY_BYTES: usize = 256 * 1024;

#[derive(Clone)]
pub struct AppState {
    pub config: Arc<AppConfig>,
    pub ledger: Arc<dyn LedgerStore>,
    pub billing_store: Arc<dyn BillingStore>,
    pub session_store: Arc<dyn SessionStore>,
    pub billing_provider: Arc<dyn BillingProvider>,
    pub db_health: Option<crate::adapters::db::PgStore>,
    pub storage: Arc<dyn ObjectStorage>,
    pub queue: Arc<dyn JobQueue>,
    pub assets: Arc<RwLock<HashMap<String, AssetRecord>>>,
    pub jobs: Arc<RwLock<HashMap<String, JobRecord>>>,
    pub sanitizer_semaphore: Arc<Semaphore>,
}

#[derive(Debug, Clone)]
pub struct RequestIdentity {
    pub subject: String,
    pub subject_type: String,
    pub tier: TierName,
}

pub fn hash_session_token(raw_token: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(raw_token.as_bytes());
    hex::encode(hasher.finalize())
}

pub fn sign_session_cookie_value(raw_token: &str, secret: &str) -> Result<String, AppError> {
    let mut mac = HmacSha256::new_from_slice(secret.as_bytes())
        .map_err(|_| AppError::internal("SESSION_SIGNING_SECRET inválido"))?;
    mac.update(raw_token.as_bytes());
    let sig_hex = hex::encode(mac.finalize().into_bytes());
    Ok(format!("{raw_token}.{sig_hex}"))
}

pub fn verify_signed_session_value(signed: &str, secret: &str) -> Option<String> {
    let (token, sig_hex) = signed.split_once('.')?;
    if token.is_empty() || token.len() > 256 {
        return None;
    }
    let decoded_sig = hex::decode(sig_hex).ok()?;
    let mut mac = HmacSha256::new_from_slice(secret.as_bytes()).ok()?;
    mac.update(token.as_bytes());
    let expected = mac.finalize().into_bytes();
    if decoded_sig.len() == expected.len() && bool::from(decoded_sig.ct_eq(&expected)) {
        Some(token.to_owned())
    } else {
        None
    }
}

pub fn build_session_set_cookie(
    raw_token: &str,
    config: &AppConfig,
) -> Result<HeaderValue, AppError> {
    let signed = sign_session_cookie_value(raw_token, &config.session_signing_secret)?;
    let secure_attr = if config.is_local() { "" } else { "; Secure" };
    let value = format!(
        "{SESSION_COOKIE_NAME}={signed}; HttpOnly; Path=/; SameSite=Lax; Max-Age={}{secure_attr}",
        config.session_ttl_seconds
    );
    HeaderValue::from_str(&value)
        .map_err(|_| AppError::internal("falha ao construir header Set-Cookie"))
}

pub fn extract_session_token_from_headers(headers: &HeaderMap, secret: &str) -> Option<String> {
    if let Some(auth) = headers
        .get(header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
    {
        if let Some(bearer) = auth.strip_prefix("Bearer ").map(str::trim) {
            if let Some(tok) = verify_signed_session_value(bearer, secret) {
                return Some(tok);
            }
        }
    }

    for cookie_hdr in headers.get_all(header::COOKIE) {
        let Ok(raw) = cookie_hdr.to_str() else {
            continue;
        };
        for pair in raw.split(';') {
            let trimmed = pair.trim();
            if let Some(val) = trimmed.strip_prefix(&format!("{SESSION_COOKIE_NAME}=")) {
                if let Some(tok) = verify_signed_session_value(val, secret) {
                    return Some(tok);
                }
            }
        }
    }
    None
}

/// Resolve identidade e tier efetivo do chamador.
/// - Em `APP_ENV=local`, aceita `X-GDET-Subject` (e `X-GDET-Tier` opcional; caso ausente,
///   consulta o tier efetivo na assinatura do Postgres para refletir upgrades de webhook).
/// - Em todos os ambientes, aceita cookie assinado `gdet_session` (`HttpOnly`) ou `Authorization: Bearer`.
/// - Sem cookie válido: em `local`, usa `local-anon-session`; fora de `local`, exige sessão válida
///   (emitida por `GET /api/v1/entitlements/me` ou `POST /api/v1/auth/session`).
pub async fn resolve_identity(
    headers: &HeaderMap,
    state: &AppState,
) -> Result<RequestIdentity, AppError> {
    if state.config.is_local() {
        if let Some(local_subject) = headers
            .get("x-gdet-subject")
            .and_then(|v| v.to_str().ok())
            .map(str::trim)
            .filter(|s| !s.is_empty() && s.len() <= 128)
        {
            let override_tier = headers
                .get("x-gdet-tier")
                .and_then(|v| v.to_str().ok())
                .and_then(TierName::from_header);
            let tier = match override_tier {
                Some(t) => t,
                None => state
                    .billing_store
                    .resolve_effective_tier(local_subject)
                    .await
                    .unwrap_or(TierName::Free),
            };
            let subject_type = if tier == TierName::Free {
                "anonymous_session"
            } else {
                "authenticated_account"
            };
            return Ok(RequestIdentity {
                subject: local_subject.to_owned(),
                subject_type: subject_type.to_owned(),
                tier,
            });
        }
    }

    if let Some(raw_token) =
        extract_session_token_from_headers(headers, &state.config.session_signing_secret)
    {
        let token_hash = hash_session_token(&raw_token);
        if let Some(session) = state
            .session_store
            .find_valid_session_by_token_hash(&token_hash, Utc::now())
            .await?
        {
            let tier = state
                .billing_store
                .resolve_effective_tier(&session.subject)
                .await?;
            return Ok(RequestIdentity {
                subject: session.subject,
                subject_type: session.subject_type,
                tier,
            });
        }
    }

    if state.config.is_local() {
        let subject = "local-anon-session".to_owned();
        let tier = state
            .billing_store
            .resolve_effective_tier(&subject)
            .await
            .unwrap_or(TierName::Free);
        return Ok(RequestIdentity {
            subject,
            subject_type: if tier == TierName::Free {
                "anonymous_session".to_owned()
            } else {
                "authenticated_account".to_owned()
            },
            tier,
        });
    }

    Err(AppError::unauthorized(
        "SESSION_REQUIRED",
        "errors.auth.sessionRequired",
        "sessão válida necessária",
    ))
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
        .allow_credentials(true)
        .allow_methods([Method::GET, Method::POST, Method::DELETE, Method::OPTIONS])
        .allow_headers([
            header::CONTENT_TYPE,
            header::ACCEPT,
            header::AUTHORIZATION,
            header::COOKIE,
            header::HeaderName::from_static("idempotency-key"),
            header::HeaderName::from_static("last-event-id"),
            header::HeaderName::from_static("x-gdet-subject"),
            header::HeaderName::from_static("x-gdet-tier"),
            header::HeaderName::from_static("x-gdet-webhook-signature"),
            header::HeaderName::from_static("stripe-signature"),
        ]);

    let webhook_route = Router::new()
        .route(
            "/api/v1/billing/webhooks/{provider}",
            post(billing::handle_webhook),
        )
        .layer(DefaultBodyLimit::max(MAX_WEBHOOK_BODY_BYTES));

    Router::new()
        .route("/healthz", get(health::healthz))
        .route("/readyz", get(health::readyz))
        .route("/api/v1/auth/session", post(billing::create_session))
        .route("/api/v1/entitlements/me", get(entitlements::get_me))
        .route("/api/v1/billing/plans", get(billing::list_plans))
        .route("/api/v1/billing/checkout", post(billing::create_checkout))
        .route("/api/v1/billing/portal", post(billing::create_portal))
        .route("/api/v1/usage/history", get(billing::usage_history))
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
        .merge(webhook_route)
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
