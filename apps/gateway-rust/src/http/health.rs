use axum::{extract::State, http::StatusCode, Json};
use serde::Serialize;

use crate::http::AppState;

#[derive(Serialize)]
pub struct HealthResponse {
    status: &'static str,
}

#[derive(Serialize)]
pub struct ReadyResponse {
    status: &'static str,
    redis: &'static str,
    storage: &'static str,
    database: &'static str,
}

pub async fn healthz() -> Json<HealthResponse> {
    Json(HealthResponse { status: "ok" })
}

pub async fn readyz(State(state): State<AppState>) -> (StatusCode, Json<ReadyResponse>) {
    let redis_ok = state.queue.health_check().await.is_ok();
    let storage_ok = state.storage.health_check().await.is_ok();
    let (db_ok, db_label) = match &state.db_health {
        Some(pg) => {
            if pg.health_check().await.is_ok() {
                (true, "ok")
            } else {
                (false, "unavailable")
            }
        }
        None => (true, "memory"),
    };

    let all_ok = redis_ok && storage_ok && db_ok;
    let status_code = if all_ok {
        StatusCode::OK
    } else {
        StatusCode::SERVICE_UNAVAILABLE
    };

    (
        status_code,
        Json(ReadyResponse {
            status: if all_ok { "ready" } else { "degraded" },
            redis: if redis_ok { "ok" } else { "unavailable" },
            storage: if storage_ok { "ok" } else { "unavailable" },
            database: db_label,
        }),
    )
}
