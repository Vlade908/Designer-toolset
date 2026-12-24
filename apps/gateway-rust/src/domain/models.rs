use std::collections::HashMap;

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::config::{QueueLane, QuotaPeriod, TierName};
use crate::error::AppError;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Operation {
    RemoveBg,
    Upscale,
    Inpaint,
}

impl Operation {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::RemoveBg => "remove_bg",
            Self::Upscale => "upscale",
            Self::Inpaint => "inpaint",
        }
    }

    pub fn from_str_opt(raw: &str) -> Option<Self> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "remove_bg" => Some(Self::RemoveBg),
            "upscale" => Some(Self::Upscale),
            "inpaint" => Some(Self::Inpaint),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ExecutionMode {
    Server,
    LocalWebgpu,
    Auto,
}

impl Default for ExecutionMode {
    fn default() -> Self {
        Self::Auto
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum JobStatus {
    Queued,
    Started,
    Progress,
    Completed,
    Failed,
    Cancelled,
}

impl JobStatus {
    pub fn is_terminal(self) -> bool {
        matches!(self, Self::Completed | Self::Failed | Self::Cancelled)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum LedgerState {
    Reserved,
    Committed,
    Refunded,
}

impl LedgerState {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Reserved => "reserved",
            Self::Committed => "committed",
            Self::Refunded => "refunded",
        }
    }

    pub fn from_str_opt(raw: &str) -> Option<Self> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "reserved" => Some(Self::Reserved),
            "committed" => Some(Self::Committed),
            "refunded" => Some(Self::Refunded),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SubscriptionStatus {
    Incomplete,
    Trialing,
    Active,
    PastDue,
    Canceled,
    Unpaid,
}

impl SubscriptionStatus {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Incomplete => "incomplete",
            Self::Trialing => "trialing",
            Self::Active => "active",
            Self::PastDue => "past_due",
            Self::Canceled => "canceled",
            Self::Unpaid => "unpaid",
        }
    }

    pub fn from_str_opt(raw: &str) -> Option<Self> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "incomplete" => Some(Self::Incomplete),
            "trialing" => Some(Self::Trialing),
            "active" => Some(Self::Active),
            "past_due" => Some(Self::PastDue),
            "canceled" | "cancelled" => Some(Self::Canceled),
            "unpaid" => Some(Self::Unpaid),
            _ => None,
        }
    }

    pub fn grants_entitlement(self) -> bool {
        matches!(self, Self::Active | Self::Trialing)
    }
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
pub struct NormalizedRoi {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

impl NormalizedRoi {
    pub fn validate(&self) -> Result<(), AppError> {
        let in_unit = |v: f64| v.is_finite() && (0.0..=1.0).contains(&v);
        if !in_unit(self.x)
            || !in_unit(self.y)
            || !in_unit(self.width)
            || !in_unit(self.height)
            || self.width <= 0.0
            || self.height <= 0.0
            || self.x + self.width > 1.000_001
            || self.y + self.height > 1.000_001
        {
            return Err(AppError::unprocessable(
                "INVALID_ROI",
                "errors.job.invalidRoi",
                "normalizedRoi fora do intervalo [0.0, 1.0]",
            ));
        }
        Ok(())
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AssetRecord {
    pub id: String,
    pub owner_subject: String,
    pub object_key: String,
    pub proxy_asset_id: Option<String>,
    pub mime_type: String,
    pub width: u32,
    pub height: u32,
    pub sha256: String,
    pub expires_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AssetUploadResponse {
    pub asset_id: String,
    pub mime_type: String,
    pub width: u32,
    pub height: u32,
    pub sha256: String,
    pub proxy_url: String,
    pub proxy_width: u32,
    pub proxy_height: u32,
    pub metadata_stripped: bool,
    pub expires_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateJobRequest {
    pub operation: Operation,
    #[serde(default)]
    pub execution_mode: ExecutionMode,
    pub source_asset_id: String,
    pub mask_asset_id: Option<String>,
    pub normalized_roi: Option<NormalizedRoi>,
    #[serde(default)]
    pub params: HashMap<String, Value>,
    pub ownership_attestation: Option<bool>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateJobResponse {
    pub job_id: String,
    pub status: JobStatus,
    pub queue_lane: QueueLane,
    pub effective_execution_mode: ExecutionMode,
    pub ledger_entry_id: String,
    pub events_url: String,
    pub expires_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct JobRecord {
    pub job_id: String,
    pub owner_subject: String,
    pub operation: Operation,
    pub status: JobStatus,
    pub stage: String,
    pub percent: u8,
    pub queue_lane: QueueLane,
    pub ledger_entry_id: String,
    pub ledger_state: LedgerState,
    pub error_code: Option<String>,
    pub result: Option<Value>,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
    pub expires_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct JobStatusResponse {
    pub job_id: String,
    pub operation: Operation,
    pub status: JobStatus,
    pub stage: String,
    pub percent: u8,
    pub queue_lane: QueueLane,
    pub ledger_entry_id: String,
    pub ledger_state: LedgerState,
    pub error_code: Option<String>,
    pub result: Option<Value>,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
    pub expires_at: DateTime<Utc>,
}

impl From<&JobRecord> for JobStatusResponse {
    fn from(job: &JobRecord) -> Self {
        Self {
            job_id: job.job_id.clone(),
            operation: job.operation,
            status: job.status,
            stage: job.stage.clone(),
            percent: job.percent,
            queue_lane: job.queue_lane,
            ledger_entry_id: job.ledger_entry_id.clone(),
            ledger_state: job.ledger_state,
            error_code: job.error_code.clone(),
            result: job.result.clone(),
            created_at: job.created_at,
            updated_at: job.updated_at,
            expires_at: job.expires_at,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QueueMessage {
    pub job_id: String,
    pub owner_subject: String,
    pub queue_lane: QueueLane,
    pub ledger_entry_id: String,
    pub operation: Operation,
    pub execution_mode: ExecutionMode,
    pub source_object_key: String,
    pub source_width: u32,
    pub source_height: u32,
    pub mask_object_key: Option<String>,
    pub normalized_roi: Option<NormalizedRoi>,
    pub params: HashMap<String, Value>,
    pub created_at: DateTime<Utc>,
    pub expires_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct JobEvent {
    pub job_id: String,
    pub event: String,
    pub stage: String,
    pub percent: u8,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ledger_state: Option<LedgerState>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error_code: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub result: Option<Value>,
    pub timestamp: DateTime<Utc>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct QuotaSnapshot {
    pub period: QuotaPeriod,
    pub limit: u64,
    pub used: u64,
    pub reserved: u64,
    pub remaining: u64,
    pub reset_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TierLimitsResponse {
    pub max_upload_bytes: usize,
    pub max_input_megapixels: u32,
    pub max_upscale_output_megapixels: u32,
    pub max_inpaint_mask_coverage_percent: u8,
    pub allowed_upscale_factors: Vec<u8>,
    pub allowed_execution_modes: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TierFeaturesResponse {
    pub local_web_gpu_enabled: bool,
    pub batch_jobs_enabled: bool,
    pub ownership_attestation_required_for_inpaint: bool,
    pub free_tier_paused: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EntitlementsResponse {
    pub subject_type: String,
    pub tier: TierName,
    pub quota: QuotaSnapshot,
    pub limits: TierLimitsResponse,
    pub queue_lane: QueueLane,
    pub features: TierFeaturesResponse,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PlanSummaryResponse {
    pub tier: TierName,
    pub quota_period: QuotaPeriod,
    pub quota_limit: u64,
    pub max_concurrent_jobs: u64,
    pub queue_lane: QueueLane,
    pub monthly_price_cents: u32,
    pub currency: String,
    pub limits: TierLimitsResponse,
    pub batch_jobs_enabled: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PlansListResponse {
    pub provider: String,
    pub plans: Vec<PlanSummaryResponse>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateCheckoutRequest {
    pub tier: TierName,
    pub email: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateCheckoutResponse {
    pub provider: String,
    pub session_id: String,
    pub checkout_url: String,
    pub tier: TierName,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CreatePortalResponse {
    pub provider: String,
    pub portal_url: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WebhookAckResponse {
    pub received: bool,
    pub status: &'static str,
    pub event_id: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UsageHistoryItem {
    pub entry_id: String,
    pub job_id: String,
    pub operation: String,
    pub queue_lane: QueueLane,
    pub state: LedgerState,
    pub period_key: String,
    pub refund_reason: Option<String>,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UsageHistoryResponse {
    pub items: Vec<UsageHistoryItem>,
    pub limit: i64,
    pub offset: i64,
}

#[derive(Debug, Clone, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct CreateSessionRequest {
    pub email: Option<String>,
    pub display_name: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionResponse {
    pub subject: String,
    pub subject_type: String,
    pub tier: TierName,
    pub expires_at: DateTime<Utc>,
}

#[derive(Debug, Clone)]
pub struct EffectiveSubscription {
    pub provider: String,
    pub provider_customer_id: Option<String>,
    pub provider_subscription_id: String,
    pub tier: TierName,
    pub status: SubscriptionStatus,
    pub current_period_end: Option<DateTime<Utc>>,
    pub cancel_at_period_end: bool,
}

#[derive(Debug, Clone)]
pub struct WebhookDomainEvent {
    pub provider_event_id: String,
    pub event_type: String,
    pub subject: Option<String>,
    pub email: Option<String>,
    pub provider_customer_id: Option<String>,
    pub provider_subscription_id: Option<String>,
    pub tier: Option<TierName>,
    pub status: Option<SubscriptionStatus>,
    pub current_period_start: Option<DateTime<Utc>>,
    pub current_period_end: Option<DateTime<Utc>>,
    pub cancel_at_period_end: bool,
    pub actionable: bool,
}
