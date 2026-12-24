use std::collections::{HashMap, HashSet};

use async_trait::async_trait;
use chrono::{DateTime, Utc};
use tokio::sync::Mutex;
use uuid::Uuid;

use crate::config::TierName;
use crate::domain::models::{EffectiveSubscription, SubscriptionStatus, WebhookDomainEvent};
use crate::error::AppError;

#[derive(Debug, Clone)]
pub struct SessionRecord {
    pub id: String,
    pub subject: String,
    pub user_id: Option<String>,
    pub subject_type: String,
    pub expires_at: DateTime<Utc>,
}

#[derive(Debug, Clone)]
pub struct NewSession {
    pub subject: String,
    pub token_hash: String,
    pub subject_type: String,
    pub email: Option<String>,
    pub display_name: Option<String>,
    pub expires_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WebhookProcessOutcome {
    Processed,
    Ignored,
    Duplicate,
}

impl WebhookProcessOutcome {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Processed => "processed",
            Self::Ignored => "ignored",
            Self::Duplicate => "duplicate_ignored",
        }
    }
}

#[async_trait]
pub trait SessionStore: Send + Sync {
    async fn create_session(&self, input: NewSession) -> Result<SessionRecord, AppError>;
    async fn find_valid_session_by_token_hash(
        &self,
        token_hash: &str,
        now: DateTime<Utc>,
    ) -> Result<Option<SessionRecord>, AppError>;
    async fn revoke_session(&self, token_hash: &str) -> Result<(), AppError>;
}

#[async_trait]
pub trait BillingStore: Send + Sync {
    async fn ensure_user(
        &self,
        subject: &str,
        email: Option<&str>,
        display_name: Option<&str>,
    ) -> Result<String, AppError>;
    async fn resolve_effective_tier(&self, subject: &str) -> Result<TierName, AppError>;
    async fn get_active_subscription(
        &self,
        subject: &str,
    ) -> Result<Option<EffectiveSubscription>, AppError>;
    async fn process_webhook_event(
        &self,
        provider: &str,
        event: &WebhookDomainEvent,
        payload_sha256: &str,
    ) -> Result<WebhookProcessOutcome, AppError>;
}

#[derive(Default)]
struct InMemorySessionInner {
    sessions: HashMap<String, (SessionRecord, bool)>,
}

#[derive(Default)]
pub struct InMemorySessionStore {
    inner: Mutex<InMemorySessionInner>,
}

#[async_trait]
impl SessionStore for InMemorySessionStore {
    async fn create_session(&self, input: NewSession) -> Result<SessionRecord, AppError> {
        let user_id = if input.subject_type == "authenticated_account" {
            Some(Uuid::now_v7().to_string())
        } else {
            None
        };
        let record = SessionRecord {
            id: Uuid::now_v7().to_string(),
            subject: input.subject,
            user_id,
            subject_type: input.subject_type,
            expires_at: input.expires_at,
        };
        let mut guard = self.inner.lock().await;
        guard
            .sessions
            .insert(input.token_hash, (record.clone(), false));
        Ok(record)
    }

    async fn find_valid_session_by_token_hash(
        &self,
        token_hash: &str,
        now: DateTime<Utc>,
    ) -> Result<Option<SessionRecord>, AppError> {
        let guard = self.inner.lock().await;
        Ok(guard
            .sessions
            .get(token_hash)
            .filter(|(rec, revoked)| !*revoked && rec.expires_at > now)
            .map(|(rec, _)| rec.clone()))
    }

    async fn revoke_session(&self, token_hash: &str) -> Result<(), AppError> {
        let mut guard = self.inner.lock().await;
        if let Some((_, revoked)) = guard.sessions.get_mut(token_hash) {
            *revoked = true;
        }
        Ok(())
    }
}

#[derive(Default)]
struct InMemoryBillingInner {
    users_by_subject: HashMap<String, String>,
    subs_by_subject: HashMap<String, EffectiveSubscription>,
    seen_events: HashSet<(String, String)>,
}

#[derive(Default)]
pub struct InMemoryBillingStore {
    inner: Mutex<InMemoryBillingInner>,
}

#[async_trait]
impl BillingStore for InMemoryBillingStore {
    async fn ensure_user(
        &self,
        subject: &str,
        _email: Option<&str>,
        _display_name: Option<&str>,
    ) -> Result<String, AppError> {
        let mut guard = self.inner.lock().await;
        let id = guard
            .users_by_subject
            .entry(subject.to_owned())
            .or_insert_with(|| Uuid::now_v7().to_string())
            .clone();
        Ok(id)
    }

    async fn resolve_effective_tier(&self, subject: &str) -> Result<TierName, AppError> {
        let guard = self.inner.lock().await;
        let tier = guard
            .subs_by_subject
            .get(subject)
            .filter(|sub| sub.status.grants_entitlement())
            .map_or(TierName::Free, |sub| sub.tier);
        Ok(tier)
    }

    async fn get_active_subscription(
        &self,
        subject: &str,
    ) -> Result<Option<EffectiveSubscription>, AppError> {
        let guard = self.inner.lock().await;
        Ok(guard
            .subs_by_subject
            .get(subject)
            .filter(|sub| sub.status.grants_entitlement())
            .cloned())
    }

    async fn process_webhook_event(
        &self,
        provider: &str,
        event: &WebhookDomainEvent,
        _payload_sha256: &str,
    ) -> Result<WebhookProcessOutcome, AppError> {
        let mut guard = self.inner.lock().await;
        let key = (provider.to_owned(), event.provider_event_id.clone());
        if !guard.seen_events.insert(key) {
            return Ok(WebhookProcessOutcome::Duplicate);
        }
        if !event.actionable {
            return Ok(WebhookProcessOutcome::Ignored);
        }
        let (Some(sub_id), Some(status)) = (&event.provider_subscription_id, event.status) else {
            return Ok(WebhookProcessOutcome::Ignored);
        };
        let target_subject = event.subject.clone().or_else(|| {
            guard
                .subs_by_subject
                .iter()
                .find(|(_, s)| &s.provider_subscription_id == sub_id)
                .map(|(subj, _)| subj.clone())
        });
        let Some(subject) = target_subject else {
            return Ok(WebhookProcessOutcome::Ignored);
        };
        let tier = event.tier.unwrap_or_else(|| {
            if status.grants_entitlement() {
                TierName::Pro
            } else {
                TierName::Free
            }
        });
        guard
            .users_by_subject
            .entry(subject.clone())
            .or_insert_with(|| Uuid::now_v7().to_string());
        guard.subs_by_subject.insert(
            subject,
            EffectiveSubscription {
                provider: provider.to_owned(),
                provider_customer_id: event.provider_customer_id.clone(),
                provider_subscription_id: sub_id.clone(),
                tier,
                status,
                current_period_end: event.current_period_end,
                cancel_at_period_end: event.cancel_at_period_end,
            },
        );
        Ok(WebhookProcessOutcome::Processed)
    }
}

pub fn subscription_grants_tier(status: SubscriptionStatus, tier: TierName) -> TierName {
    if status.grants_entitlement() {
        tier
    } else {
        TierName::Free
    }
}
