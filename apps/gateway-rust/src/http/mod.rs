pub mod assets;
pub mod billing;
pub mod entitlements;
pub mod health;
pub mod jobs;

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
use tokio::sync::Semaphore;
use tower_http::{
    cors::{AllowOrigin, CorsLayer},
    set_header::SetResponseHeaderLayer,
    trace::TraceLayer,
};

use crate::adapters::{billing::BillingProvider, queue::JobQueue, storage::ObjectStorage};
use crate::config::{AppConfig, CookieSameSite, TierName};
use crate::domain::billing::{BillingStore, SessionStore};
use crate::domain::ephemeral::EphemeralStateStore;
use crate::domain::ledger::LedgerStore;
use crate::error::AppError;

type HmacSha256 = Hmac<Sha256>;

pub const SESSION_COOKIE_NAME: &str = "gdet_session";
const MAX_WEBHOOK_BODY_BYTES: usize = 256 * 1024;
const DEFAULT_FALLBACK_UPLOAD_BYTES: usize = 15 * 1024 * 1024;
const MULTIPART_OVERHEAD_BYTES: usize = 1024 * 1024;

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
    pub ephemeral: Arc<dyn EphemeralStateStore>,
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
    let same_site = config.cookie_same_site;
    let requires_secure = !config.is_local() || same_site == CookieSameSite::None;
    let secure_attr = if requires_secure { "; Secure" } else { "" };
    let value = format!(
        "{SESSION_COOKIE_NAME}={signed}; HttpOnly; Path=/; SameSite={}; Max-Age={}{secure_attr}",
        same_site.as_str(),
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

    let max_tier_upload_bytes = state
        .config
        .tiers
        .ordered_tiers()
        .into_iter()
        .map(|(_, policy)| policy.max_upload_bytes)
        .max()
        .unwrap_or(DEFAULT_FALLBACK_UPLOAD_BYTES);
    let upload_body_limit = max_tier_upload_bytes.saturating_add(MULTIPART_OVERHEAD_BYTES);

    let upload_route = Router::new()
        .route("/api/v1/assets/upload", post(assets::upload_asset))
        .layer(DefaultBodyLimit::max(upload_body_limit));

    Router::new()
        .route("/healthz", get(health::healthz))
        .route("/readyz", get(health::readyz))
        .route("/api/v1/auth/session", post(billing::create_session))
        .route("/api/v1/entitlements/me", get(entitlements::get_me))
        .route("/api/v1/billing/plans", get(billing::list_plans))
        .route("/api/v1/billing/checkout", post(billing::create_checkout))
        .route("/api/v1/billing/portal", post(billing::create_portal))
        .route("/api/v1/usage/history", get(billing::usage_history))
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
        .merge(upload_route)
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

#[cfg(test)]
mod tests {
    use std::collections::HashMap;
    use std::net::SocketAddr;

    use super::*;
    use crate::config::{
        TiersConfig, DEFAULT_BILLING_WEBHOOK_SECRET, DEFAULT_S3_DEV_CREDENTIAL,
        DEFAULT_SESSION_SIGNING_SECRET,
    };

    fn test_config(app_env: &str, same_site: CookieSameSite) -> AppConfig {
        AppConfig {
            app_env: app_env.to_owned(),
            http_bind: SocketAddr::from(([127, 0, 0, 1], 8080)),
            cors_allowed_origins: vec!["https://example.com".to_owned()],
            tiers: TiersConfig {
                schema_version: "1.0".to_owned(),
                tiers: HashMap::new(),
            },
            db_backend: "memory".to_owned(),
            database_url: String::new(),
            db_max_connections: 5,
            db_auto_migrate: false,
            billing_provider: "mock".to_owned(),
            billing_webhook_secret: DEFAULT_BILLING_WEBHOOK_SECRET.to_owned(),
            stripe_api_key: None,
            billing_success_url: "https://example.com/?billing=success".to_owned(),
            billing_cancel_url: "https://example.com/?billing=cancelled".to_owned(),
            session_signing_secret: DEFAULT_SESSION_SIGNING_SECRET.to_owned(),
            session_ttl_seconds: 3600,
            cookie_same_site: same_site,
            free_tier_paused: false,
            cloud_worker_enabled: true,
            storage_backend: "memory".to_owned(),
            s3_endpoint: String::new(),
            s3_bucket: String::new(),
            s3_region: "us-east-1".to_owned(),
            s3_access_key: DEFAULT_S3_DEV_CREDENTIAL.to_owned(),
            s3_secret_key: DEFAULT_S3_DEV_CREDENTIAL.to_owned(),
            asset_ttl_seconds: 1800,
            queue_backend: "memory".to_owned(),
            redis_url: "redis://127.0.0.1:6379".to_owned(),
            sse_replay_max_events: 50,
            job_timeout_seconds: 120,
            sanitizer_max_concurrency: 2,
            proxy_max_edge_desktop: 2048,
            proxy_max_edge_mobile: 1280,
        }
    }

    fn cookie_header_str(cfg: &AppConfig) -> Option<String> {
        let hv = build_session_set_cookie("tok_test_placeholder", cfg).ok()?;
        hv.to_str().ok().map(ToOwned::to_owned)
    }

    #[test]
    fn session_cookie_respects_same_site_and_secure_rules() {
        let local_lax = cookie_header_str(&test_config("local", CookieSameSite::Lax));
        assert!(local_lax.as_deref().is_some_and(|v| {
            v.contains("HttpOnly") && v.contains("SameSite=Lax") && !v.contains("; Secure")
        }));

        let staging_lax = cookie_header_str(&test_config("staging", CookieSameSite::Lax));
        assert!(staging_lax.as_deref().is_some_and(|v| {
            v.contains("HttpOnly") && v.contains("SameSite=Lax") && v.contains("; Secure")
        }));

        let staging_none = cookie_header_str(&test_config("staging", CookieSameSite::None));
        assert!(staging_none.as_deref().is_some_and(|v| {
            v.contains("HttpOnly") && v.contains("SameSite=None") && v.contains("; Secure")
        }));

        let local_none = cookie_header_str(&test_config("local", CookieSameSite::None));
        assert!(local_none.as_deref().is_some_and(|v| {
            v.contains("HttpOnly") && v.contains("SameSite=None") && v.contains("; Secure")
        }));
    }

    fn build_upload_test_router(max_upload_bytes: usize) -> Router {
        build_test_router_with_config(max_upload_bytes, true).0
    }

    fn build_test_router_with_config(
        max_upload_bytes: usize,
        cloud_worker_enabled: bool,
    ) -> (Router, Arc<dyn LedgerStore>) {
        use crate::adapters::{
            billing::MockBillingProvider, queue::InMemoryQueue, storage::InMemoryStorage,
        };
        use crate::config::{QueueLane, QuotaPeriod, TierPolicy};
        use crate::domain::{
            billing::{InMemoryBillingStore, InMemorySessionStore},
            ephemeral::InMemoryEphemeralStore,
            ledger::QuotaLedger,
        };

        let mut tiers_map = HashMap::new();
        tiers_map.insert(
            "free".to_owned(),
            TierPolicy {
                quota_period: QuotaPeriod::Daily,
                quota_limit: 10,
                max_upload_bytes,
                max_input_megapixels: 12,
                max_upscale_output_megapixels: 16,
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
            },
        );
        let tiers = TiersConfig {
            schema_version: "1.0".to_owned(),
            tiers: tiers_map,
        };
        let mut config = test_config("local", CookieSameSite::Lax);
        config.tiers = tiers.clone();
        config.cloud_worker_enabled = cloud_worker_enabled;

        let ledger: Arc<dyn LedgerStore> = Arc::new(QuotaLedger::new(tiers));
        let state = AppState {
            config: Arc::new(config),
            ledger: Arc::clone(&ledger),
            billing_store: Arc::new(InMemoryBillingStore::default()),
            session_store: Arc::new(InMemorySessionStore::default()),
            billing_provider: Arc::new(MockBillingProvider::new(
                DEFAULT_BILLING_WEBHOOK_SECRET.to_owned(),
            )),
            db_health: None,
            storage: Arc::new(InMemoryStorage::default()),
            queue: Arc::new(InMemoryQueue::default()),
            ephemeral: Arc::new(InMemoryEphemeralStore::default()),
            sanitizer_semaphore: Arc::new(Semaphore::new(2)),
        };

        (build_router(state), ledger)
    }

    fn build_multipart_body(boundary: &str, file_bytes: &[u8]) -> Vec<u8> {
        let mut body = Vec::with_capacity(file_bytes.len() + 256);
        body.extend_from_slice(
            format!(
                "--{boundary}\r\nContent-Disposition: form-data; name=\"file\"; filename=\"test.bin\"\r\nContent-Type: application/octet-stream\r\n\r\n"
            )
            .as_bytes(),
        );
        body.extend_from_slice(file_bytes);
        body.extend_from_slice(format!("\r\n--{boundary}--\r\n").as_bytes());
        body
    }

    #[tokio::test]
    async fn upload_route_accepts_multipart_above_axum_2mb_default() {
        use axum::body::Body;
        use axum::http::{Request, StatusCode};
        use tower::ServiceExt;

        let router = build_upload_test_router(3 * 1024 * 1024);
        let boundary = "gdettestboundary2mb";
        let payload = vec![b'x'; 2 * 1024 * 1024 + 512 * 1024];
        let body = build_multipart_body(boundary, &payload);

        let req = Request::builder()
            .method(Method::POST)
            .uri("/api/v1/assets/upload")
            .header(
                header::CONTENT_TYPE,
                format!("multipart/form-data; boundary={boundary}"),
            )
            .body(Body::from(body));

        let Ok(request) = req else {
            assert!(false, "falha ao construir request multipart");
            return;
        };

        let response = router.oneshot(request).await;
        assert_eq!(
            response.ok().map(|r| r.status()),
            Some(StatusCode::UNSUPPORTED_MEDIA_TYPE)
        );
    }

    #[tokio::test]
    async fn upload_route_maps_body_limit_error_to_payload_too_large() {
        use axum::body::Body;
        use axum::http::{Request, StatusCode};
        use tower::ServiceExt;

        let router = build_upload_test_router(256 * 1024);
        let boundary = "gdettestboundary413";
        let payload = vec![b'x'; 1536 * 1024];
        let body = build_multipart_body(boundary, &payload);

        let req = Request::builder()
            .method(Method::POST)
            .uri("/api/v1/assets/upload")
            .header(
                header::CONTENT_TYPE,
                format!("multipart/form-data; boundary={boundary}"),
            )
            .body(Body::from(body));

        let Ok(request) = req else {
            assert!(false, "falha ao construir request multipart");
            return;
        };

        let response = router.oneshot(request).await;
        assert_eq!(
            response.ok().map(|r| r.status()),
            Some(StatusCode::PAYLOAD_TOO_LARGE)
        );
    }

    #[tokio::test]
    async fn create_job_returns_503_without_reserving_credit_when_cloud_worker_offline() {
        use axum::body::Body;
        use axum::http::{Request, StatusCode};
        use tower::ServiceExt;

        let (router, ledger) = build_test_router_with_config(15 * 1024 * 1024, false);
        let req = Request::builder()
            .method(Method::POST)
            .uri("/api/v1/jobs")
            .header(header::CONTENT_TYPE, "application/json")
            .header("idempotency-key", "idem-worker-offline")
            .header("x-gdet-subject", "u-offline")
            .body(Body::from(
                r#"{"operation":"remove_bg","sourceAssetId":"ast-1","executionMode":"server"}"#,
            ));

        let Ok(request) = req else {
            assert!(false, "falha ao construir request create_job");
            return;
        };

        let response = router.oneshot(request).await;
        assert_eq!(
            response.ok().map(|r| r.status()),
            Some(StatusCode::SERVICE_UNAVAILABLE)
        );

        let snap = ledger.snapshot("u-offline", TierName::Free).await;
        assert_eq!(snap.ok().map(|s| s.reserved), Some(0));
    }
}
