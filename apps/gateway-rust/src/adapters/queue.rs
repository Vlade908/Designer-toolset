use std::collections::HashMap;
use std::sync::Arc;

use async_trait::async_trait;
use chrono::Utc;
use redis::{AsyncCommands, Client};
use tokio::sync::{broadcast, RwLock};

use crate::domain::ledger::LedgerStore;
use crate::domain::models::{
    AssetRecord, JobEvent, JobRecord, JobStatus, LedgerState, QueueMessage,
};
use crate::error::AppError;

pub const JOB_STATUS_EVENTS_STREAM: &str = "job:status_events";

#[derive(Debug, Clone)]
pub struct StoredSseEvent {
    pub id: String,
    pub event: JobEvent,
}

#[async_trait]
pub trait JobQueue: Send + Sync {
    async fn enqueue(&self, msg: &QueueMessage) -> Result<(), AppError>;
    async fn publish_event(&self, event: &JobEvent) -> Result<String, AppError>;
    async fn events_since(
        &self,
        job_id: &str,
        last_event_id: Option<&str>,
    ) -> Result<Vec<StoredSseEvent>, AppError>;
    async fn subscribe(&self, job_id: &str) -> broadcast::Receiver<StoredSseEvent>;
    async fn mark_cancelled(&self, job_id: &str, ttl_seconds: u64) -> Result<(), AppError>;
    async fn health_check(&self) -> Result<(), AppError>;
}

pub struct EventHub {
    channels: RwLock<HashMap<String, broadcast::Sender<StoredSseEvent>>>,
}

impl Default for EventHub {
    fn default() -> Self {
        Self {
            channels: RwLock::new(HashMap::new()),
        }
    }
}

impl EventHub {
    pub async fn subscribe(&self, job_id: &str) -> broadcast::Receiver<StoredSseEvent> {
        let mut guard = self.channels.write().await;
        let tx = guard
            .entry(job_id.to_owned())
            .or_insert_with(|| broadcast::channel(64).0);
        tx.subscribe()
    }

    pub async fn send(&self, job_id: &str, ev: StoredSseEvent) {
        let guard = self.channels.read().await;
        if let Some(tx) = guard.get(job_id) {
            let _ = tx.send(ev);
        }
    }
}

pub struct RedisStreamQueue {
    client: Client,
    replay_max_events: usize,
    ttl_seconds: u64,
    hub: EventHub,
}

impl RedisStreamQueue {
    pub fn new(redis_url: &str, replay_max_events: usize, ttl_seconds: u64) -> Result<Self, AppError> {
        let client = Client::open(redis_url)
            .map_err(|err| AppError::internal(format!("REDIS_URL inválida: {err}")))?;
        Ok(Self {
            client,
            replay_max_events,
            ttl_seconds,
            hub: EventHub::default(),
        })
    }

    fn event_stream_key(job_id: &str) -> String {
        format!("job:events:{job_id}")
    }

    fn cancel_key(job_id: &str) -> String {
        format!("job:cancel:{job_id}")
    }

    pub fn client(&self) -> &Client {
        &self.client
    }
}

#[async_trait]
impl JobQueue for RedisStreamQueue {
    async fn enqueue(&self, msg: &QueueMessage) -> Result<(), AppError> {
        let mut conn = self
            .client
            .get_multiplexed_async_connection()
            .await
            .map_err(|err| AppError::unavailable(format!("falha ao conectar no Redis: {err}")))?;
        let payload = serde_json::to_string(msg)
            .map_err(|err| AppError::internal(format!("falha ao serializar QueueMessage: {err}")))?;
        let stream = msg.queue_lane.stream_key();
        let _: String = conn
            .xadd(stream, "*", &[("payload", payload.as_str())])
            .await
            .map_err(|err| AppError::unavailable(format!("falha ao publicar na fila: {err}")))?;
        Ok(())
    }

    async fn publish_event(&self, event: &JobEvent) -> Result<String, AppError> {
        let mut conn = self
            .client
            .get_multiplexed_async_connection()
            .await
            .map_err(|err| AppError::unavailable(format!("falha ao conectar no Redis: {err}")))?;
        let payload = serde_json::to_string(event)
            .map_err(|err| AppError::internal(format!("falha ao serializar JobEvent: {err}")))?;
        let key = Self::event_stream_key(&event.job_id);
        let id: String = redis::cmd("XADD")
            .arg(&key)
            .arg("MAXLEN")
            .arg("~")
            .arg(self.replay_max_events)
            .arg("*")
            .arg("payload")
            .arg(&payload)
            .query_async(&mut conn)
            .await
            .map_err(|err| AppError::unavailable(format!("falha ao publicar evento SSE: {err}")))?;
        let _: bool = conn.expire(&key, self.ttl_seconds as i64).await.unwrap_or(false);

        let stored = StoredSseEvent {
            id: id.clone(),
            event: event.clone(),
        };
        self.hub.send(&event.job_id, stored).await;
        Ok(id)
    }

    async fn events_since(
        &self,
        job_id: &str,
        last_event_id: Option<&str>,
    ) -> Result<Vec<StoredSseEvent>, AppError> {
        let mut conn = self
            .client
            .get_multiplexed_async_connection()
            .await
            .map_err(|err| AppError::unavailable(format!("falha ao conectar no Redis: {err}")))?;
        let key = Self::event_stream_key(job_id);
        let start = last_event_id.map_or_else(|| "-".to_owned(), |id| format!("({id}"));

        let raw: Vec<(String, HashMap<String, String>)> = redis::cmd("XRANGE")
            .arg(&key)
            .arg(&start)
            .arg("+")
            .query_async(&mut conn)
            .await
            .map_err(|err| AppError::unavailable(format!("falha ao ler replay SSE: {err}")))?;

        let mut events = Vec::with_capacity(raw.len());
        for (id, fields) in raw {
            if let Some(payload) = fields.get("payload") {
                if let Ok(event) = serde_json::from_str::<JobEvent>(payload) {
                    events.push(StoredSseEvent { id, event });
                }
            }
        }
        Ok(events)
    }

    async fn subscribe(&self, job_id: &str) -> broadcast::Receiver<StoredSseEvent> {
        self.hub.subscribe(job_id).await
    }

    async fn mark_cancelled(&self, job_id: &str, ttl_seconds: u64) -> Result<(), AppError> {
        let mut conn = self
            .client
            .get_multiplexed_async_connection()
            .await
            .map_err(|err| AppError::unavailable(format!("falha ao conectar no Redis: {err}")))?;
        let key = Self::cancel_key(job_id);
        let _: () = conn
            .set_ex(key, "1", ttl_seconds)
            .await
            .map_err(|err| AppError::unavailable(format!("falha ao sinalizar cancelamento: {err}")))?;
        Ok(())
    }

    async fn health_check(&self) -> Result<(), AppError> {
        let mut conn = self
            .client
            .get_multiplexed_async_connection()
            .await
            .map_err(|err| AppError::unavailable(format!("Redis indisponível: {err}")))?;
        let pong: String = redis::cmd("PING")
            .query_async(&mut conn)
            .await
            .map_err(|err| AppError::unavailable(format!("Redis PING falhou: {err}")))?;
        if pong.eq_ignore_ascii_case("PONG") {
            Ok(())
        } else {
            Err(AppError::unavailable("Redis não respondeu PONG"))
        }
    }
}

#[derive(Default)]
pub struct InMemoryQueue {
    events: RwLock<HashMap<String, Vec<StoredSseEvent>>>,
    hub: EventHub,
    seq: tokio::sync::Mutex<u64>,
}

#[async_trait]
impl JobQueue for InMemoryQueue {
    async fn enqueue(&self, _msg: &QueueMessage) -> Result<(), AppError> {
        Ok(())
    }

    async fn publish_event(&self, event: &JobEvent) -> Result<String, AppError> {
        let mut seq = self.seq.lock().await;
        *seq += 1;
        let id = format!("{}-0", *seq);
        drop(seq);
        let stored = StoredSseEvent {
            id: id.clone(),
            event: event.clone(),
        };
        self.events
            .write()
            .await
            .entry(event.job_id.clone())
            .or_default()
            .push(stored.clone());
        self.hub.send(&event.job_id, stored).await;
        Ok(id)
    }

    async fn events_since(
        &self,
        job_id: &str,
        last_event_id: Option<&str>,
    ) -> Result<Vec<StoredSseEvent>, AppError> {
        let guard = self.events.read().await;
        let list = guard.get(job_id).cloned().unwrap_or_default();
        if let Some(last) = last_event_id {
            if let Some(pos) = list.iter().position(|e| e.id == last) {
                return Ok(list[pos + 1..].to_vec());
            }
        }
        Ok(list)
    }

    async fn subscribe(&self, job_id: &str) -> broadcast::Receiver<StoredSseEvent> {
        self.hub.subscribe(job_id).await
    }

    async fn mark_cancelled(&self, _job_id: &str, _ttl_seconds: u64) -> Result<(), AppError> {
        Ok(())
    }

    async fn health_check(&self) -> Result<(), AppError> {
        Ok(())
    }
}

/// Consome eventos publicados pelo worker Python no stream `job:status_events`,
/// reconcilia atomicamente o ledger (`committed` / `refunded`), registra assets
/// gerados em `assets` (anti-IDOR) e retransmite via SSE.
pub fn spawn_worker_event_reconciler(
    redis_client: Client,
    jobs: Arc<RwLock<HashMap<String, JobRecord>>>,
    assets: Arc<RwLock<HashMap<String, AssetRecord>>>,
    ledger: Arc<dyn LedgerStore>,
    queue: Arc<dyn JobQueue>,
) {
    tokio::spawn(async move {
        let mut last_id = "$".to_owned();
        loop {
            let conn_res = redis_client.get_multiplexed_async_connection().await;
            let mut conn = match conn_res {
                Ok(c) => c,
                Err(err) => {
                    tracing::warn!(error = %err, "reconciler aguardando Redis");
                    tokio::time::sleep(std::time::Duration::from_secs(2)).await;
                    continue;
                }
            };

            let read_res: Result<
                Vec<(String, Vec<(String, HashMap<String, String>)>)>,
                redis::RedisError,
            > = redis::cmd("XREAD")
                .arg("COUNT")
                .arg(32)
                .arg("BLOCK")
                .arg(2000)
                .arg("STREAMS")
                .arg(JOB_STATUS_EVENTS_STREAM)
                .arg(&last_id)
                .query_async(&mut conn)
                .await;

            match read_res {
                Ok(streams) => {
                    for (_stream_name, entries) in streams {
                        for (entry_id, fields) in entries {
                            last_id = entry_id;
                            if let Some(raw) = fields.get("payload") {
                                if let Ok(mut event) = serde_json::from_str::<JobEvent>(raw) {
                                    apply_worker_event(&jobs, &assets, &ledger, &queue, &mut event)
                                        .await;
                                }
                            }
                        }
                    }
                }
                Err(err) => {
                    tracing::warn!(error = %err, "erro ao ler stream de eventos do worker");
                    tokio::time::sleep(std::time::Duration::from_secs(1)).await;
                }
            }
        }
    });
}

/// Sweeper periódico que detecta jobs não-terminais além de `timeout_seconds`
/// e dispara estorno automático (`refunded`) no ledger.
pub fn spawn_job_timeout_sweeper(
    jobs: Arc<RwLock<HashMap<String, JobRecord>>>,
    ledger: Arc<dyn LedgerStore>,
    queue: Arc<dyn JobQueue>,
    timeout_seconds: u64,
) {
    tokio::spawn(async move {
        let mut interval = tokio::time::interval(std::time::Duration::from_secs(10));
        loop {
            interval.tick().await;
            let _ = sweep_timed_out_jobs(&jobs, &ledger, &queue, timeout_seconds).await;
            let _ = ledger.sweep_expired_reservations(Utc::now(), 50).await;
        }
    });
}

pub async fn sweep_timed_out_jobs(
    jobs: &Arc<RwLock<HashMap<String, JobRecord>>>,
    ledger: &Arc<dyn LedgerStore>,
    queue: &Arc<dyn JobQueue>,
    timeout_seconds: u64,
) -> usize {
    let now = Utc::now();
    let deadline = chrono::Duration::seconds(timeout_seconds as i64);
    let timed_out: Vec<(String, String)> = {
        let guard = jobs.read().await;
        guard
            .values()
            .filter(|job| !job.status.is_terminal() && now - job.updated_at > deadline)
            .map(|job| (job.job_id.clone(), job.ledger_entry_id.clone()))
            .collect()
    };

    let mut refunded_count = 0_usize;
    for (job_id, entry_id) in timed_out {
        let state = ledger
            .refund(&entry_id, "worker_timeout")
            .await
            .unwrap_or(LedgerState::Refunded);
        {
            let mut guard = jobs.write().await;
            if let Some(job) = guard.get_mut(&job_id) {
                if !job.status.is_terminal() {
                    job.status = JobStatus::Failed;
                    job.stage = "timeout".to_owned();
                    job.ledger_state = state;
                    job.error_code = Some("WORKER_TIMEOUT".to_owned());
                    job.updated_at = now;
                    refunded_count += 1;
                }
            }
        }
        let _ = queue.mark_cancelled(&job_id, 300).await;
        let _ = queue
            .publish_event(&JobEvent {
                job_id,
                event: "job.failed".to_owned(),
                stage: "timeout".to_owned(),
                percent: 0,
                ledger_state: Some(state),
                error_code: Some("WORKER_TIMEOUT".to_owned()),
                result: None,
                timestamp: now,
            })
            .await;
    }
    refunded_count
}

async fn apply_worker_event(
    jobs: &Arc<RwLock<HashMap<String, JobRecord>>>,
    assets: &Arc<RwLock<HashMap<String, AssetRecord>>>,
    ledger: &Arc<dyn LedgerStore>,
    queue: &Arc<dyn JobQueue>,
    event: &mut JobEvent,
) {
    let maybe_job = {
        let guard = jobs.read().await;
        guard.get(&event.job_id).map(|j| {
            (
                j.ledger_entry_id.clone(),
                j.status,
                j.owner_subject.clone(),
                j.expires_at,
            )
        })
    };
    let Some((entry_id, current_status, owner_subject, expires_at)) = maybe_job else {
        return;
    };
    if current_status.is_terminal() {
        return;
    }

    let (new_status, new_ledger_state) = match event.event.as_str() {
        "job.started" => (JobStatus::Started, LedgerState::Reserved),
        "job.progress" => (JobStatus::Progress, LedgerState::Reserved),
        "job.completed" => {
            if let Some(res) = &event.result {
                if let (Some(asset_id), Some(object_key)) = (
                    res.get("assetId").and_then(|v| v.as_str()),
                    res.get("objectKey").and_then(|v| v.as_str()),
                ) {
                    let mime_type = res
                        .get("mimeType")
                        .and_then(|v| v.as_str())
                        .unwrap_or("image/png")
                        .to_owned();
                    let sha256 = res
                        .get("sha256")
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .to_owned();
                    let width = res
                        .get("boundingBox")
                        .and_then(|b| b.get("width"))
                        .and_then(|v| v.as_u64())
                        .unwrap_or(0) as u32;
                    let height = res
                        .get("boundingBox")
                        .and_then(|b| b.get("height"))
                        .and_then(|v| v.as_u64())
                        .unwrap_or(0) as u32;

                    assets.write().await.insert(
                        asset_id.to_owned(),
                        AssetRecord {
                            id: asset_id.to_owned(),
                            owner_subject,
                            object_key: object_key.to_owned(),
                            proxy_asset_id: None,
                            mime_type,
                            width,
                            height,
                            sha256,
                            expires_at,
                        },
                    );
                }
            }
            let state = ledger
                .commit(&entry_id)
                .await
                .unwrap_or(LedgerState::Committed);
            (JobStatus::Completed, state)
        }
        "job.failed" => {
            let reason = event.error_code.as_deref().unwrap_or("worker_failed");
            let state = ledger
                .refund(&entry_id, reason)
                .await
                .unwrap_or(LedgerState::Refunded);
            (JobStatus::Failed, state)
        }
        "job.cancelled" => {
            let state = ledger
                .refund(&entry_id, "job_cancelled")
                .await
                .unwrap_or(LedgerState::Refunded);
            (JobStatus::Cancelled, state)
        }
        _ => return,
    };

    let now = Utc::now();
    event.ledger_state = Some(new_ledger_state);
    event.timestamp = now;

    {
        let mut guard = jobs.write().await;
        if let Some(job) = guard.get_mut(&event.job_id) {
            job.status = new_status;
            job.stage = event.stage.clone();
            job.percent = event.percent;
            job.ledger_state = new_ledger_state;
            job.updated_at = now;
            if let Some(err) = &event.error_code {
                job.error_code = Some(err.clone());
            }
            if let Some(res) = &event.result {
                job.result = Some(res.clone());
            }
        }
    }

    let _ = queue.publish_event(event).await;
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::{QueueLane, QuotaPeriod, TierName, TierPolicy, TiersConfig};
    use crate::domain::ledger::QuotaLedger;
    use crate::domain::models::Operation;

    fn local_tiers() -> TiersConfig {
        let mut tiers = HashMap::new();
        tiers.insert(
            "free".to_owned(),
            TierPolicy {
                quota_period: QuotaPeriod::Daily,
                quota_limit: 5,
                max_upload_bytes: 15_728_640,
                max_input_megapixels: 12,
                max_upscale_output_megapixels: 16,
                max_inpaint_mask_coverage_percent: 35,
                allowed_upscale_factors: vec![2, 4],
                max_concurrent_jobs: 2,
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
        TiersConfig {
            schema_version: "1.0".to_owned(),
            tiers,
        }
    }

    #[tokio::test]
    async fn timeout_sweeper_refunds_stuck_jobs() {
        let ledger: Arc<dyn LedgerStore> = Arc::new(QuotaLedger::new(local_tiers()));
        let queue: Arc<dyn JobQueue> = Arc::new(InMemoryQueue::default());
        let jobs = Arc::new(RwLock::new(HashMap::new()));

        let res = ledger
            .reserve(
                "u-timeout",
                TierName::Free,
                "idem-t",
                "job-t",
                Operation::RemoveBg,
                Utc::now() + chrono::Duration::minutes(30),
            )
            .await;
        assert!(res.is_ok());
        if let Ok(out) = res {
            let old_time = Utc::now() - chrono::Duration::seconds(300);
            jobs.write().await.insert(
                "job-t".to_owned(),
                JobRecord {
                    job_id: "job-t".to_owned(),
                    owner_subject: "u-timeout".to_owned(),
                    operation: Operation::RemoveBg,
                    status: JobStatus::Started,
                    stage: "birefnet_inference".to_owned(),
                    percent: 70,
                    queue_lane: QueueLane::Standard,
                    ledger_entry_id: out.entry.id,
                    ledger_state: LedgerState::Reserved,
                    error_code: None,
                    result: None,
                    created_at: old_time,
                    updated_at: old_time,
                    expires_at: Utc::now() + chrono::Duration::minutes(30),
                },
            );
        }

        let refunded = sweep_timed_out_jobs(&jobs, &ledger, &queue, 120).await;
        assert_eq!(refunded, 1);

        let snap = ledger.snapshot("u-timeout", TierName::Free).await;
        assert!(snap.is_ok());
        if let Ok(s) = snap {
            assert_eq!(s.reserved, 0);
            assert_eq!(s.remaining, 5);
        }
    }
}
