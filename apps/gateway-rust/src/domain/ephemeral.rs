use std::collections::HashMap;

use async_trait::async_trait;
use chrono::{DateTime, Utc};
use serde_json::Value;
use tokio::sync::RwLock;

use crate::domain::models::{AssetRecord, JobRecord, JobStatus, LedgerState};
use crate::error::AppError;

/// Transição de estado de um job efêmero (usada em CAS para evitar corridas entre réplicas).
#[derive(Debug, Clone)]
pub struct JobTransition {
    pub status: JobStatus,
    pub stage: String,
    pub percent: Option<u8>,
    pub ledger_state: LedgerState,
    pub error_code: Option<String>,
    pub result: Option<Value>,
    pub updated_at: DateTime<Utc>,
}

/// Calcula o TTL em segundos para `SET EX` no Redis, sempre >= 1s.
pub fn compute_ttl_seconds(expires_at: DateTime<Utc>, now: DateTime<Utc>) -> u64 {
    let secs = (expires_at - now).num_seconds();
    u64::try_from(secs).unwrap_or(0).max(1)
}

/// Aplica uma transição de estado sobre um `JobRecord`.
pub fn apply_transition(job: &mut JobRecord, tr: &JobTransition) {
    job.status = tr.status;
    job.stage = tr.stage.clone();
    if let Some(pct) = tr.percent {
        job.percent = pct;
    }
    job.ledger_state = tr.ledger_state;
    if let Some(err) = &tr.error_code {
        job.error_code = Some(err.clone());
    }
    if let Some(res) = &tr.result {
        job.result = Some(res.clone());
    }
    job.updated_at = tr.updated_at;
}

/// Armazenamento compartilhado de metadados efêmeros de assets e jobs.
/// Em produção/staging usa Redis (`RedisEphemeralStore`) para suportar múltiplas
/// réplicas do `gateway-rust`; em testes locais sem Redis usa `InMemoryEphemeralStore`.
#[async_trait]
pub trait EphemeralStateStore: Send + Sync {
    async fn put_asset(&self, record: AssetRecord) -> Result<(), AppError>;
    async fn get_asset(&self, asset_id: &str) -> Result<Option<AssetRecord>, AppError>;
    async fn delete_asset(&self, asset_id: &str) -> Result<Option<AssetRecord>, AppError>;
    async fn put_job(&self, record: JobRecord) -> Result<(), AppError>;
    async fn get_job(&self, job_id: &str) -> Result<Option<JobRecord>, AppError>;
    async fn update_job_if_non_terminal(
        &self,
        job_id: &str,
        transition: JobTransition,
    ) -> Result<Option<JobRecord>, AppError>;
    async fn list_stale_active_jobs(
        &self,
        cutoff: DateTime<Utc>,
        limit: usize,
    ) -> Result<Vec<JobRecord>, AppError>;
}

#[derive(Default)]
pub struct InMemoryEphemeralStore {
    assets: RwLock<HashMap<String, AssetRecord>>,
    jobs: RwLock<HashMap<String, JobRecord>>,
}

#[async_trait]
impl EphemeralStateStore for InMemoryEphemeralStore {
    async fn put_asset(&self, record: AssetRecord) -> Result<(), AppError> {
        self.assets.write().await.insert(record.id.clone(), record);
        Ok(())
    }

    async fn get_asset(&self, asset_id: &str) -> Result<Option<AssetRecord>, AppError> {
        let now = Utc::now();
        let found = self.assets.read().await.get(asset_id).cloned();
        if let Some(rec) = found {
            if rec.expires_at < now {
                self.assets.write().await.remove(asset_id);
                return Ok(None);
            }
            return Ok(Some(rec));
        }
        Ok(None)
    }

    async fn delete_asset(&self, asset_id: &str) -> Result<Option<AssetRecord>, AppError> {
        Ok(self.assets.write().await.remove(asset_id))
    }

    async fn put_job(&self, record: JobRecord) -> Result<(), AppError> {
        self.jobs.write().await.insert(record.job_id.clone(), record);
        Ok(())
    }

    async fn get_job(&self, job_id: &str) -> Result<Option<JobRecord>, AppError> {
        let now = Utc::now();
        let found = self.jobs.read().await.get(job_id).cloned();
        if let Some(rec) = found {
            if rec.expires_at < now {
                self.jobs.write().await.remove(job_id);
                return Ok(None);
            }
            return Ok(Some(rec));
        }
        Ok(None)
    }

    async fn update_job_if_non_terminal(
        &self,
        job_id: &str,
        transition: JobTransition,
    ) -> Result<Option<JobRecord>, AppError> {
        let mut guard = self.jobs.write().await;
        let Some(job) = guard.get_mut(job_id) else {
            return Ok(None);
        };
        if job.status.is_terminal() {
            return Ok(None);
        }
        apply_transition(job, &transition);
        Ok(Some(job.clone()))
    }

    async fn list_stale_active_jobs(
        &self,
        cutoff: DateTime<Utc>,
        limit: usize,
    ) -> Result<Vec<JobRecord>, AppError> {
        let guard = self.jobs.read().await;
        let items = guard
            .values()
            .filter(|job| !job.status.is_terminal() && job.updated_at <= cutoff)
            .take(limit)
            .cloned()
            .collect();
        Ok(items)
    }
}

#[cfg(test)]
mod tests {
    use chrono::Duration;

    use super::*;
    use crate::config::QueueLane;
    use crate::domain::models::Operation;

    fn sample_asset(id: &str, expires_at: DateTime<Utc>) -> AssetRecord {
        AssetRecord {
            id: id.to_owned(),
            owner_subject: "user-1".to_owned(),
            object_key: format!("assets/test/{id}.png"),
            proxy_asset_id: Some("proxy-1".to_owned()),
            mime_type: "image/png".to_owned(),
            width: 800,
            height: 600,
            sha256: "a".repeat(64),
            expires_at,
        }
    }

    fn sample_job(id: &str, updated_at: DateTime<Utc>, expires_at: DateTime<Utc>) -> JobRecord {
        JobRecord {
            job_id: id.to_owned(),
            owner_subject: "user-1".to_owned(),
            operation: Operation::RemoveBg,
            status: JobStatus::Queued,
            stage: "queued".to_owned(),
            percent: 0,
            queue_lane: QueueLane::Standard,
            ledger_entry_id: "led-1".to_owned(),
            ledger_state: LedgerState::Reserved,
            error_code: None,
            result: None,
            created_at: updated_at,
            updated_at,
            expires_at,
        }
    }

    #[test]
    fn compute_ttl_clamps_non_positive_values_to_one_second() {
        let now = Utc::now();
        assert_eq!(compute_ttl_seconds(now - Duration::seconds(10), now), 1);
        assert_eq!(compute_ttl_seconds(now, now), 1);
        assert_eq!(compute_ttl_seconds(now + Duration::seconds(1800), now), 1800);
    }

    #[test]
    fn asset_and_job_records_roundtrip_json() {
        let now = Utc::now();
        let asset = sample_asset("ast-1", now + Duration::minutes(30));
        let asset_json = serde_json::to_string(&asset);
        assert!(asset_json.is_ok());
        if let Ok(raw) = asset_json {
            let decoded: Result<AssetRecord, _> = serde_json::from_str(&raw);
            assert!(decoded.is_ok());
            if let Ok(rec) = decoded {
                assert_eq!(rec.id, "ast-1");
                assert_eq!(rec.proxy_asset_id.as_deref(), Some("proxy-1"));
            }
        }

        let job = sample_job("job-1", now, now + Duration::minutes(30));
        let job_json = serde_json::to_string(&job);
        assert!(job_json.is_ok());
        if let Ok(raw) = job_json {
            let decoded: Result<JobRecord, _> = serde_json::from_str(&raw);
            assert!(decoded.is_ok());
            if let Ok(rec) = decoded {
                assert_eq!(rec.job_id, "job-1");
                assert_eq!(rec.status, JobStatus::Queued);
            }
        }
    }

    #[tokio::test]
    async fn in_memory_store_handles_ttl_lockout_and_stale_jobs() {
        let store = InMemoryEphemeralStore::default();
        let now = Utc::now();

        let _ = store.put_asset(sample_asset("expired", now - Duration::seconds(1))).await;
        assert!(store.get_asset("expired").await.ok().flatten().is_none());

        let _ = store.put_asset(sample_asset("live", now + Duration::minutes(5))).await;
        assert!(store.get_asset("live").await.ok().flatten().is_some());
        assert!(store.delete_asset("live").await.ok().flatten().is_some());
        assert!(store.get_asset("live").await.ok().flatten().is_none());

        let stale_time = now - Duration::seconds(300);
        let _ = store
            .put_job(sample_job("job-stale", stale_time, now + Duration::minutes(10)))
            .await;
        let _ = store
            .put_job(sample_job("job-fresh", now, now + Duration::minutes(10)))
            .await;

        let stale = store
            .list_stale_active_jobs(now - Duration::seconds(120), 10)
            .await
            .unwrap_or_default();
        assert_eq!(stale.len(), 1);
        assert_eq!(stale[0].job_id, "job-stale");

        let done = store
            .update_job_if_non_terminal(
                "job-stale",
                JobTransition {
                    status: JobStatus::Completed,
                    stage: "done".to_owned(),
                    percent: Some(100),
                    ledger_state: LedgerState::Committed,
                    error_code: None,
                    result: None,
                    updated_at: now,
                },
            )
            .await
            .ok()
            .flatten();
        assert!(done.is_some());

        // Transição subsequente em job terminal deve ser ignorada.
        let blocked = store
            .update_job_if_non_terminal(
                "job-stale",
                JobTransition {
                    status: JobStatus::Cancelled,
                    stage: "cancelled".to_owned(),
                    percent: None,
                    ledger_state: LedgerState::Refunded,
                    error_code: None,
                    result: None,
                    updated_at: now,
                },
            )
            .await
            .ok()
            .flatten();
        assert!(blocked.is_none());
    }
}
