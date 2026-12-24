use axum::{
    body::Bytes,
    extract::{Path, Query, State},
    http::{header, HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    Json,
};
use chrono::{Duration, Utc};
use serde::Deserialize;
use sha2::{Digest, Sha256};
use uuid::Uuid;

use crate::adapters::billing::CheckoutProviderInput;
use crate::config::TierName;
use crate::domain::billing::NewSession;
use crate::domain::models::{
    CreateCheckoutRequest, CreateCheckoutResponse, CreatePortalResponse, CreateSessionRequest,
    PlanSummaryResponse, PlansListResponse, SessionResponse, TierLimitsResponse,
    UsageHistoryResponse, WebhookAckResponse,
};
use crate::error::AppError;
use crate::http::{build_session_set_cookie, hash_session_token, resolve_identity, AppState};

#[derive(Debug, Deserialize)]
pub struct UsageHistoryQuery {
    pub limit: Option<i64>,
    pub offset: Option<i64>,
}

/// Emite sessão anônima assinada (`HttpOnly`) ou vincula identidade de conta (dev/local/email).
pub async fn create_session(
    State(state): State<AppState>,
    Json(req): Json<CreateSessionRequest>,
) -> Result<Response, AppError> {
    let email = req
        .email
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty() && s.len() <= 254 && s.contains('@'))
        .map(str::to_ascii_lowercase);
    let display_name = req
        .display_name
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty() && s.len() <= 120)
        .map(ToOwned::to_owned);

    let (subject, subject_type) = if let Some(ref addr) = email {
        let mut h = Sha256::new();
        h.update(addr.as_bytes());
        let digest = hex::encode(h.finalize());
        (
            format!("acct_{}", &digest[..24]),
            "authenticated_account".to_owned(),
        )
    } else {
        (
            format!("anon_{}", Uuid::now_v7()),
            "anonymous_session".to_owned(),
        )
    };

    let raw_token = format!("gdt_{}", Uuid::now_v7().simple());
    let token_hash = hash_session_token(&raw_token);
    let expires_at = Utc::now() + Duration::seconds(state.config.session_ttl_seconds as i64);

    let session = state
        .session_store
        .create_session(NewSession {
            subject: subject.clone(),
            token_hash,
            subject_type: subject_type.clone(),
            email,
            display_name,
            expires_at,
        })
        .await?;

    let tier = state
        .billing_store
        .resolve_effective_tier(&session.subject)
        .await?;
    let cookie_val = build_session_set_cookie(&raw_token, &state.config)?;

    let body = Json(SessionResponse {
        subject: session.subject,
        subject_type: session.subject_type,
        tier,
        expires_at: session.expires_at,
    });
    let mut resp = (StatusCode::CREATED, body).into_response();
    resp.headers_mut().append(header::SET_COOKIE, cookie_val);
    Ok(resp)
}

/// Catálogo público de planos lido da configuração externa (zero hardcode).
pub async fn list_plans(State(state): State<AppState>) -> Json<PlansListResponse> {
    let plans = state
        .config
        .tiers
        .ordered_tiers()
        .into_iter()
        .map(|(tier, policy)| PlanSummaryResponse {
            tier,
            quota_period: policy.quota_period,
            quota_limit: policy.quota_limit,
            max_concurrent_jobs: policy.max_concurrent_jobs,
            queue_lane: policy.queue_lane,
            monthly_price_cents: policy.monthly_price_cents,
            currency: policy.currency.clone(),
            limits: TierLimitsResponse {
                max_upload_bytes: policy.max_upload_bytes,
                max_input_megapixels: policy.max_input_megapixels,
                max_upscale_output_megapixels: policy.max_upscale_output_megapixels,
                max_inpaint_mask_coverage_percent: policy.max_inpaint_mask_coverage_percent,
                allowed_upscale_factors: policy.allowed_upscale_factors.clone(),
                allowed_execution_modes: policy.allowed_execution_modes.clone(),
            },
            batch_jobs_enabled: policy.batch_jobs_enabled,
        })
        .collect();

    Json(PlansListResponse {
        provider: state.billing_provider.name().to_owned(),
        plans,
    })
}

pub async fn create_checkout(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(req): Json<CreateCheckoutRequest>,
) -> Result<Json<CreateCheckoutResponse>, AppError> {
    let identity = resolve_identity(&headers, &state).await?;

    let idempotency_key = headers
        .get("idempotency-key")
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|s| !s.is_empty() && s.len() <= 128)
        .ok_or_else(|| {
            AppError::bad_request(
                "MISSING_IDEMPOTENCY_KEY",
                "errors.billing.missingIdempotencyKey",
                "header Idempotency-Key obrigatório para checkout",
            )
        })?
        .to_owned();

    if req.tier == TierName::Free {
        return Err(AppError::unprocessable(
            "INVALID_CHECKOUT_TIER",
            "errors.billing.invalidTier",
            "checkout permitido apenas para planos pagos",
        ));
    }

    let policy = state.config.tiers.policy(req.tier)?;
    let provider_name = state.billing_provider.name();
    let price_id = policy
        .provider_price_ids
        .get(provider_name)
        .cloned()
        .ok_or_else(|| {
            AppError::unavailable_with_code(
                "BILLING_PRICE_NOT_CONFIGURED",
                "errors.billing.priceNotConfigured",
                format!("preço não configurado para provider '{provider_name}'"),
            )
        })?;

    let _user_id = state
        .billing_store
        .ensure_user(&identity.subject, req.email.as_deref(), None)
        .await?;

    let session = state
        .billing_provider
        .create_checkout_session(CheckoutProviderInput {
            subject: identity.subject,
            email: req.email,
            tier: req.tier,
            price_id,
            idempotency_key,
            success_url: state.config.billing_success_url.clone(),
            cancel_url: state.config.billing_cancel_url.clone(),
        })
        .await?;

    Ok(Json(session))
}

pub async fn create_portal(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<CreatePortalResponse>, AppError> {
    let identity = resolve_identity(&headers, &state).await?;
    let sub = state
        .billing_store
        .get_active_subscription(&identity.subject)
        .await?;
    let customer_id = sub.as_ref().and_then(|s| s.provider_customer_id.as_deref());

    let idempotency_key = headers
        .get("idempotency-key")
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|s| !s.is_empty() && s.len() <= 128)
        .map(ToOwned::to_owned)
        .unwrap_or_else(|| format!("portal_{}", Uuid::now_v7()));

    let portal = state
        .billing_provider
        .create_portal_session(
            &identity.subject,
            customer_id,
            &state.config.billing_success_url,
            &idempotency_key,
        )
        .await?;

    Ok(Json(portal))
}

pub async fn handle_webhook(
    State(state): State<AppState>,
    Path(provider): Path<String>,
    headers: HeaderMap,
    body: Bytes,
) -> Result<(StatusCode, Json<WebhookAckResponse>), AppError> {
    let expected_provider = state.billing_provider.name();
    if !provider.eq_ignore_ascii_case(expected_provider) {
        return Err(AppError::not_found(
            "BILLING_PROVIDER_NOT_FOUND",
            "errors.billing.providerNotFound",
            "provedor de webhook não ativo",
        ));
    }

    let now = Utc::now();
    // Verifica assinatura HMAC antes de qualquer acesso ao banco de dados.
    let event = state.billing_provider.verify_and_parse_webhook(
        &headers,
        &body,
        now,
        &state.config.tiers,
    )?;

    let mut hasher = Sha256::new();
    hasher.update(&body);
    let payload_sha256 = hex::encode(hasher.finalize());

    let outcome = state
        .billing_store
        .process_webhook_event(expected_provider, &event, &payload_sha256)
        .await?;

    tracing::info!(
        provider = expected_provider,
        event_id = %event.provider_event_id,
        event_type = %event.event_type,
        outcome = outcome.as_str(),
        "webhook de billing processado"
    );

    Ok((
        StatusCode::OK,
        Json(WebhookAckResponse {
            received: true,
            status: outcome.as_str(),
            event_id: event.provider_event_id,
        }),
    ))
}

pub async fn usage_history(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(query): Query<UsageHistoryQuery>,
) -> Result<Json<UsageHistoryResponse>, AppError> {
    let identity = resolve_identity(&headers, &state).await?;
    let limit = query.limit.unwrap_or(20).clamp(1, 100);
    let offset = query.offset.unwrap_or(0).max(0);
    let items = state
        .ledger
        .usage_history(&identity.subject, limit, offset)
        .await?;

    Ok(Json(UsageHistoryResponse {
        items,
        limit,
        offset,
    }))
}
