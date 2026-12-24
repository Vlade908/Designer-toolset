use std::collections::HashMap;
use std::net::SocketAddr;
use std::sync::Arc;

use axum::{
    body::Body,
    http::{header, Request, StatusCode},
};
use chrono::{Duration, Utc};
use http_body_util::BodyExt;
use serde_json::{json, Value};
use tokio::sync::Semaphore;
use tower::ServiceExt;
use uuid::Uuid;

use gdet_gateway::adapters::{
    billing::{sign_webhook_payload, BillingProvider, MockBillingProvider, MOCK_SIGNATURE_HEADER},
    db::PgStore,
    queue::{InMemoryQueue, JobQueue},
    storage::{InMemoryStorage, ObjectStorage},
};
use gdet_gateway::config::{
    AppConfig, CookieSameSite, QueueLane, QuotaPeriod, TierName, TierPolicy, TiersConfig,
};
use gdet_gateway::domain::ephemeral::InMemoryEphemeralStore;
use gdet_gateway::domain::ledger::LedgerStore;
use gdet_gateway::domain::models::{LedgerState, Operation};
use gdet_gateway::http::{build_router, AppState};

fn test_tiers(free_limit: u64, free_concurrency: u64) -> TiersConfig {
    let mut pro_prices = HashMap::new();
    pro_prices.insert("mock".to_owned(), "mock_price_pro_monthly".to_owned());
    pro_prices.insert("stripe".to_owned(), "price_stripe_pro_monthly".to_owned());

    let mut studio_prices = HashMap::new();
    studio_prices.insert("mock".to_owned(), "mock_price_studio_monthly".to_owned());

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
            provider_price_ids: pro_prices,
        },
    );
    tiers.insert(
        "studio".to_owned(),
        TierPolicy {
            quota_period: QuotaPeriod::Monthly,
            quota_limit: 2000,
            max_upload_bytes: 52_428_800,
            max_input_megapixels: 36,
            max_upscale_output_megapixels: 64,
            max_inpaint_mask_coverage_percent: 90,
            allowed_upscale_factors: vec![2, 4],
            max_concurrent_jobs: 5,
            queue_lane: QueueLane::Priority,
            allowed_execution_modes: vec!["server".to_owned()],
            local_web_gpu_enabled: false,
            batch_jobs_enabled: true,
            ownership_attestation_required_for_inpaint: true,
            monthly_price_cents: 2900,
            currency: "USD".to_owned(),
            provider_price_ids: studio_prices,
        },
    );

    TiersConfig {
        schema_version: "1.0".to_owned(),
        tiers,
    }
}

async fn connect_test_pg(tiers: TiersConfig) -> Option<PgStore> {
    let url = match std::env::var("TEST_DATABASE_URL") {
        Ok(u) if !u.trim().is_empty() => u,
        _ => {
            eprintln!("TEST_DATABASE_URL não definida; pulando teste de integração Postgres");
            return None;
        }
    };
    let pg = PgStore::connect(&url, 12, tiers)
        .await
        .expect("conectar ao Postgres de teste");
    pg.run_migrations()
        .await
        .expect("executar migrações SQL de teste");
    pg.sync_plans().await.expect("sincronizar planos de teste");
    Some(pg)
}

fn build_test_state(pg: PgStore, tiers: TiersConfig, webhook_secret: &str) -> AppState {
    let config = Arc::new(AppConfig {
        app_env: "staging".to_owned(),
        http_bind: SocketAddr::from(([127, 0, 0, 1], 0)),
        cors_allowed_origins: vec!["http://localhost:5173".to_owned()],
        tiers,
        db_backend: "postgres".to_owned(),
        database_url: String::new(),
        db_max_connections: 10,
        db_auto_migrate: true,
        billing_provider: "mock".to_owned(),
        billing_webhook_secret: webhook_secret.to_owned(),
        stripe_api_key: None,
        billing_success_url: "http://localhost:5173/?billing=success".to_owned(),
        billing_cancel_url: "http://localhost:5173/?billing=cancelled".to_owned(),
        session_signing_secret: "test_session_signing_secret_32bytes".to_owned(),
        session_ttl_seconds: 86_400,
        cookie_same_site: CookieSameSite::Lax,
        free_tier_paused: false,
        cloud_worker_enabled: true,
        storage_backend: "memory".to_owned(),
        s3_endpoint: String::new(),
        s3_bucket: String::new(),
        s3_region: "us-east-1".to_owned(),
        s3_access_key: String::new(),
        s3_secret_key: String::new(),
        asset_ttl_seconds: 1800,
        queue_backend: "memory".to_owned(),
        redis_url: String::new(),
        sse_replay_max_events: 50,
        job_timeout_seconds: 120,
        sanitizer_max_concurrency: 2,
        proxy_max_edge_desktop: 2048,
        proxy_max_edge_mobile: 1280,
    });

    let pg_arc = Arc::new(pg.clone());
    let storage: Arc<dyn ObjectStorage> = Arc::new(InMemoryStorage::default());
    let queue: Arc<dyn JobQueue> = Arc::new(InMemoryQueue::default());
    let billing_provider: Arc<dyn BillingProvider> =
        Arc::new(MockBillingProvider::new(webhook_secret.to_owned()));

    AppState {
        config,
        ledger: pg_arc.clone(),
        billing_store: pg_arc.clone(),
        session_store: pg_arc,
        billing_provider,
        db_health: Some(pg),
        storage,
        queue,
        ephemeral: Arc::new(InMemoryEphemeralStore::default()),
        sanitizer_semaphore: Arc::new(Semaphore::new(2)),
    }
}

async fn read_json(body: Body) -> Value {
    let bytes = body.collect().await.expect("ler body HTTP").to_bytes();
    serde_json::from_slice(&bytes).expect("parsear JSON HTTP")
}

#[tokio::test]
async fn pg_concurrent_reserve_enforces_exact_quota() {
    let Some(pg) = connect_test_pg(test_tiers(1, 5)).await else {
        return;
    };
    let ledger: Arc<dyn LedgerStore> = Arc::new(pg);
    let subject = format!("pg-race-{}", Uuid::now_v7());
    let expires_at = Utc::now() + Duration::minutes(30);

    let mut tasks = Vec::new();
    for i in 0..20 {
        let l = Arc::clone(&ledger);
        let subj = subject.clone();
        tasks.push(tokio::spawn(async move {
            l.reserve(
                &subj,
                TierName::Free,
                &format!("idem-{i}"),
                &format!("job-{}-{}", Uuid::now_v7(), i),
                Operation::RemoveBg,
                expires_at,
            )
            .await
        }));
    }

    let mut ok_count = 0_usize;
    let mut err_count = 0_usize;
    for t in tasks {
        match t.await.expect("join task") {
            Ok(_) => ok_count += 1,
            Err(_) => err_count += 1,
        }
    }

    assert_eq!(ok_count, 1);
    assert_eq!(err_count, 19);

    let snap = ledger
        .snapshot(&subject, TierName::Free)
        .await
        .expect("snapshot");
    assert_eq!(snap.reserved, 1);
    assert_eq!(snap.remaining, 0);
}

#[tokio::test]
async fn pg_concurrent_same_idempotency_key_no_double_debit() {
    let Some(pg) = connect_test_pg(test_tiers(5, 5)).await else {
        return;
    };
    let ledger: Arc<dyn LedgerStore> = Arc::new(pg);
    let subject = format!("pg-idem-{}", Uuid::now_v7());
    let expires_at = Utc::now() + Duration::minutes(30);

    let mut tasks = Vec::new();
    for i in 0..10 {
        let l = Arc::clone(&ledger);
        let subj = subject.clone();
        tasks.push(tokio::spawn(async move {
            l.reserve(
                &subj,
                TierName::Free,
                "same-key-concurrent",
                &format!("job-idem-{}-{i}", Uuid::now_v7()),
                Operation::Upscale,
                expires_at,
            )
            .await
        }));
    }

    let mut ids = Vec::new();
    for t in tasks {
        let out = t.await.expect("join task").expect("reserve idempotente");
        ids.push(out.entry.id);
    }

    let first_id = ids[0].clone();
    assert!(ids.iter().all(|id| id == &first_id));

    let snap = ledger
        .snapshot(&subject, TierName::Free)
        .await
        .expect("snapshot");
    assert_eq!(snap.reserved, 1);
    assert_eq!(snap.remaining, 4);
}

#[tokio::test]
async fn pg_commit_and_refund_idempotency_and_lockout() {
    let Some(pg) = connect_test_pg(test_tiers(5, 5)).await else {
        return;
    };
    let subject = format!("pg-state-{}", Uuid::now_v7());
    let expires_at = Utc::now() + Duration::minutes(30);

    let r1 = pg
        .reserve(
            &subject,
            TierName::Free,
            "idem-commit",
            &format!("job-c-{}", Uuid::now_v7()),
            Operation::RemoveBg,
            expires_at,
        )
        .await
        .expect("reserve 1");
    assert_eq!(pg.commit(&r1.entry.id).await.expect("commit"), LedgerState::Committed);
    assert_eq!(
        pg.refund(&r1.entry.id, "late_cancel")
            .await
            .expect("late refund"),
        LedgerState::Committed
    );

    let r2 = pg
        .reserve(
            &subject,
            TierName::Free,
            "idem-refund",
            &format!("job-r-{}", Uuid::now_v7()),
            Operation::Inpaint,
            expires_at,
        )
        .await
        .expect("reserve 2");
    assert_eq!(
        pg.refund(&r2.entry.id, "worker_oom")
            .await
            .expect("refund 1"),
        LedgerState::Refunded
    );
    assert_eq!(
        pg.refund(&r2.entry.id, "duplicate")
            .await
            .expect("refund 2"),
        LedgerState::Refunded
    );

    let snap = pg.snapshot(&subject, TierName::Free).await.expect("snapshot");
    assert_eq!(snap.used, 1);
    assert_eq!(snap.reserved, 0);
    assert_eq!(snap.remaining, 4);
}

#[tokio::test]
async fn pg_orphan_reservation_sweeper_recovers_after_restart() {
    let Some(pg) = connect_test_pg(test_tiers(3, 3)).await else {
        return;
    };
    let subject = format!("pg-orphan-{}", Uuid::now_v7());
    let orphan_job_id = format!("job-orphan-{}", Uuid::now_v7());
    let expired = Utc::now() - Duration::minutes(5);

    let r = pg
        .reserve(
            &subject,
            TierName::Free,
            "idem-orphan",
            &orphan_job_id,
            Operation::Upscale,
            expired,
        )
        .await
        .expect("reserve orphan");

    let refunded = pg
        .sweep_expired_reservations(Utc::now(), 50)
        .await
        .expect("sweep");
    assert!(refunded.contains(&orphan_job_id));

    let snap = pg.snapshot(&subject, TierName::Free).await.expect("snapshot");
    assert_eq!(snap.reserved, 0);
    assert_eq!(snap.remaining, 3);

    let history = pg.usage_history(&subject, 10, 0).await.expect("history");
    assert_eq!(history.len(), 1);
    assert_eq!(history[0].entry_id, r.entry.id);
    assert_eq!(history[0].state, LedgerState::Refunded);
    assert_eq!(
        history[0].refund_reason.as_deref(),
        Some("orphan_reservation_timeout")
    );
}

#[tokio::test]
async fn pg_http_billing_webhook_lifecycle_and_security() {
    let tiers = test_tiers(15, 2);
    let Some(pg) = connect_test_pg(tiers.clone()).await else {
        return;
    };
    let secret = "mock_webhook_secret_integration";
    let state = build_test_state(pg.clone(), tiers, secret);
    let app = build_router(state);

    // 1. Catálogo de planos público.
    let plans_resp = app
        .clone()
        .oneshot(
            Request::builder()
                .uri("/api/v1/billing/plans")
                .body(Body::empty())
                .expect("req"),
        )
        .await
        .expect("resp");
    assert_eq!(plans_resp.status(), StatusCode::OK);
    let plans_json = read_json(plans_resp.into_body()).await;
    assert_eq!(plans_json["provider"], "mock");
    assert_eq!(plans_json["plans"].as_array().map(Vec::len), Some(3));

    // 2. Cria sessão assinada HttpOnly.
    let email = format!("user-{}@example.test", Uuid::now_v7().simple());
    let sess_resp = app
        .clone()
        .oneshot(
            Request::builder()
                .method("POST")
                .uri("/api/v1/auth/session")
                .header(header::CONTENT_TYPE, "application/json")
                .body(Body::from(json!({ "email": email }).to_string()))
                .expect("req"),
        )
        .await
        .expect("resp");
    assert_eq!(sess_resp.status(), StatusCode::CREATED);
    let set_cookie = sess_resp
        .headers()
        .get(header::SET_COOKIE)
        .expect("Set-Cookie header")
        .to_str()
        .expect("cookie utf8")
        .to_owned();
    assert!(set_cookie.contains("HttpOnly"));
    let cookie_pair = set_cookie.split(';').next().expect("cookie pair").to_owned();
    let sess_json = read_json(sess_resp.into_body()).await;
    let subject = sess_json["subject"].as_str().expect("subject").to_owned();
    assert_eq!(sess_json["tier"], "free");

    // 3. Webhook com assinatura inválida -> 401.
    let event_id = format!("evt_{}", Uuid::now_v7().simple());
    let sub_id = format!("sub_{}", Uuid::now_v7().simple());
    let activate_body = json!({
        "eventId": event_id,
        "eventType": "subscription.activated",
        "subject": subject,
        "customerId": "cus_mock_1",
        "subscriptionId": sub_id,
        "tier": "pro"
    })
    .to_string();

    let bad_sig_resp = app
        .clone()
        .oneshot(
            Request::builder()
                .method("POST")
                .uri("/api/v1/billing/webhooks/mock")
                .header(header::CONTENT_TYPE, "application/json")
                .header(MOCK_SIGNATURE_HEADER, "t=1700000000,v1=deadbeef")
                .body(Body::from(activate_body.clone()))
                .expect("req"),
        )
        .await
        .expect("resp");
    assert_eq!(bad_sig_resp.status(), StatusCode::UNAUTHORIZED);

    // 4. Webhook com timestamp expirado -> 401.
    let old_sig = sign_webhook_payload(
        secret,
        Utc::now().timestamp() - 600,
        activate_body.as_bytes(),
    )
    .expect("sign");
    let expired_resp = app
        .clone()
        .oneshot(
            Request::builder()
                .method("POST")
                .uri("/api/v1/billing/webhooks/mock")
                .header(header::CONTENT_TYPE, "application/json")
                .header(MOCK_SIGNATURE_HEADER, old_sig)
                .body(Body::from(activate_body.clone()))
                .expect("req"),
        )
        .await
        .expect("resp");
    assert_eq!(expired_resp.status(), StatusCode::UNAUTHORIZED);

    // 5. Webhook assinado válido promove free -> pro (jobs:priority).
    let valid_sig = sign_webhook_payload(
        secret,
        Utc::now().timestamp(),
        activate_body.as_bytes(),
    )
    .expect("sign");
    let ok_resp = app
        .clone()
        .oneshot(
            Request::builder()
                .method("POST")
                .uri("/api/v1/billing/webhooks/mock")
                .header(header::CONTENT_TYPE, "application/json")
                .header(MOCK_SIGNATURE_HEADER, valid_sig.clone())
                .body(Body::from(activate_body.clone()))
                .expect("req"),
        )
        .await
        .expect("resp");
    assert_eq!(ok_resp.status(), StatusCode::OK);
    let ok_json = read_json(ok_resp.into_body()).await;
    assert_eq!(ok_json["status"], "processed");

    // Verifica entitlements refletindo pro / priority.
    let ent_pro = app
        .clone()
        .oneshot(
            Request::builder()
                .uri("/api/v1/entitlements/me")
                .header(header::COOKIE, &cookie_pair)
                .body(Body::empty())
                .expect("req"),
        )
        .await
        .expect("resp");
    assert_eq!(ent_pro.status(), StatusCode::OK);
    let ent_pro_json = read_json(ent_pro.into_body()).await;
    assert_eq!(ent_pro_json["tier"], "pro");
    assert_eq!(ent_pro_json["queueLane"], "priority");

    // 6. Reentrega idempotente do mesmo eventId.
    let dup_resp = app
        .clone()
        .oneshot(
            Request::builder()
                .method("POST")
                .uri("/api/v1/billing/webhooks/mock")
                .header(header::CONTENT_TYPE, "application/json")
                .header(MOCK_SIGNATURE_HEADER, valid_sig)
                .body(Body::from(activate_body))
                .expect("req"),
        )
        .await
        .expect("resp");
    assert_eq!(dup_resp.status(), StatusCode::OK);
    let dup_json = read_json(dup_resp.into_body()).await;
    assert_eq!(dup_json["status"], "duplicate_ignored");

    // 7. Cancelamento reverte pro -> free (jobs:standard).
    let cancel_body = json!({
        "eventId": format!("evt_{}", Uuid::now_v7().simple()),
        "eventType": "subscription.canceled",
        "subscriptionId": sub_id
    })
    .to_string();
    let cancel_sig =
        sign_webhook_payload(secret, Utc::now().timestamp(), cancel_body.as_bytes()).expect("sign");
    let cancel_resp = app
        .clone()
        .oneshot(
            Request::builder()
                .method("POST")
                .uri("/api/v1/billing/webhooks/mock")
                .header(header::CONTENT_TYPE, "application/json")
                .header(MOCK_SIGNATURE_HEADER, cancel_sig)
                .body(Body::from(cancel_body))
                .expect("req"),
        )
        .await
        .expect("resp");
    assert_eq!(cancel_resp.status(), StatusCode::OK);

    let ent_free = app
        .clone()
        .oneshot(
            Request::builder()
                .uri("/api/v1/entitlements/me")
                .header(header::COOKIE, &cookie_pair)
                .body(Body::empty())
                .expect("req"),
        )
        .await
        .expect("resp");
    let ent_free_json = read_json(ent_free.into_body()).await;
    assert_eq!(ent_free_json["tier"], "free");
    assert_eq!(ent_free_json["queueLane"], "standard");

    // 8. Histórico anti-IDOR: usuário A vê apenas suas entradas; usuário B não vê entradas de A.
    pg.reserve(
        &subject,
        TierName::Free,
        "idem-history-1",
        &format!("job-h-{}", Uuid::now_v7()),
        Operation::RemoveBg,
        Utc::now() + Duration::minutes(30),
    )
    .await
    .expect("reserve for history");

    let other_sess = app
        .clone()
        .oneshot(
            Request::builder()
                .method("POST")
                .uri("/api/v1/auth/session")
                .header(header::CONTENT_TYPE, "application/json")
                .body(Body::from("{}"))
                .expect("req"),
        )
        .await
        .expect("resp");
    let other_cookie = other_sess
        .headers()
        .get(header::SET_COOKIE)
        .expect("other cookie")
        .to_str()
        .expect("utf8")
        .split(';')
        .next()
        .expect("pair")
        .to_owned();

    let hist_a = read_json(
        app.clone()
            .oneshot(
                Request::builder()
                    .uri("/api/v1/usage/history")
                    .header(header::COOKIE, &cookie_pair)
                    .body(Body::empty())
                    .expect("req"),
            )
            .await
            .expect("resp")
            .into_body(),
    )
    .await;
    assert_eq!(hist_a["items"].as_array().map(Vec::len), Some(1));

    let hist_b = read_json(
        app.oneshot(
            Request::builder()
                .uri("/api/v1/usage/history")
                .header(header::COOKIE, &other_cookie)
                .body(Body::empty())
                .expect("req"),
        )
        .await
        .expect("resp")
        .into_body(),
    )
    .await;
    assert_eq!(hist_b["items"].as_array().map(Vec::len), Some(0));
}
