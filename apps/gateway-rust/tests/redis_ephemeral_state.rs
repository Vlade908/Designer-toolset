use chrono::{Duration, Utc};
use futures::StreamExt;
use uuid::Uuid;

use gdet_gateway::adapters::queue::{JobQueue, RedisStreamQueue};
use gdet_gateway::adapters::redis_state::RedisEphemeralStore;
use gdet_gateway::config::QueueLane;
use gdet_gateway::domain::ephemeral::{EphemeralStateStore, JobTransition};
use gdet_gateway::domain::models::{
    AssetRecord, JobEvent, JobRecord, JobStatus, LedgerState, Operation,
};

fn test_redis_url() -> Option<String> {
    std::env::var("TEST_REDIS_URL")
        .ok()
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty())
}

fn sample_asset(id: &str, expires_at: chrono::DateTime<Utc>) -> AssetRecord {
    AssetRecord {
        id: id.to_owned(),
        owner_subject: "replica-user-1".to_owned(),
        object_key: format!("assets/test/{id}.png"),
        proxy_asset_id: None,
        mime_type: "image/png".to_owned(),
        width: 1024,
        height: 768,
        sha256: "a".repeat(64),
        expires_at,
    }
}

fn sample_job(
    id: &str,
    updated_at: chrono::DateTime<Utc>,
    expires_at: chrono::DateTime<Utc>,
) -> JobRecord {
    JobRecord {
        job_id: id.to_owned(),
        owner_subject: "replica-user-1".to_owned(),
        operation: Operation::RemoveBg,
        status: JobStatus::Queued,
        stage: "queued".to_owned(),
        percent: 0,
        queue_lane: QueueLane::Standard,
        ledger_entry_id: format!("led-{id}"),
        ledger_state: LedgerState::Reserved,
        error_code: None,
        result: None,
        created_at: updated_at,
        updated_at,
        expires_at,
    }
}

#[tokio::test]
async fn redis_cross_replica_asset_job_visibility_and_delete() {
    let Some(url) = test_redis_url() else {
        return;
    };
    let replica_a = match RedisEphemeralStore::new(&url) {
        Ok(s) => s,
        Err(e) => {
            assert!(false, "falha ao criar replica A: {e:?}");
            return;
        }
    };
    let replica_b = match RedisEphemeralStore::new(&url) {
        Ok(s) => s,
        Err(e) => {
            assert!(false, "falha ao criar replica B: {e:?}");
            return;
        }
    };

    let now = Utc::now();
    let asset_id = format!("ast-{}", Uuid::now_v7().simple());
    let job_id = format!("job-{}", Uuid::now_v7().simple());

    assert!(replica_a
        .put_asset(sample_asset(&asset_id, now + Duration::minutes(5)))
        .await
        .is_ok());
    let fetched_asset = replica_b.get_asset(&asset_id).await.ok().flatten();
    assert_eq!(fetched_asset.as_ref().map(|a| a.id.as_str()), Some(asset_id.as_str()));

    let removed = replica_b.delete_asset(&asset_id).await.ok().flatten();
    assert!(removed.is_some());
    assert!(replica_a.get_asset(&asset_id).await.ok().flatten().is_none());

    assert!(replica_a
        .put_job(sample_job(&job_id, now, now + Duration::minutes(5)))
        .await
        .is_ok());
    let fetched_job = replica_b.get_job(&job_id).await.ok().flatten();
    assert_eq!(fetched_job.as_ref().map(|j| j.job_id.as_str()), Some(job_id.as_str()));
}

#[tokio::test]
async fn redis_ephemeral_ttl_expires_asset_automatically() {
    let Some(url) = test_redis_url() else {
        return;
    };
    let Ok(store) = RedisEphemeralStore::new(&url) else {
        assert!(false, "falha ao abrir Redis");
        return;
    };
    let now = Utc::now();
    let asset_id = format!("ttl-{}", Uuid::now_v7().simple());
    assert!(store
        .put_asset(sample_asset(&asset_id, now + Duration::seconds(2)))
        .await
        .is_ok());
    assert!(store.get_asset(&asset_id).await.ok().flatten().is_some());

    tokio::time::sleep(std::time::Duration::from_millis(2600)).await;
    assert!(store.get_asset(&asset_id).await.ok().flatten().is_none());
}

#[tokio::test]
async fn redis_concurrent_cas_allows_only_one_terminal_transition() {
    let Some(url) = test_redis_url() else {
        return;
    };
    let Ok(replica_a) = RedisEphemeralStore::new(&url) else {
        return;
    };
    let Ok(replica_b) = RedisEphemeralStore::new(&url) else {
        return;
    };

    let now = Utc::now();
    let job_id = format!("cas-{}", Uuid::now_v7().simple());
    assert!(replica_a
        .put_job(sample_job(&job_id, now, now + Duration::minutes(5)))
        .await
        .is_ok());

    let t_cancel = JobTransition {
        status: JobStatus::Cancelled,
        stage: "cancelled".to_owned(),
        percent: Some(0),
        ledger_state: LedgerState::Refunded,
        error_code: None,
        result: None,
        updated_at: now + Duration::seconds(1),
    };
    let t_complete = JobTransition {
        status: JobStatus::Completed,
        stage: "completed".to_owned(),
        percent: Some(100),
        ledger_state: LedgerState::Committed,
        error_code: None,
        result: None,
        updated_at: now + Duration::seconds(1),
    };

    let (r1, r2) = tokio::join!(
        replica_a.update_job_if_non_terminal(&job_id, t_cancel),
        replica_b.update_job_if_non_terminal(&job_id, t_complete),
    );
    let winners = usize::from(r1.ok().flatten().is_some()) + usize::from(r2.ok().flatten().is_some());
    assert_eq!(winners, 1);

    let final_job = replica_a.get_job(&job_id).await.ok().flatten();
    assert!(final_job.is_some_and(|j| j.status.is_terminal()));
}

#[tokio::test]
async fn redis_stale_active_jobs_excludes_completed() {
    let Some(url) = test_redis_url() else {
        return;
    };
    let Ok(store) = RedisEphemeralStore::new(&url) else {
        return;
    };
    let now = Utc::now();
    let stale_id = format!("stale-{}", Uuid::now_v7().simple());
    let done_id = format!("done-{}", Uuid::now_v7().simple());

    assert!(store
        .put_job(sample_job(
            &stale_id,
            now - Duration::seconds(300),
            now + Duration::minutes(10),
        ))
        .await
        .is_ok());
    assert!(store
        .put_job(sample_job(
            &done_id,
            now - Duration::seconds(300),
            now + Duration::minutes(10),
        ))
        .await
        .is_ok());
    let _ = store
        .update_job_if_non_terminal(
            &done_id,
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
        .await;

    let stale = store
        .list_stale_active_jobs(now - Duration::seconds(120), 100)
        .await
        .unwrap_or_default();
    assert!(stale.iter().any(|j| j.job_id == stale_id));
    assert!(!stale.iter().any(|j| j.job_id == done_id));
}

#[tokio::test]
async fn redis_cross_replica_sse_replay_and_live_tail() {
    let Some(url) = test_redis_url() else {
        return;
    };
    let Ok(replica_a) = RedisStreamQueue::new(&url, 50, 300) else {
        return;
    };
    let Ok(replica_b) = RedisStreamQueue::new(&url, 50, 300) else {
        return;
    };

    let job_id = format!("sse-{}", Uuid::now_v7().simple());
    let now = Utc::now();
    let first_id = replica_a
        .publish_event(&JobEvent {
            job_id: job_id.clone(),
            event: "job.queued".to_owned(),
            stage: "queued".to_owned(),
            percent: 0,
            ledger_state: Some(LedgerState::Reserved),
            error_code: None,
            result: None,
            timestamp: now,
        })
        .await;
    assert!(first_id.is_ok());
    let Ok(last_id) = first_id else { return };

    let Ok(mut stream) = replica_b.event_stream(&job_id, Some(&last_id)).await else {
        assert!(false, "falha ao abrir event_stream na replica B");
        return;
    };

    let publisher = tokio::spawn(async move {
        tokio::time::sleep(std::time::Duration::from_millis(120)).await;
        let _ = replica_a
            .publish_event(&JobEvent {
                job_id: job_id.clone(),
                event: "job.progress".to_owned(),
                stage: "running".to_owned(),
                percent: 50,
                ledger_state: Some(LedgerState::Reserved),
                error_code: None,
                result: None,
                timestamp: Utc::now(),
            })
            .await;
        let _ = replica_a
            .publish_event(&JobEvent {
                job_id,
                event: "job.completed".to_owned(),
                stage: "completed".to_owned(),
                percent: 100,
                ledger_state: Some(LedgerState::Committed),
                error_code: None,
                result: None,
                timestamp: Utc::now(),
            })
            .await;
    });

    let mut received = Vec::new();
    let collect = tokio::time::timeout(std::time::Duration::from_secs(5), async {
        while let Some(ev) = stream.next().await {
            received.push(ev.event.event);
        }
    })
    .await;
    let _ = publisher.await;

    assert!(collect.is_ok());
    assert_eq!(received, vec!["job.progress", "job.completed"]);
}
