use async_trait::async_trait;
use axum::http::HeaderMap;
use chrono::{DateTime, TimeZone, Utc};
use hmac::{Hmac, Mac};
use serde::Deserialize;
use serde_json::Value;
use sha2::Sha256;
use subtle::ConstantTimeEq;
use uuid::Uuid;

use crate::config::{TierName, TiersConfig};
use crate::domain::models::{
    CreateCheckoutResponse, CreatePortalResponse, SubscriptionStatus, WebhookDomainEvent,
};
use crate::error::AppError;

type HmacSha256 = Hmac<Sha256>;

pub const MAX_WEBHOOK_SKEW_SECONDS: i64 = 300;
pub const MOCK_SIGNATURE_HEADER: &str = "x-gdet-webhook-signature";
pub const STRIPE_SIGNATURE_HEADER: &str = "stripe-signature";

#[derive(Debug, Clone)]
pub struct CheckoutProviderInput {
    pub subject: String,
    pub email: Option<String>,
    pub tier: TierName,
    pub price_id: String,
    pub idempotency_key: String,
    pub success_url: String,
    pub cancel_url: String,
}

#[async_trait]
pub trait BillingProvider: Send + Sync {
    fn name(&self) -> &'static str;

    async fn create_checkout_session(
        &self,
        input: CheckoutProviderInput,
    ) -> Result<CreateCheckoutResponse, AppError>;

    async fn create_portal_session(
        &self,
        subject: &str,
        customer_id: Option<&str>,
        return_url: &str,
        idempotency_key: &str,
    ) -> Result<CreatePortalResponse, AppError>;

    fn verify_and_parse_webhook(
        &self,
        headers: &HeaderMap,
        raw_body: &[u8],
        now: DateTime<Utc>,
        tiers: &TiersConfig,
    ) -> Result<WebhookDomainEvent, AppError>;
}

/// Gera header no formato `t=<unix>,v1=<hex_hmac_sha256>` compatível com Mock e Stripe.
pub fn sign_webhook_payload(secret: &str, timestamp_unix: i64, raw_body: &[u8]) -> Result<String, AppError> {
    let mut mac = HmacSha256::new_from_slice(secret.as_bytes())
        .map_err(|_| AppError::internal("segredo HMAC de webhook inválido"))?;
    mac.update(timestamp_unix.to_string().as_bytes());
    mac.update(b".");
    mac.update(raw_body);
    let sig_hex = hex::encode(mac.finalize().into_bytes());
    Ok(format!("t={timestamp_unix},v1={sig_hex}"))
}

/// Verifica assinatura HMAC-SHA256 com janela anti-replay (`MAX_WEBHOOK_SKEW_SECONDS`)
/// e comparação *constant-time* (`subtle::ConstantTimeEq`).
pub fn verify_hmac_timestamp_signature(
    secret: &str,
    header_value: &str,
    raw_body: &[u8],
    now: DateTime<Utc>,
    max_skew_seconds: i64,
) -> Result<(), AppError> {
    let mut timestamp_opt: Option<i64> = None;
    let mut signatures: Vec<&str> = Vec::new();

    for part in header_value.split(',') {
        let trimmed = part.trim();
        if let Some(val) = trimmed.strip_prefix("t=") {
            timestamp_opt = val.parse::<i64>().ok();
        } else if let Some(val) = trimmed.strip_prefix("v1=") {
            signatures.push(val);
        }
    }

    let ts = timestamp_opt.ok_or_else(|| {
        AppError::unauthorized(
            "INVALID_WEBHOOK_SIGNATURE",
            "errors.billing.invalidSignature",
            "timestamp ausente ou inválido na assinatura",
        )
    })?;

    if signatures.is_empty() {
        return Err(AppError::unauthorized(
            "INVALID_WEBHOOK_SIGNATURE",
            "errors.billing.invalidSignature",
            "assinatura v1 ausente",
        ));
    }

    let delta = now.timestamp().saturating_sub(ts).abs();
    if delta > max_skew_seconds {
        return Err(AppError::unauthorized(
            "WEBHOOK_SIGNATURE_EXPIRED",
            "errors.billing.signatureExpired",
            "timestamp da assinatura fora da janela anti-replay",
        ));
    }

    let mut mac = HmacSha256::new_from_slice(secret.as_bytes())
        .map_err(|_| AppError::internal("segredo HMAC de webhook inválido"))?;
    mac.update(ts.to_string().as_bytes());
    mac.update(b".");
    mac.update(raw_body);
    let expected = mac.finalize().into_bytes();

    let matched = signatures.into_iter().any(|hex_sig| {
        hex::decode(hex_sig)
            .ok()
            .is_some_and(|decoded| decoded.len() == expected.len() && bool::from(decoded.ct_eq(&expected)))
    });

    if !matched {
        return Err(AppError::unauthorized(
            "INVALID_WEBHOOK_SIGNATURE",
            "errors.billing.invalidSignature",
            "assinatura HMAC de webhook inválida",
        ));
    }
    Ok(())
}

/// Provedor offline (`BILLING_PROVIDER=mock`) — ideal para desenvolvimento local e CI com egress zero.
pub struct MockBillingProvider {
    webhook_secret: String,
}

impl MockBillingProvider {
    pub fn new(webhook_secret: String) -> Self {
        Self { webhook_secret }
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct MockWebhookPayload {
    event_id: String,
    event_type: String,
    subject: Option<String>,
    email: Option<String>,
    customer_id: Option<String>,
    subscription_id: Option<String>,
    tier: Option<String>,
    price_id: Option<String>,
    current_period_end: Option<DateTime<Utc>>,
    #[serde(default)]
    cancel_at_period_end: bool,
}

#[async_trait]
impl BillingProvider for MockBillingProvider {
    fn name(&self) -> &'static str {
        "mock"
    }

    async fn create_checkout_session(
        &self,
        input: CheckoutProviderInput,
    ) -> Result<CreateCheckoutResponse, AppError> {
        let session_id = format!("mock_cs_{}", Uuid::now_v7());
        let sep = if input.success_url.contains('?') {
            "&"
        } else {
            "?"
        };
        let checkout_url = format!(
            "{}{sep}session_id={session_id}&tier={}&provider=mock",
            input.success_url,
            input.tier.as_str()
        );
        Ok(CreateCheckoutResponse {
            provider: "mock".to_owned(),
            session_id,
            checkout_url,
            tier: input.tier,
        })
    }

    async fn create_portal_session(
        &self,
        _subject: &str,
        customer_id: Option<&str>,
        return_url: &str,
        _idempotency_key: &str,
    ) -> Result<CreatePortalResponse, AppError> {
        let cid = customer_id.unwrap_or("mock_cus_local");
        let sep = if return_url.contains('?') { "&" } else { "?" };
        Ok(CreatePortalResponse {
            provider: "mock".to_owned(),
            portal_url: format!("{return_url}{sep}portal=mock&customer={cid}"),
        })
    }

    fn verify_and_parse_webhook(
        &self,
        headers: &HeaderMap,
        raw_body: &[u8],
        now: DateTime<Utc>,
        tiers: &TiersConfig,
    ) -> Result<WebhookDomainEvent, AppError> {
        let sig_header = headers
            .get(MOCK_SIGNATURE_HEADER)
            .and_then(|v| v.to_str().ok())
            .ok_or_else(|| {
                AppError::unauthorized(
                    "INVALID_WEBHOOK_SIGNATURE",
                    "errors.billing.invalidSignature",
                    "header de assinatura ausente",
                )
            })?;

        verify_hmac_timestamp_signature(
            &self.webhook_secret,
            sig_header,
            raw_body,
            now,
            MAX_WEBHOOK_SKEW_SECONDS,
        )?;

        let payload: MockWebhookPayload = serde_json::from_slice(raw_body).map_err(|err| {
            AppError::bad_request(
                "INVALID_WEBHOOK_PAYLOAD",
                "errors.billing.invalidPayload",
                format!("JSON de webhook inválido: {err}"),
            )
        })?;

        let tier = payload
            .tier
            .as_deref()
            .and_then(TierName::from_str_opt)
            .or_else(|| {
                payload
                    .price_id
                    .as_deref()
                    .and_then(|pid| tiers.tier_for_provider_price("mock", pid))
            });

        let (actionable, status) = match payload.event_type.as_str() {
            "subscription.activated" | "subscription.renewed" => {
                (true, Some(SubscriptionStatus::Active))
            }
            "subscription.trialing" => (true, Some(SubscriptionStatus::Trialing)),
            "subscription.updated" => (true, Some(SubscriptionStatus::Active)),
            "subscription.canceled" | "subscription.cancelled" => {
                (true, Some(SubscriptionStatus::Canceled))
            }
            "invoice.payment_failed" => (true, Some(SubscriptionStatus::PastDue)),
            _ => (false, None),
        };

        Ok(WebhookDomainEvent {
            provider_event_id: payload.event_id,
            event_type: payload.event_type,
            subject: payload.subject,
            email: payload.email,
            provider_customer_id: payload.customer_id,
            provider_subscription_id: payload.subscription_id,
            tier,
            status,
            current_period_start: Some(now),
            current_period_end: payload.current_period_end,
            cancel_at_period_end: payload.cancel_at_period_end,
            actionable,
        })
    }
}

/// Provedor Stripe (`BILLING_PROVIDER=stripe`) com verificação nativa de `Stripe-Signature`.
pub struct StripeBillingProvider {
    webhook_secret: String,
    api_key: Option<String>,
    http: reqwest::Client,
}

impl StripeBillingProvider {
    pub fn new(webhook_secret: String, api_key: Option<String>) -> Result<Self, AppError> {
        let http = reqwest::Client::builder()
            .timeout(std::time::Duration::from_secs(15))
            .build()
            .map_err(|err| AppError::internal(format!("falha criar cliente HTTP Stripe: {err}")))?;
        Ok(Self {
            webhook_secret,
            api_key,
            http,
        })
    }
}

/// Valida e converte resposta de criação de Checkout Session do Stripe.
fn parse_stripe_checkout_response(
    body: &Value,
    tier: TierName,
) -> Result<CreateCheckoutResponse, AppError> {
    let session_id = body
        .get("id")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| AppError::unavailable("resposta Stripe sem sessionId ou checkoutUrl válido"))?
        .to_owned();
    let checkout_url = body
        .get("url")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| AppError::unavailable("resposta Stripe sem sessionId ou checkoutUrl válido"))?
        .to_owned();

    Ok(CreateCheckoutResponse {
        provider: "stripe".to_owned(),
        session_id,
        checkout_url,
        tier,
    })
}

/// Valida e converte resposta de criação de Billing Portal Session do Stripe.
fn parse_stripe_portal_response(body: &Value) -> Result<CreatePortalResponse, AppError> {
    let portal_url = body
        .get("url")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| AppError::unavailable("resposta Stripe sem portalUrl válido"))?
        .to_owned();

    Ok(CreatePortalResponse {
        provider: "stripe".to_owned(),
        portal_url,
    })
}

/// Extrai `subscription` de `invoice.payment_failed`, cobrindo o formato legado
/// (`data.object.subscription`) e o formato Stripe API 2025-03-31.basil+
/// (`data.object.parent.subscription_details.subscription`).
fn extract_invoice_subscription_id(obj: &Value) -> Option<String> {
    obj.get("subscription")
        .and_then(Value::as_str)
        .or_else(|| {
            obj.get("parent")
                .and_then(|p| p.get("subscription_details"))
                .and_then(|sd| sd.get("subscription"))
                .and_then(Value::as_str)
        })
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned)
}

#[async_trait]
impl BillingProvider for StripeBillingProvider {
    fn name(&self) -> &'static str {
        "stripe"
    }

    async fn create_checkout_session(
        &self,
        input: CheckoutProviderInput,
    ) -> Result<CreateCheckoutResponse, AppError> {
        let api_key = self.api_key.as_deref().ok_or_else(|| {
            AppError::unavailable_with_code(
                "BILLING_NOT_CONFIGURED",
                "errors.billing.notConfigured",
                "STRIPE_API_KEY não configurada",
            )
        })?;

        let mut form = vec![
            ("mode", "subscription".to_owned()),
            ("success_url", input.success_url),
            ("cancel_url", input.cancel_url),
            ("client_reference_id", input.subject.clone()),
            ("line_items[0][price]", input.price_id),
            ("line_items[0][quantity]", "1".to_owned()),
            ("metadata[subject]", input.subject.clone()),
            ("metadata[tier]", input.tier.as_str().to_owned()),
            ("subscription_data[metadata][subject]", input.subject),
            (
                "subscription_data[metadata][tier]",
                input.tier.as_str().to_owned(),
            ),
        ];
        if let Some(email) = input.email {
            form.push(("customer_email", email));
        }

        let resp = self
            .http
            .post("https://api.stripe.com/v1/checkout/sessions")
            .bearer_auth(api_key)
            .header("Idempotency-Key", input.idempotency_key)
            .form(&form)
            .send()
            .await
            .map_err(|err| AppError::unavailable(format!("erro ao contatar Stripe: {err}")))?;

        if !resp.status().is_success() {
            let status = resp.status();
            return Err(AppError::unavailable(format!(
                "Stripe checkout retornou HTTP {status}"
            )));
        }

        let body: Value = resp
            .json()
            .await
            .map_err(|err| AppError::internal(format!("resposta Stripe inválida: {err}")))?;
        parse_stripe_checkout_response(&body, input.tier)
    }

    async fn create_portal_session(
        &self,
        _subject: &str,
        customer_id: Option<&str>,
        return_url: &str,
        idempotency_key: &str,
    ) -> Result<CreatePortalResponse, AppError> {
        let api_key = self.api_key.as_deref().ok_or_else(|| {
            AppError::unavailable_with_code(
                "BILLING_NOT_CONFIGURED",
                "errors.billing.notConfigured",
                "STRIPE_API_KEY não configurada",
            )
        })?;
        let customer = customer_id.ok_or_else(|| {
            AppError::bad_request(
                "BILLING_CUSTOMER_NOT_FOUND",
                "errors.billing.customerNotFound",
                "usuário ainda não possui assinatura ativa no Stripe",
            )
        })?;

        let resp = self
            .http
            .post("https://api.stripe.com/v1/billing_portal/sessions")
            .bearer_auth(api_key)
            .header("Idempotency-Key", idempotency_key)
            .form(&[("customer", customer), ("return_url", return_url)])
            .send()
            .await
            .map_err(|err| AppError::unavailable(format!("erro ao contatar Stripe: {err}")))?;

        if !resp.status().is_success() {
            let status = resp.status();
            return Err(AppError::unavailable(format!(
                "Stripe portal retornou HTTP {status}"
            )));
        }

        let body: Value = resp
            .json()
            .await
            .map_err(|err| AppError::internal(format!("resposta Stripe inválida: {err}")))?;
        parse_stripe_portal_response(&body)
    }

    fn verify_and_parse_webhook(
        &self,
        headers: &HeaderMap,
        raw_body: &[u8],
        now: DateTime<Utc>,
        tiers: &TiersConfig,
    ) -> Result<WebhookDomainEvent, AppError> {
        let sig_header = headers
            .get(STRIPE_SIGNATURE_HEADER)
            .and_then(|v| v.to_str().ok())
            .ok_or_else(|| {
                AppError::unauthorized(
                    "INVALID_WEBHOOK_SIGNATURE",
                    "errors.billing.invalidSignature",
                    "header Stripe-Signature ausente",
                )
            })?;

        verify_hmac_timestamp_signature(
            &self.webhook_secret,
            sig_header,
            raw_body,
            now,
            MAX_WEBHOOK_SKEW_SECONDS,
        )?;

        let root: Value = serde_json::from_slice(raw_body).map_err(|err| {
            AppError::bad_request(
                "INVALID_WEBHOOK_PAYLOAD",
                "errors.billing.invalidPayload",
                format!("JSON Stripe inválido: {err}"),
            )
        })?;

        let event_id = root
            .get("id")
            .and_then(Value::as_str)
            .ok_or_else(|| {
                AppError::bad_request(
                    "INVALID_WEBHOOK_PAYLOAD",
                    "errors.billing.invalidPayload",
                    "campo id ausente no evento Stripe",
                )
            })?
            .to_owned();
        let event_type = root
            .get("type")
            .and_then(Value::as_str)
            .unwrap_or("unknown")
            .to_owned();
        let obj = root
            .get("data")
            .and_then(|d| d.get("object"))
            .unwrap_or(&Value::Null);

        let metadata = obj.get("metadata");
        let subject = obj
            .get("client_reference_id")
            .and_then(Value::as_str)
            .or_else(|| metadata.and_then(|m| m.get("subject")).and_then(Value::as_str))
            .map(ToOwned::to_owned);
        let email = obj
            .get("customer_email")
            .and_then(Value::as_str)
            .or_else(|| {
                obj.get("customer_details")
                    .and_then(|c| c.get("email"))
                    .and_then(Value::as_str)
            })
            .map(ToOwned::to_owned);
        let provider_customer_id = obj
            .get("customer")
            .and_then(Value::as_str)
            .map(ToOwned::to_owned);

        let price_id = obj
            .get("items")
            .and_then(|i| i.get("data"))
            .and_then(Value::as_array)
            .and_then(|arr| arr.first())
            .and_then(|item| item.get("price"))
            .and_then(|p| p.get("id"))
            .and_then(Value::as_str);

        let tier = price_id
            .and_then(|pid| tiers.tier_for_provider_price("stripe", pid))
            .or_else(|| {
                metadata
                    .and_then(|m| m.get("tier"))
                    .and_then(Value::as_str)
                    .and_then(TierName::from_str_opt)
            });

        let period_start = obj
            .get("current_period_start")
            .and_then(Value::as_i64)
            .and_then(|s| Utc.timestamp_opt(s, 0).single());
        let period_end = obj
            .get("current_period_end")
            .and_then(Value::as_i64)
            .and_then(|s| Utc.timestamp_opt(s, 0).single());
        let cancel_at_period_end = obj
            .get("cancel_at_period_end")
            .and_then(Value::as_bool)
            .unwrap_or(false);

        let (actionable, sub_id, status) = match event_type.as_str() {
            "checkout.session.completed" => (
                true,
                obj.get("subscription")
                    .and_then(Value::as_str)
                    .map(ToOwned::to_owned),
                Some(SubscriptionStatus::Active),
            ),
            "customer.subscription.created" | "customer.subscription.updated" => (
                true,
                obj.get("id").and_then(Value::as_str).map(ToOwned::to_owned),
                obj.get("status")
                    .and_then(Value::as_str)
                    .and_then(SubscriptionStatus::from_str_opt),
            ),
            "customer.subscription.deleted" => (
                true,
                obj.get("id").and_then(Value::as_str).map(ToOwned::to_owned),
                Some(SubscriptionStatus::Canceled),
            ),
            "invoice.payment_failed" => (
                true,
                extract_invoice_subscription_id(obj),
                Some(SubscriptionStatus::PastDue),
            ),
            _ => (false, None, None),
        };

        Ok(WebhookDomainEvent {
            provider_event_id: event_id,
            event_type,
            subject,
            email,
            provider_customer_id,
            provider_subscription_id: sub_id,
            tier,
            status,
            current_period_start: period_start,
            current_period_end: period_end,
            cancel_at_period_end,
            actionable,
        })
    }
}

#[cfg(test)]
mod tests {
    use std::collections::HashMap;

    use axum::http::HeaderValue;

    use super::*;
    use crate::config::{QueueLane, QuotaPeriod, TierPolicy};

    fn test_tiers() -> TiersConfig {
        let mut pro_prices = HashMap::new();
        pro_prices.insert("stripe".to_owned(), "price_pro_123".to_owned());
        pro_prices.insert("mock".to_owned(), "mock_pro".to_owned());

        let mut tiers = HashMap::new();
        tiers.insert(
            "free".to_owned(),
            TierPolicy {
                quota_period: QuotaPeriod::Daily,
                quota_limit: 15,
                max_upload_bytes: 15_728_640,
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
        tiers.insert(
            "pro".to_owned(),
            TierPolicy {
                quota_period: QuotaPeriod::Monthly,
                quota_limit: 600,
                max_upload_bytes: 52_428_800,
                max_input_megapixels: 36,
                max_upscale_output_megapixels: 64,
                max_inpaint_mask_coverage_percent: 75,
                allowed_upscale_factors: vec![2, 4],
                max_concurrent_jobs: 3,
                queue_lane: QueueLane::Priority,
                allowed_execution_modes: vec!["server".to_owned()],
                local_web_gpu_enabled: false,
                batch_jobs_enabled: false,
                ownership_attestation_required_for_inpaint: true,
                monthly_price_cents: 1200,
                currency: "USD".to_owned(),
                provider_price_ids: pro_prices,
            },
        );
        TiersConfig {
            schema_version: "1.0".to_owned(),
            tiers,
        }
    }

    #[test]
    fn hmac_signature_valid_invalid_and_expired() {
        let now = Utc::now();
        let body = br#"{"hello":"world"}"#;
        let secret = "test_secret";

        let valid_sig = sign_webhook_payload(secret, now.timestamp(), body).unwrap_or_default();
        assert!(verify_hmac_timestamp_signature(secret, &valid_sig, body, now, 300).is_ok());

        let wrong_sig = sign_webhook_payload("other_secret", now.timestamp(), body).unwrap_or_default();
        assert!(matches!(
            verify_hmac_timestamp_signature(secret, &wrong_sig, body, now, 300),
            Err(AppError::Unauthorized {
                code: "INVALID_WEBHOOK_SIGNATURE",
                ..
            })
        ));

        let old_sig = sign_webhook_payload(secret, now.timestamp() - 600, body).unwrap_or_default();
        assert!(matches!(
            verify_hmac_timestamp_signature(secret, &old_sig, body, now, 300),
            Err(AppError::Unauthorized {
                code: "WEBHOOK_SIGNATURE_EXPIRED",
                ..
            })
        ));
    }

    #[test]
    fn stripe_provider_parses_subscription_and_resolves_price_id() {
        let now = Utc::now();
        let secret = "whsec_test";
        let provider = match StripeBillingProvider::new(secret.to_owned(), None) {
            Ok(p) => p,
            Err(_) => return,
        };
        let body = br#"{
            "id": "evt_123",
            "type": "customer.subscription.created",
            "data": {
                "object": {
                    "id": "sub_abc",
                    "customer": "cus_xyz",
                    "status": "active",
                    "cancel_at_period_end": false,
                    "metadata": { "subject": "user-stripe-1" },
                    "items": { "data": [ { "price": { "id": "price_pro_123" } } ] }
                }
            }
        }"#;
        let sig = sign_webhook_payload(secret, now.timestamp(), body).unwrap_or_default();
        let mut headers = HeaderMap::new();
        if let Ok(hv) = HeaderValue::from_str(&sig) {
            headers.insert(STRIPE_SIGNATURE_HEADER, hv);
        }

        let parsed = provider.verify_and_parse_webhook(&headers, body, now, &test_tiers());
        assert!(parsed.is_ok());
        if let Ok(ev) = parsed {
            assert!(ev.actionable);
            assert_eq!(ev.provider_event_id, "evt_123");
            assert_eq!(ev.subject.as_deref(), Some("user-stripe-1"));
            assert_eq!(ev.provider_subscription_id.as_deref(), Some("sub_abc"));
            assert_eq!(ev.tier, Some(TierName::Pro));
            assert_eq!(ev.status, Some(SubscriptionStatus::Active));
        }
    }

    #[test]
    fn stripe_checkout_and_portal_parsers_reject_empty_urls() {
        let missing_url = serde_json::json!({ "id": "cs_test_123", "url": "   " });
        assert!(parse_stripe_checkout_response(&missing_url, TierName::Pro).is_err());

        let missing_id = serde_json::json!({ "id": "", "url": "https://checkout.stripe.com/c/pay/123" });
        assert!(parse_stripe_checkout_response(&missing_id, TierName::Pro).is_err());

        let valid_checkout = serde_json::json!({
            "id": "cs_test_123",
            "url": "https://checkout.stripe.com/c/pay/123"
        });
        let checkout = parse_stripe_checkout_response(&valid_checkout, TierName::Pro)
            .expect("checkout válido");
        assert_eq!(checkout.session_id, "cs_test_123");
        assert_eq!(checkout.checkout_url, "https://checkout.stripe.com/c/pay/123");

        let empty_portal = serde_json::json!({ "url": "" });
        assert!(parse_stripe_portal_response(&empty_portal).is_err());
        assert!(parse_stripe_portal_response(&serde_json::json!({})).is_err());

        let valid_portal = serde_json::json!({ "url": "https://billing.stripe.com/p/session/123" });
        let portal = parse_stripe_portal_response(&valid_portal).expect("portal válido");
        assert_eq!(portal.portal_url, "https://billing.stripe.com/p/session/123");
    }

    #[test]
    fn stripe_invoice_payment_failed_supports_legacy_and_parent_subscription_details() {
        let now = Utc::now();
        let secret = "custom_webhook_secret_value";
        let provider = StripeBillingProvider::new(secret.to_owned(), None)
            .expect("provider criado");
        let tiers = test_tiers();

        for (event_id, payload) in [
            (
                "evt_legacy_inv",
                serde_json::json!({
                    "id": "evt_legacy_inv",
                    "type": "invoice.payment_failed",
                    "data": { "object": { "subscription": "sub_legacy_1" } }
                }),
            ),
            (
                "evt_basil_inv",
                serde_json::json!({
                    "id": "evt_basil_inv",
                    "type": "invoice.payment_failed",
                    "data": {
                        "object": {
                            "parent": {
                                "subscription_details": {
                                    "subscription": "sub_basil_2"
                                }
                            }
                        }
                    }
                }),
            ),
        ] {
            let body = serde_json::to_vec(&payload).expect("json válido");
            let sig = sign_webhook_payload(secret, now.timestamp(), &body).expect("assinatura");
            let mut headers = HeaderMap::new();
            headers.insert(
                STRIPE_SIGNATURE_HEADER,
                HeaderValue::from_str(&sig).expect("header válido"),
            );
            let ev = provider
                .verify_and_parse_webhook(&headers, &body, now, &tiers)
                .expect("webhook válido");
            assert!(ev.actionable);
            assert_eq!(ev.provider_event_id, event_id);
            assert_eq!(ev.status, Some(SubscriptionStatus::PastDue));
            let expected_sub = if event_id == "evt_legacy_inv" {
                "sub_legacy_1"
            } else {
                "sub_basil_2"
            };
            assert_eq!(ev.provider_subscription_id.as_deref(), Some(expected_sub));
        }
    }
}
