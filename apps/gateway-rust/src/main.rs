use std::sync::Arc;

use tokio::sync::Semaphore;
use tracing_subscriber::{layer::SubscriberExt, util::SubscriberInitExt, EnvFilter};

use gdet_gateway::adapters::{
    billing::{BillingProvider, MockBillingProvider, StripeBillingProvider},
    db::PgStore,
    queue::{
        spawn_job_timeout_sweeper, spawn_worker_event_reconciler, InMemoryQueue, JobQueue,
        RedisStreamQueue,
    },
    redis_state::RedisEphemeralStore,
    storage::{InMemoryStorage, ObjectStorage, S3Storage},
};
use gdet_gateway::config::AppConfig;
use gdet_gateway::domain::billing::{
    BillingStore, InMemoryBillingStore, InMemorySessionStore, SessionStore,
};
use gdet_gateway::domain::ephemeral::{EphemeralStateStore, InMemoryEphemeralStore};
use gdet_gateway::domain::ledger::{LedgerStore, QuotaLedger};
use gdet_gateway::http::{build_router, AppState};

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let _ = dotenvy::dotenv();

    tracing_subscriber::registry()
        .with(EnvFilter::try_from_default_env().unwrap_or_else(|_| EnvFilter::new("info")))
        .with(tracing_subscriber::fmt::layer().json())
        .init();

    let config = Arc::new(AppConfig::from_env()?);
    config.validate_for_runtime()?;

    let (ledger, billing_store, session_store, db_health): (
        Arc<dyn LedgerStore>,
        Arc<dyn BillingStore>,
        Arc<dyn SessionStore>,
        Option<PgStore>,
    ) = if config.uses_postgres() {
        let pg = PgStore::connect(
            &config.database_url,
            config.db_max_connections,
            config.tiers.clone(),
        )
        .await?;
        if config.db_auto_migrate {
            pg.run_migrations().await?;
        }
        pg.sync_plans().await?;
        tracing::info!("PostgreSQL conectado, migrações e planos sincronizados");
        let pg_arc = Arc::new(pg.clone());
        (pg_arc.clone(), pg_arc.clone(), pg_arc, Some(pg))
    } else {
        tracing::warn!("DB_BACKEND=memory ativo — estado de cotas/sessões/billing não é durável");
        (
            Arc::new(QuotaLedger::new(config.tiers.clone())),
            Arc::new(InMemoryBillingStore::default()),
            Arc::new(InMemorySessionStore::default()),
            None,
        )
    };

    let billing_provider: Arc<dyn BillingProvider> =
        if config.billing_provider.eq_ignore_ascii_case("stripe") {
            Arc::new(StripeBillingProvider::new(
                config.billing_webhook_secret.clone(),
                config.stripe_api_key.clone(),
            )?)
        } else {
            Arc::new(MockBillingProvider::new(
                config.billing_webhook_secret.clone(),
            ))
        };

    let storage: Arc<dyn ObjectStorage> = if config.storage_backend.eq_ignore_ascii_case("memory") {
        Arc::new(InMemoryStorage::default())
    } else {
        Arc::new(S3Storage::new(
            config.s3_endpoint.clone(),
            config.s3_bucket.clone(),
            config.s3_region.clone(),
            config.s3_access_key.clone(),
            config.s3_secret_key.clone(),
        )?)
    };

    let (queue, ephemeral): (Arc<dyn JobQueue>, Arc<dyn EphemeralStateStore>) =
        if config.queue_backend.eq_ignore_ascii_case("memory") {
            let q: Arc<dyn JobQueue> = Arc::new(InMemoryQueue::default());
            let e: Arc<dyn EphemeralStateStore> = Arc::new(InMemoryEphemeralStore::default());
            spawn_job_timeout_sweeper(
                Arc::clone(&e),
                Arc::clone(&ledger),
                Arc::clone(&q),
                config.job_timeout_seconds,
            );
            (q, e)
        } else {
            let redis_queue = Arc::new(RedisStreamQueue::new(
                &config.redis_url,
                config.sse_replay_max_events,
                config.asset_ttl_seconds,
            )?);
            let q_dyn: Arc<dyn JobQueue> = redis_queue.clone();
            let e: Arc<dyn EphemeralStateStore> =
                Arc::new(RedisEphemeralStore::from_client(redis_queue.client().clone()));
            spawn_worker_event_reconciler(
                redis_queue.client().clone(),
                Arc::clone(&e),
                Arc::clone(&ledger),
                Arc::clone(&q_dyn),
            );
            spawn_job_timeout_sweeper(
                Arc::clone(&e),
                Arc::clone(&ledger),
                q_dyn.clone(),
                config.job_timeout_seconds,
            );
            (q_dyn, e)
        };

    let state = AppState {
        config: Arc::clone(&config),
        ledger,
        billing_store,
        session_store,
        billing_provider,
        db_health,
        storage,
        queue,
        ephemeral,
        sanitizer_semaphore: Arc::new(Semaphore::new(config.sanitizer_max_concurrency)),
    };

    let app = build_router(state);
    let listener = tokio::net::TcpListener::bind(config.http_bind).await?;
    tracing::info!(
        bind = %config.http_bind,
        env = %config.app_env,
        db_backend = %config.db_backend,
        billing_provider = %config.billing_provider,
        "gdet-gateway iniciado"
    );
    axum::serve(listener, app).await?;
    Ok(())
}
