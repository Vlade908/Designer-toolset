use async_trait::async_trait;
use chrono::{DateTime, Utc};
use redis::{AsyncCommands, Client, Script};

use crate::domain::ephemeral::{
    apply_transition, compute_ttl_seconds, EphemeralStateStore, JobTransition,
};
use crate::domain::models::{AssetRecord, JobRecord};
use crate::error::AppError;

pub const ACTIVE_JOBS_ZSET_KEY: &str = "gdet:jobs:active";
const MAX_CAS_ATTEMPTS: usize = 5;

const DELETE_GET_LUA: &str = r#"
local v = redis.call('GET', KEYS[1])
if v then
  redis.call('DEL', KEYS[1])
end
return v
"#;

const JOB_CAS_UPDATE_LUA: &str = r#"
local current = redis.call('GET', KEYS[1])
if current ~= ARGV[1] then
  return 0
end
redis.call('SET', KEYS[1], ARGV[2], 'EX', tonumber(ARGV[3]))
if ARGV[4] == '1' then
  redis.call('ZREM', KEYS[2], ARGV[5])
else
  redis.call('ZADD', KEYS[2], tonumber(ARGV[6]), ARGV[5])
end
return 1
"#;

pub fn asset_key(asset_id: &str) -> String {
    format!("gdet:asset:{asset_id}")
}

pub fn job_key(job_id: &str) -> String {
    format!("gdet:job:{job_id}")
}

/// Implementação Redis de `EphemeralStateStore` compartilhada entre múltiplas
/// réplicas do `gateway-rust`, preservando TTL de privacidade e transições CAS atômicas.
pub struct RedisEphemeralStore {
    client: Client,
}

impl RedisEphemeralStore {
    pub fn new(redis_url: &str) -> Result<Self, AppError> {
        let client = Client::open(redis_url)
            .map_err(|err| AppError::internal(format!("REDIS_URL inválida: {err}")))?;
        Ok(Self { client })
    }

    pub fn from_client(client: Client) -> Self {
        Self { client }
    }

    async fn connection(&self) -> Result<redis::aio::MultiplexedConnection, AppError> {
        self.client
            .get_multiplexed_async_connection()
            .await
            .map_err(|err| AppError::unavailable(format!("falha ao conectar no Redis: {err}")))
    }
}

#[async_trait]
impl EphemeralStateStore for RedisEphemeralStore {
    async fn put_asset(&self, record: AssetRecord) -> Result<(), AppError> {
        let mut conn = self.connection().await?;
        let ttl = compute_ttl_seconds(record.expires_at, Utc::now());
        let key = asset_key(&record.id);
        let payload = serde_json::to_string(&record)
            .map_err(|err| AppError::internal(format!("falha ao serializar AssetRecord: {err}")))?;
        let _: () = conn
            .set_ex(&key, payload, ttl)
            .await
            .map_err(|err| AppError::unavailable(format!("falha ao gravar asset no Redis: {err}")))?;
        Ok(())
    }

    async fn get_asset(&self, asset_id: &str) -> Result<Option<AssetRecord>, AppError> {
        let mut conn = self.connection().await?;
        let key = asset_key(asset_id);
        let raw: Option<String> = conn
            .get(&key)
            .await
            .map_err(|err| AppError::unavailable(format!("falha ao ler asset no Redis: {err}")))?;
        let Some(json) = raw else {
            return Ok(None);
        };
        let record: AssetRecord = serde_json::from_str(&json)
            .map_err(|err| AppError::internal(format!("AssetRecord corrompido no Redis: {err}")))?;
        Ok(Some(record))
    }

    async fn delete_asset(&self, asset_id: &str) -> Result<Option<AssetRecord>, AppError> {
        let mut conn = self.connection().await?;
        let key = asset_key(asset_id);
        let script = Script::new(DELETE_GET_LUA);
        let raw: Option<String> = script
            .key(&key)
            .invoke_async(&mut conn)
            .await
            .map_err(|err| AppError::unavailable(format!("falha ao remover asset no Redis: {err}")))?;
        let Some(json) = raw else {
            return Ok(None);
        };
        let record: AssetRecord = serde_json::from_str(&json)
            .map_err(|err| AppError::internal(format!("AssetRecord corrompido no Redis: {err}")))?;
        Ok(Some(record))
    }

    async fn put_job(&self, record: JobRecord) -> Result<(), AppError> {
        let mut conn = self.connection().await?;
        let ttl = compute_ttl_seconds(record.expires_at, Utc::now());
        let key = job_key(&record.job_id);
        let payload = serde_json::to_string(&record)
            .map_err(|err| AppError::internal(format!("falha ao serializar JobRecord: {err}")))?;

        let mut pipe = redis::pipe();
        pipe.atomic().set_ex(&key, payload, ttl);
        if record.status.is_terminal() {
            pipe.zrem(ACTIVE_JOBS_ZSET_KEY, &record.job_id);
        } else {
            pipe.zadd(
                ACTIVE_JOBS_ZSET_KEY,
                &record.job_id,
                record.updated_at.timestamp(),
            );
        }
        let _: () = pipe
            .query_async(&mut conn)
            .await
            .map_err(|err| AppError::unavailable(format!("falha ao gravar job no Redis: {err}")))?;
        Ok(())
    }

    async fn get_job(&self, job_id: &str) -> Result<Option<JobRecord>, AppError> {
        let mut conn = self.connection().await?;
        let key = job_key(job_id);
        let raw: Option<String> = conn
            .get(&key)
            .await
            .map_err(|err| AppError::unavailable(format!("falha ao ler job no Redis: {err}")))?;
        let Some(json) = raw else {
            return Ok(None);
        };
        let record: JobRecord = serde_json::from_str(&json)
            .map_err(|err| AppError::internal(format!("JobRecord corrompido no Redis: {err}")))?;
        Ok(Some(record))
    }

    async fn update_job_if_non_terminal(
        &self,
        job_id: &str,
        transition: JobTransition,
    ) -> Result<Option<JobRecord>, AppError> {
        let mut conn = self.connection().await?;
        let key = job_key(job_id);
        let script = Script::new(JOB_CAS_UPDATE_LUA);

        for _ in 0..MAX_CAS_ATTEMPTS {
            let raw: Option<String> = conn
                .get(&key)
                .await
                .map_err(|err| AppError::unavailable(format!("falha ao ler job no Redis: {err}")))?;
            let Some(current_raw) = raw else {
                let _: () = conn.zrem(ACTIVE_JOBS_ZSET_KEY, job_id).await.unwrap_or(());
                return Ok(None);
            };
            let current: JobRecord = serde_json::from_str(&current_raw).map_err(|err| {
                AppError::internal(format!("JobRecord corrompido no Redis: {err}"))
            })?;
            if current.status.is_terminal() {
                let _: () = conn.zrem(ACTIVE_JOBS_ZSET_KEY, job_id).await.unwrap_or(());
                return Ok(None);
            }

            let mut next = current;
            apply_transition(&mut next, &transition);
            let next_raw = serde_json::to_string(&next).map_err(|err| {
                AppError::internal(format!("falha ao serializar JobRecord: {err}"))
            })?;
            let ttl = compute_ttl_seconds(next.expires_at, transition.updated_at);
            let is_terminal = if next.status.is_terminal() { "1" } else { "0" };

            let applied: i32 = script
                .key(&key)
                .key(ACTIVE_JOBS_ZSET_KEY)
                .arg(&current_raw)
                .arg(&next_raw)
                .arg(ttl)
                .arg(is_terminal)
                .arg(job_id)
                .arg(next.updated_at.timestamp())
                .invoke_async(&mut conn)
                .await
                .map_err(|err| {
                    AppError::unavailable(format!("falha ao atualizar job no Redis: {err}"))
                })?;

            if applied == 1 {
                return Ok(Some(next));
            }
        }

        Err(AppError::unavailable(
            "conflito concorrente ao atualizar job no Redis",
        ))
    }

    async fn list_stale_active_jobs(
        &self,
        cutoff: DateTime<Utc>,
        limit: usize,
    ) -> Result<Vec<JobRecord>, AppError> {
        let mut conn = self.connection().await?;
        let cutoff_ts = cutoff.timestamp() as f64;
        let ids: Vec<String> = redis::cmd("ZRANGEBYSCORE")
            .arg(ACTIVE_JOBS_ZSET_KEY)
            .arg("-inf")
            .arg(cutoff_ts)
            .arg("LIMIT")
            .arg(0)
            .arg(limit)
            .query_async(&mut conn)
            .await
            .map_err(|err| {
                AppError::unavailable(format!("falha ao consultar jobs ativos no Redis: {err}"))
            })?;

        let mut stale = Vec::new();
        for job_id in ids {
            let key = job_key(&job_id);
            let raw: Option<String> = conn
                .get(&key)
                .await
                .map_err(|err| AppError::unavailable(format!("falha ao ler job no Redis: {err}")))?;
            let Some(json) = raw else {
                let _: () = conn.zrem(ACTIVE_JOBS_ZSET_KEY, &job_id).await.unwrap_or(());
                continue;
            };
            let record: JobRecord = match serde_json::from_str(&json) {
                Ok(r) => r,
                Err(_) => {
                    let _: () = conn.zrem(ACTIVE_JOBS_ZSET_KEY, &job_id).await.unwrap_or(());
                    continue;
                }
            };
            if record.status.is_terminal() {
                let _: () = conn.zrem(ACTIVE_JOBS_ZSET_KEY, &job_id).await.unwrap_or(());
                continue;
            }
            if record.updated_at <= cutoff {
                stale.push(record);
            }
        }
        Ok(stale)
    }
}

#[cfg(test)]
mod tests {
    use chrono::Duration;

    use super::*;
    use crate::config::QueueLane;
    use crate::domain::models::{JobStatus, LedgerState, Operation};

    fn is_unavailable<T>(res: Result<T, AppError>) -> bool {
        matches!(res, Err(AppError::ServiceUnavailable { .. }))
    }

    #[test]
    fn invalid_redis_url_returns_internal_error() {
        let res = RedisEphemeralStore::new("not-a-valid-url");
        assert!(matches!(res, Err(AppError::Internal { .. })));
    }

    #[test]
    fn rediss_tls_url_constructs_clients() {
        let url = "rediss://default:placeholder@example.upstash.io:6379";
        let store = RedisEphemeralStore::new(url);
        assert!(store.is_ok());
        let queue = crate::adapters::queue::RedisStreamQueue::new(url, 50, 1800);
        assert!(queue.is_ok());
    }

    #[tokio::test]
    async fn unreachable_redis_returns_service_unavailable_without_panic() {
        let store = match RedisEphemeralStore::new("redis://127.0.0.1:1") {
            Ok(s) => s,
            Err(_) => return,
        };
        let now = Utc::now();
        let asset = AssetRecord {
            id: "ast-err".to_owned(),
            owner_subject: "u1".to_owned(),
            object_key: "assets/test/err.png".to_owned(),
            proxy_asset_id: None,
            mime_type: "image/png".to_owned(),
            width: 10,
            height: 10,
            sha256: "0".repeat(64),
            expires_at: now + Duration::minutes(10),
        };
        let job = JobRecord {
            job_id: "job-err".to_owned(),
            owner_subject: "u1".to_owned(),
            operation: Operation::RemoveBg,
            status: JobStatus::Queued,
            stage: "queued".to_owned(),
            percent: 0,
            queue_lane: QueueLane::Standard,
            ledger_entry_id: "led-1".to_owned(),
            ledger_state: LedgerState::Reserved,
            error_code: None,
            result: None,
            created_at: now,
            updated_at: now,
            expires_at: now + Duration::minutes(10),
        };
        let transition = JobTransition {
            status: JobStatus::Cancelled,
            stage: "cancelled".to_owned(),
            percent: Some(0),
            ledger_state: LedgerState::Refunded,
            error_code: None,
            result: None,
            updated_at: now,
        };

        assert!(is_unavailable(store.put_asset(asset).await));
        assert!(is_unavailable(store.get_asset("ast-err").await));
        assert!(is_unavailable(store.delete_asset("ast-err").await));
        assert!(is_unavailable(store.put_job(job).await));
        assert!(is_unavailable(store.get_job("job-err").await));
        assert!(is_unavailable(
            store.update_job_if_non_terminal("job-err", transition).await
        ));
        assert!(is_unavailable(store.list_stale_active_jobs(now, 10).await));
    }
}
