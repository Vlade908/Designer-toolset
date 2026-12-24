use std::collections::HashMap;

use async_trait::async_trait;
use chrono::{DateTime, Datelike, Duration, TimeZone, Utc};
use tokio::sync::Mutex;
use uuid::Uuid;

use crate::config::{QueueLane, QuotaPeriod, TierName, TiersConfig};
use crate::domain::models::{LedgerState, Operation, QuotaSnapshot, UsageHistoryItem};
use crate::error::AppError;

#[derive(Debug, Clone)]
pub struct LedgerEntry {
    pub id: String,
    pub job_id: String,
    pub subject: String,
    pub period_key: String,
    pub queue_lane: QueueLane,
    pub operation: Operation,
    pub state: LedgerState,
    pub refund_reason: Option<String>,
    pub expires_at: DateTime<Utc>,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

#[derive(Debug)]
pub struct ReserveOutcome {
    pub entry: LedgerEntry,
    pub reused_idempotency: bool,
}

#[async_trait]
pub trait LedgerStore: Send + Sync {
    async fn reserve(
        &self,
        subject: &str,
        tier: TierName,
        idempotency_key: &str,
        job_id: &str,
        operation: Operation,
        expires_at: DateTime<Utc>,
    ) -> Result<ReserveOutcome, AppError>;

    async fn commit(&self, entry_id: &str) -> Result<LedgerState, AppError>;

    async fn refund(&self, entry_id: &str, reason: &str) -> Result<LedgerState, AppError>;

    async fn snapshot(&self, subject: &str, tier: TierName) -> Result<QuotaSnapshot, AppError>;

    async fn usage_history(
        &self,
        subject: &str,
        limit: i64,
        offset: i64,
    ) -> Result<Vec<UsageHistoryItem>, AppError>;

    async fn sweep_expired_reservations(
        &self,
        now: DateTime<Utc>,
        limit: i64,
    ) -> Result<Vec<String>, AppError>;
}

#[derive(Debug, Default)]
struct PeriodCounters {
    committed: u64,
    reserved: u64,
}

#[derive(Debug, Default)]
struct LedgerInner {
    counters: HashMap<(String, String), PeriodCounters>,
    entries: HashMap<String, LedgerEntry>,
    idempotency: HashMap<(String, String), String>,
}

pub struct QuotaLedger {
    tiers: TiersConfig,
    inner: Mutex<LedgerInner>,
}

impl QuotaLedger {
    pub fn new(tiers: TiersConfig) -> Self {
        Self {
            tiers,
            inner: Mutex::new(LedgerInner::default()),
        }
    }
}

#[async_trait]
impl LedgerStore for QuotaLedger {
    async fn reserve(
        &self,
        subject: &str,
        tier: TierName,
        idempotency_key: &str,
        job_id: &str,
        operation: Operation,
        expires_at: DateTime<Utc>,
    ) -> Result<ReserveOutcome, AppError> {
        let policy = self.tiers.policy(tier)?;
        let now = Utc::now();
        let (period_key, _) = period_window(policy.quota_period, now);

        let mut guard = self.inner.lock().await;
        let idem_key = (subject.to_owned(), idempotency_key.to_owned());
        if let Some(existing_entry_id) = guard.idempotency.get(&idem_key) {
            if let Some(entry) = guard.entries.get(existing_entry_id) {
                return Ok(ReserveOutcome {
                    entry: entry.clone(),
                    reused_idempotency: true,
                });
            }
        }

        let counter_key = (subject.to_owned(), period_key.clone());
        let counters = guard.counters.entry(counter_key).or_default();

        if counters.committed.saturating_add(counters.reserved) >= policy.quota_limit {
            return Err(AppError::quota_exceeded(format!(
                "cota esgotada para o tier '{}'",
                tier.as_str()
            )));
        }

        if counters.reserved >= policy.max_concurrent_jobs {
            return Err(AppError::quota_exceeded(format!(
                "limite de jobs simultâneos atingido para o tier '{}'",
                tier.as_str()
            )));
        }

        counters.reserved = counters.reserved.saturating_add(1);
        let entry_id = Uuid::now_v7().to_string();
        let entry = LedgerEntry {
            id: entry_id.clone(),
            job_id: job_id.to_owned(),
            subject: subject.to_owned(),
            period_key,
            queue_lane: policy.queue_lane,
            operation,
            state: LedgerState::Reserved,
            refund_reason: None,
            expires_at,
            created_at: now,
            updated_at: now,
        };

        guard.entries.insert(entry_id.clone(), entry.clone());
        guard.idempotency.insert(idem_key, entry_id);

        Ok(ReserveOutcome {
            entry,
            reused_idempotency: false,
        })
    }

    async fn commit(&self, entry_id: &str) -> Result<LedgerState, AppError> {
        let mut guard = self.inner.lock().await;
        let (subject, period_key, should_move) = {
            let entry = guard.entries.get_mut(entry_id).ok_or_else(|| {
                AppError::not_found(
                    "LEDGER_NOT_FOUND",
                    "errors.ledger.notFound",
                    "entrada de ledger não encontrada",
                )
            })?;
            match entry.state {
                LedgerState::Reserved => {
                    entry.state = LedgerState::Committed;
                    entry.updated_at = Utc::now();
                    (entry.subject.clone(), entry.period_key.clone(), true)
                }
                state => return Ok(state),
            }
        };

        if should_move {
            let counters = guard.counters.entry((subject, period_key)).or_default();
            counters.reserved = counters.reserved.saturating_sub(1);
            counters.committed = counters.committed.saturating_add(1);
        }
        Ok(LedgerState::Committed)
    }

    async fn refund(&self, entry_id: &str, reason: &str) -> Result<LedgerState, AppError> {
        let mut guard = self.inner.lock().await;
        let (subject, period_key, should_release) = {
            let entry = guard.entries.get_mut(entry_id).ok_or_else(|| {
                AppError::not_found(
                    "LEDGER_NOT_FOUND",
                    "errors.ledger.notFound",
                    "entrada de ledger não encontrada",
                )
            })?;
            match entry.state {
                LedgerState::Reserved => {
                    entry.state = LedgerState::Refunded;
                    entry.refund_reason = Some(reason.to_owned());
                    entry.updated_at = Utc::now();
                    (entry.subject.clone(), entry.period_key.clone(), true)
                }
                // Não permite estornar uma entrada já confirmada (committed) nem duplicar refund.
                state => return Ok(state),
            }
        };

        if should_release {
            let counters = guard.counters.entry((subject, period_key)).or_default();
            counters.reserved = counters.reserved.saturating_sub(1);
        }
        Ok(LedgerState::Refunded)
    }

    async fn snapshot(&self, subject: &str, tier: TierName) -> Result<QuotaSnapshot, AppError> {
        let policy = self.tiers.policy(tier)?;
        let now = Utc::now();
        let (period_key, reset_at) = period_window(policy.quota_period, now);

        let guard = self.inner.lock().await;
        let (used, reserved) = guard
            .counters
            .get(&(subject.to_owned(), period_key))
            .map_or((0, 0), |c| (c.committed, c.reserved));
        let remaining = policy
            .quota_limit
            .saturating_sub(used.saturating_add(reserved));

        Ok(QuotaSnapshot {
            period: policy.quota_period,
            limit: policy.quota_limit,
            used,
            reserved,
            remaining,
            reset_at,
        })
    }

    async fn usage_history(
        &self,
        subject: &str,
        limit: i64,
        offset: i64,
    ) -> Result<Vec<UsageHistoryItem>, AppError> {
        let guard = self.inner.lock().await;
        let mut items: Vec<&LedgerEntry> = guard
            .entries
            .values()
            .filter(|e| e.subject == subject)
            .collect();
        items.sort_by(|a, b| b.created_at.cmp(&a.created_at));

        let skip = usize::try_from(offset.max(0)).unwrap_or(0);
        let take = usize::try_from(limit.clamp(1, 100)).unwrap_or(20);
        Ok(items
            .into_iter()
            .skip(skip)
            .take(take)
            .map(|e| UsageHistoryItem {
                entry_id: e.id.clone(),
                job_id: e.job_id.clone(),
                operation: e.operation.as_str().to_owned(),
                queue_lane: e.queue_lane,
                state: e.state,
                period_key: e.period_key.clone(),
                refund_reason: e.refund_reason.clone(),
                created_at: e.created_at,
                updated_at: e.updated_at,
            })
            .collect())
    }

    async fn sweep_expired_reservations(
        &self,
        now: DateTime<Utc>,
        limit: i64,
    ) -> Result<Vec<String>, AppError> {
        let take = usize::try_from(limit.max(1)).unwrap_or(50);
        let mut guard = self.inner.lock().await;
        let expired: Vec<(String, String, String, String)> = guard
            .entries
            .values()
            .filter(|e| e.state == LedgerState::Reserved && e.expires_at < now)
            .take(take)
            .map(|e| {
                (
                    e.id.clone(),
                    e.job_id.clone(),
                    e.subject.clone(),
                    e.period_key.clone(),
                )
            })
            .collect();

        let mut refunded_jobs = Vec::with_capacity(expired.len());
        for (entry_id, job_id, subject, period_key) in expired {
            if let Some(entry) = guard.entries.get_mut(&entry_id) {
                if entry.state == LedgerState::Reserved {
                    entry.state = LedgerState::Refunded;
                    entry.refund_reason = Some("orphan_reservation_timeout".to_owned());
                    entry.updated_at = now;
                    let counters = guard.counters.entry((subject, period_key)).or_default();
                    counters.reserved = counters.reserved.saturating_sub(1);
                    refunded_jobs.push(job_id);
                }
            }
        }
        Ok(refunded_jobs)
    }
}

pub(crate) fn period_window(period: QuotaPeriod, now: DateTime<Utc>) -> (String, DateTime<Utc>) {
    match period {
        QuotaPeriod::Daily => {
            let key = format!("{:04}-{:02}-{:02}", now.year(), now.month(), now.day());
            let tomorrow = (now.date_naive() + Duration::days(1))
                .and_hms_opt(0, 0, 0)
                .map_or(now + Duration::days(1), |dt| Utc.from_utc_datetime(&dt));
            (key, tomorrow)
        }
        QuotaPeriod::Monthly => {
            let key = format!("{:04}-{:02}", now.year(), now.month());
            let (next_year, next_month) = if now.month() == 12 {
                (now.year() + 1, 1)
            } else {
                (now.year(), now.month() + 1)
            };
            let reset_at = chrono::NaiveDate::from_ymd_opt(next_year, next_month, 1)
                .and_then(|d| d.and_hms_opt(0, 0, 0))
                .map_or(now + Duration::days(30), |dt| Utc.from_utc_datetime(&dt));
            (key, reset_at)
        }
    }
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;

    use super::*;
    use crate::config::TierPolicy;

    fn test_tiers(free_limit: u64, free_concurrency: u64) -> TiersConfig {
        let mut tiers = HashMap::new();
        tiers.insert(
            "free".to_owned(),
            TierPolicy {
                quota_period: QuotaPeriod::Daily,
                quota_limit: free_limit,
                max_upload_bytes: 15_728_640,
                max_input_megapixels: 12,
                max_upscale_output_megapixels: 16,
                max_inpaint_mask_coverage_percent: 35,
                allowed_upscale_factors: vec![2, 4],
                max_concurrent_jobs: free_concurrency,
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
                provider_price_ids: HashMap::new(),
            },
        );
        TiersConfig {
            schema_version: "1.0".to_owned(),
            tiers,
        }
    }

    fn future_expiry() -> DateTime<Utc> {
        Utc::now() + Duration::minutes(30)
    }

    #[tokio::test]
    async fn concurrent_reserve_enforces_exact_quota() {
        let ledger = Arc::new(QuotaLedger::new(test_tiers(1, 5)));
        let mut tasks = Vec::new();
        for i in 0..10 {
            let l = Arc::clone(&ledger);
            tasks.push(tokio::spawn(async move {
                l.reserve(
                    "user-1",
                    TierName::Free,
                    &format!("idem-{i}"),
                    &format!("job-{i}"),
                    Operation::RemoveBg,
                    future_expiry(),
                )
                .await
            }));
        }

        let mut successes = 0_usize;
        let mut rejected = 0_usize;
        for task in tasks {
            if let Ok(res) = task.await {
                match res {
                    Ok(_) => successes += 1,
                    Err(_) => rejected += 1,
                }
            }
        }
        assert_eq!(successes, 1);
        assert_eq!(rejected, 9);
    }

    #[tokio::test]
    async fn idempotency_key_avoids_double_debit() {
        let ledger = QuotaLedger::new(test_tiers(5, 5));
        let first = ledger
            .reserve(
                "user-2",
                TierName::Free,
                "idem-same",
                "job-a",
                Operation::Upscale,
                future_expiry(),
            )
            .await;
        let second = ledger
            .reserve(
                "user-2",
                TierName::Free,
                "idem-same",
                "job-b",
                Operation::Upscale,
                future_expiry(),
            )
            .await;
        assert!(first.is_ok());
        assert!(second.is_ok());
        if let (Ok(r1), Ok(r2)) = (first, second) {
            assert!(!r1.reused_idempotency);
            assert!(r2.reused_idempotency);
            assert_eq!(r1.entry.id, r2.entry.id);
        }

        let snap = ledger.snapshot("user-2", TierName::Free).await;
        assert!(snap.is_ok());
        if let Ok(s) = snap {
            assert_eq!(s.reserved, 1);
            assert_eq!(s.remaining, 4);
        }
    }

    #[tokio::test]
    async fn refund_restores_remaining_quota_and_is_idempotent() {
        let ledger = QuotaLedger::new(test_tiers(2, 2));
        let reserved = ledger
            .reserve(
                "user-3",
                TierName::Free,
                "idem-r",
                "job-r",
                Operation::Inpaint,
                future_expiry(),
            )
            .await;
        assert!(reserved.is_ok());
        if let Ok(out) = reserved {
            let s1 = ledger.refund(&out.entry.id, "worker_failed").await;
            let s2 = ledger.refund(&out.entry.id, "duplicate_retry").await;
            assert!(matches!(s1, Ok(LedgerState::Refunded)));
            assert!(matches!(s2, Ok(LedgerState::Refunded)));
        }

        let snap = ledger.snapshot("user-3", TierName::Free).await;
        assert!(snap.is_ok());
        if let Ok(s) = snap {
            assert_eq!(s.used, 0);
            assert_eq!(s.reserved, 0);
            assert_eq!(s.remaining, 2);
        }
    }

    #[tokio::test]
    async fn commit_finalizes_reservation_and_blocks_subsequent_refund() {
        let ledger = QuotaLedger::new(test_tiers(2, 2));
        let reserved = ledger
            .reserve(
                "user-4",
                TierName::Free,
                "idem-c",
                "job-c",
                Operation::RemoveBg,
                future_expiry(),
            )
            .await;
        assert!(reserved.is_ok());
        if let Ok(out) = reserved {
            let c = ledger.commit(&out.entry.id).await;
            let r = ledger.refund(&out.entry.id, "late_cancel").await;
            assert!(matches!(c, Ok(LedgerState::Committed)));
            assert!(matches!(r, Ok(LedgerState::Committed)));
        }

        let snap = ledger.snapshot("user-4", TierName::Free).await;
        assert!(snap.is_ok());
        if let Ok(s) = snap {
            assert_eq!(s.used, 1);
            assert_eq!(s.reserved, 0);
            assert_eq!(s.remaining, 1);
        }
    }

    #[tokio::test]
    async fn tier_policies_route_free_to_standard_and_pro_to_priority() {
        let ledger = QuotaLedger::new(test_tiers(5, 5));
        let free = ledger
            .reserve(
                "u-free",
                TierName::Free,
                "i1",
                "j1",
                Operation::RemoveBg,
                future_expiry(),
            )
            .await;
        let pro = ledger
            .reserve(
                "u-pro",
                TierName::Pro,
                "i2",
                "j2",
                Operation::RemoveBg,
                future_expiry(),
            )
            .await;
        assert!(free.is_ok());
        assert!(pro.is_ok());
        if let (Ok(f), Ok(p)) = (free, pro) {
            assert_eq!(f.entry.queue_lane, QueueLane::Standard);
            assert_eq!(p.entry.queue_lane, QueueLane::Priority);
        }
    }
}
