use async_trait::async_trait;
use chrono::{DateTime, Utc};
use serde_json::json;
use sqlx::{postgres::PgPoolOptions, PgPool, Row};
use uuid::Uuid;

use crate::config::{QueueLane, TierName, TiersConfig};
use crate::domain::billing::{
    BillingStore, NewSession, SessionRecord, SessionStore, WebhookProcessOutcome,
};
use crate::domain::ledger::{period_window, LedgerEntry, LedgerStore, ReserveOutcome};
use crate::domain::models::{
    EffectiveSubscription, LedgerState, Operation, QuotaSnapshot, SubscriptionStatus,
    UsageHistoryItem, WebhookDomainEvent,
};
use crate::error::AppError;

#[derive(Clone)]
pub struct PgStore {
    pool: PgPool,
    tiers: TiersConfig,
}

impl PgStore {
    pub async fn connect(
        database_url: &str,
        max_connections: u32,
        tiers: TiersConfig,
    ) -> Result<Self, AppError> {
        let pool = PgPoolOptions::new()
            .max_connections(max_connections.max(1))
            .connect(database_url)
            .await
            .map_err(|err| AppError::unavailable(format!("falha ao conectar no Postgres: {err}")))?;
        Ok(Self { pool, tiers })
    }

    pub fn pool(&self) -> &PgPool {
        &self.pool
    }

    pub async fn run_migrations(&self) -> Result<(), AppError> {
        sqlx::migrate!("./migrations")
            .run(&self.pool)
            .await
            .map_err(|err| AppError::internal(format!("falha ao executar migrações SQL: {err}")))?;
        Ok(())
    }

    /// Sincroniza os limites/preços definidos em configuração externa (`tiers.*.json`) na tabela `plans`.
    pub async fn sync_plans(&self) -> Result<(), AppError> {
        for (tier_name, policy) in self.tiers.ordered_tiers() {
            let features = json!({
                "allowedExecutionModes": policy.allowed_execution_modes,
                "localWebGpuEnabled": policy.local_web_gpu_enabled,
                "batchJobsEnabled": policy.batch_jobs_enabled,
                "ownershipAttestationRequiredForInpaint": policy.ownership_attestation_required_for_inpaint,
            });
            let allowed_factors = serde_json::to_value(&policy.allowed_upscale_factors)
                .map_err(|err| AppError::internal(format!("falha serializar fatores: {err}")))?;
            let provider_prices = serde_json::to_value(&policy.provider_price_ids)
                .map_err(|err| AppError::internal(format!("falha serializar price IDs: {err}")))?;

            let max_upload_bytes = i64::try_from(policy.max_upload_bytes)
                .map_err(|_| AppError::internal("overflow em max_upload_bytes"))?;
            let max_input_mp = i32::try_from(policy.max_input_megapixels)
                .map_err(|_| AppError::internal("overflow em max_input_megapixels"))?;
            let max_out_mp = i32::try_from(policy.max_upscale_output_megapixels)
                .map_err(|_| AppError::internal("overflow em max_upscale_output_megapixels"))?;
            let max_cov = i16::from(policy.max_inpaint_mask_coverage_percent);
            let max_conc = i64::try_from(policy.max_concurrent_jobs)
                .map_err(|_| AppError::internal("overflow em max_concurrent_jobs"))?;
            let quota_limit = i64::try_from(policy.quota_limit)
                .map_err(|_| AppError::internal("overflow em quota_limit"))?;
            let price_cents = i32::try_from(policy.monthly_price_cents)
                .map_err(|_| AppError::internal("overflow em monthly_price_cents"))?;

            sqlx::query(
                r#"
                INSERT INTO plans (
                    tier, quota_period, quota_limit, max_upload_bytes, max_input_megapixels,
                    max_upscale_output_megapixels, max_inpaint_mask_coverage_percent,
                    allowed_upscale_factors, max_concurrent_jobs, queue_lane, features,
                    monthly_price_cents, currency, provider_price_ids, updated_at
                )
                VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, NOW())
                ON CONFLICT (tier) DO UPDATE SET
                    quota_period = EXCLUDED.quota_period,
                    quota_limit = EXCLUDED.quota_limit,
                    max_upload_bytes = EXCLUDED.max_upload_bytes,
                    max_input_megapixels = EXCLUDED.max_input_megapixels,
                    max_upscale_output_megapixels = EXCLUDED.max_upscale_output_megapixels,
                    max_inpaint_mask_coverage_percent = EXCLUDED.max_inpaint_mask_coverage_percent,
                    allowed_upscale_factors = EXCLUDED.allowed_upscale_factors,
                    max_concurrent_jobs = EXCLUDED.max_concurrent_jobs,
                    queue_lane = EXCLUDED.queue_lane,
                    features = EXCLUDED.features,
                    monthly_price_cents = EXCLUDED.monthly_price_cents,
                    currency = EXCLUDED.currency,
                    provider_price_ids = EXCLUDED.provider_price_ids,
                    updated_at = NOW()
                "#,
            )
            .bind(tier_name.as_str())
            .bind(policy.quota_period.as_str())
            .bind(quota_limit)
            .bind(max_upload_bytes)
            .bind(max_input_mp)
            .bind(max_out_mp)
            .bind(max_cov)
            .bind(allowed_factors)
            .bind(max_conc)
            .bind(policy.queue_lane.as_str())
            .bind(features)
            .bind(price_cents)
            .bind(&policy.currency)
            .bind(provider_prices)
            .execute(&self.pool)
            .await
            .map_err(|err| AppError::internal(format!("falha ao sincronizar plano: {err}")))?;
        }
        Ok(())
    }

    pub async fn health_check(&self) -> Result<(), AppError> {
        sqlx::query("SELECT 1")
            .execute(&self.pool)
            .await
            .map_err(|err| AppError::unavailable(format!("Postgres indisponível: {err}")))?;
        Ok(())
    }

    async fn fetch_entry_by_idempotency(
        &self,
        subject: &str,
        idempotency_key: &str,
    ) -> Result<Option<LedgerEntry>, AppError> {
        let row = sqlx::query(
            r#"
            SELECT id, job_id, subject, period_key, queue_lane, operation, state,
                   refund_reason, expires_at, created_at, updated_at
            FROM ledger_entries
            WHERE subject = $1 AND idempotency_key = $2
            "#,
        )
        .bind(subject)
        .bind(idempotency_key)
        .fetch_optional(&self.pool)
        .await
        .map_err(|err| AppError::internal(format!("falha ao consultar idempotência: {err}")))?;

        row.map(row_to_ledger_entry).transpose()
    }
}

fn row_to_ledger_entry(row: sqlx::postgres::PgRow) -> Result<LedgerEntry, AppError> {
    let id: Uuid = row
        .try_get("id")
        .map_err(|err| AppError::internal(format!("coluna id inválida: {err}")))?;
    let job_id: String = row
        .try_get("job_id")
        .map_err(|err| AppError::internal(format!("coluna job_id inválida: {err}")))?;
    let subject: String = row
        .try_get("subject")
        .map_err(|err| AppError::internal(format!("coluna subject inválida: {err}")))?;
    let period_key: String = row
        .try_get("period_key")
        .map_err(|err| AppError::internal(format!("coluna period_key inválida: {err}")))?;
    let lane_raw: String = row
        .try_get("queue_lane")
        .map_err(|err| AppError::internal(format!("coluna queue_lane inválida: {err}")))?;
    let op_raw: String = row
        .try_get("operation")
        .map_err(|err| AppError::internal(format!("coluna operation inválida: {err}")))?;
    let state_raw: String = row
        .try_get("state")
        .map_err(|err| AppError::internal(format!("coluna state inválida: {err}")))?;
    let refund_reason: Option<String> = row
        .try_get("refund_reason")
        .map_err(|err| AppError::internal(format!("coluna refund_reason inválida: {err}")))?;
    let expires_at: DateTime<Utc> = row
        .try_get("expires_at")
        .map_err(|err| AppError::internal(format!("coluna expires_at inválida: {err}")))?;
    let created_at: DateTime<Utc> = row
        .try_get("created_at")
        .map_err(|err| AppError::internal(format!("coluna created_at inválida: {err}")))?;
    let updated_at: DateTime<Utc> = row
        .try_get("updated_at")
        .map_err(|err| AppError::internal(format!("coluna updated_at inválida: {err}")))?;

    Ok(LedgerEntry {
        id: id.to_string(),
        job_id,
        subject,
        period_key,
        queue_lane: QueueLane::from_str_opt(&lane_raw).unwrap_or(QueueLane::Standard),
        operation: Operation::from_str_opt(&op_raw).unwrap_or(Operation::RemoveBg),
        state: LedgerState::from_str_opt(&state_raw).unwrap_or(LedgerState::Reserved),
        refund_reason,
        expires_at,
        created_at,
        updated_at,
    })
}

fn is_unique_violation(err: &sqlx::Error) -> bool {
    err.as_database_error()
        .and_then(|db_err| db_err.code())
        .is_some_and(|code| code == "23505")
}

#[async_trait]
impl LedgerStore for PgStore {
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

        if let Some(existing) = self
            .fetch_entry_by_idempotency(subject, idempotency_key)
            .await?
        {
            return Ok(ReserveOutcome {
                entry: existing,
                reused_idempotency: true,
            });
        }

        let mut tx = self
            .pool
            .begin()
            .await
            .map_err(|err| AppError::unavailable(format!("falha ao iniciar transação: {err}")))?;

        sqlx::query(
            r#"
            INSERT INTO quota_periods (subject, period_key, committed_count, reserved_count, updated_at)
            VALUES ($1, $2, 0, 0, NOW())
            ON CONFLICT (subject, period_key) DO NOTHING
            "#,
        )
        .bind(subject)
        .bind(&period_key)
        .execute(&mut *tx)
        .await
        .map_err(|err| AppError::internal(format!("falha ao inicializar quota_period: {err}")))?;

        let row = sqlx::query(
            r#"
            SELECT committed_count, reserved_count
            FROM quota_periods
            WHERE subject = $1 AND period_key = $2
            FOR UPDATE
            "#,
        )
        .bind(subject)
        .bind(&period_key)
        .fetch_one(&mut *tx)
        .await
        .map_err(|err| AppError::internal(format!("falha ao travar quota_period: {err}")))?;

        let committed_i64: i64 = row
            .try_get("committed_count")
            .map_err(|err| AppError::internal(format!("committed_count inválido: {err}")))?;
        let reserved_i64: i64 = row
            .try_get("reserved_count")
            .map_err(|err| AppError::internal(format!("reserved_count inválido: {err}")))?;
        let committed = u64::try_from(committed_i64.max(0)).unwrap_or(0);
        let reserved = u64::try_from(reserved_i64.max(0)).unwrap_or(0);

        if committed.saturating_add(reserved) >= policy.quota_limit {
            return Err(AppError::quota_exceeded(format!(
                "cota esgotada para o tier '{}'",
                tier.as_str()
            )));
        }
        if reserved >= policy.max_concurrent_jobs {
            return Err(AppError::quota_exceeded(format!(
                "limite de jobs simultâneos atingido para o tier '{}'",
                tier.as_str()
            )));
        }

        let entry_uuid = Uuid::now_v7();
        let insert_res = sqlx::query(
            r#"
            INSERT INTO ledger_entries (
                id, job_id, subject, tier, period_key, idempotency_key,
                operation, queue_lane, state, expires_at, created_at, updated_at
            )
            VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'reserved', $9, $10, $10)
            "#,
        )
        .bind(entry_uuid)
        .bind(job_id)
        .bind(subject)
        .bind(tier.as_str())
        .bind(&period_key)
        .bind(idempotency_key)
        .bind(operation.as_str())
        .bind(policy.queue_lane.as_str())
        .bind(expires_at)
        .bind(now)
        .execute(&mut *tx)
        .await;

        if let Err(err) = insert_res {
            if is_unique_violation(&err) {
                let _ = tx.rollback().await;
                if let Some(existing) = self
                    .fetch_entry_by_idempotency(subject, idempotency_key)
                    .await?
                {
                    return Ok(ReserveOutcome {
                        entry: existing,
                        reused_idempotency: true,
                    });
                }
            }
            return Err(AppError::internal(format!(
                "falha ao inserir ledger_entry: {err}"
            )));
        }

        sqlx::query(
            r#"
            UPDATE quota_periods
            SET reserved_count = reserved_count + 1, updated_at = NOW()
            WHERE subject = $1 AND period_key = $2
            "#,
        )
        .bind(subject)
        .bind(&period_key)
        .execute(&mut *tx)
        .await
        .map_err(|err| AppError::internal(format!("falha ao incrementar reserva: {err}")))?;

        tx.commit()
            .await
            .map_err(|err| AppError::internal(format!("falha ao commitar reserva: {err}")))?;

        Ok(ReserveOutcome {
            entry: LedgerEntry {
                id: entry_uuid.to_string(),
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
            },
            reused_idempotency: false,
        })
    }

    async fn commit(&self, entry_id: &str) -> Result<LedgerState, AppError> {
        let entry_uuid = Uuid::parse_str(entry_id).map_err(|_| {
            AppError::not_found(
                "LEDGER_NOT_FOUND",
                "errors.ledger.notFound",
                "entrada de ledger não encontrada",
            )
        })?;

        let mut tx = self
            .pool
            .begin()
            .await
            .map_err(|err| AppError::unavailable(format!("falha ao iniciar transação: {err}")))?;

        let row = sqlx::query(
            r#"
            SELECT subject, period_key, state
            FROM ledger_entries
            WHERE id = $1
            FOR UPDATE
            "#,
        )
        .bind(entry_uuid)
        .fetch_optional(&mut *tx)
        .await
        .map_err(|err| AppError::internal(format!("falha ao travar ledger_entry: {err}")))?
        .ok_or_else(|| {
            AppError::not_found(
                "LEDGER_NOT_FOUND",
                "errors.ledger.notFound",
                "entrada de ledger não encontrada",
            )
        })?;

        let state_raw: String = row
            .try_get("state")
            .map_err(|err| AppError::internal(format!("coluna state inválida: {err}")))?;
        let current = LedgerState::from_str_opt(&state_raw).unwrap_or(LedgerState::Reserved);
        if current != LedgerState::Reserved {
            tx.commit().await.ok();
            return Ok(current);
        }

        let subject: String = row
            .try_get("subject")
            .map_err(|err| AppError::internal(format!("coluna subject inválida: {err}")))?;
        let period_key: String = row
            .try_get("period_key")
            .map_err(|err| AppError::internal(format!("coluna period_key inválida: {err}")))?;

        sqlx::query(
            r#"
            UPDATE ledger_entries
            SET state = 'committed', updated_at = NOW()
            WHERE id = $1
            "#,
        )
        .bind(entry_uuid)
        .execute(&mut *tx)
        .await
        .map_err(|err| AppError::internal(format!("falha ao confirmar ledger_entry: {err}")))?;

        sqlx::query(
            r#"
            UPDATE quota_periods
            SET reserved_count = GREATEST(reserved_count - 1, 0),
                committed_count = committed_count + 1,
                updated_at = NOW()
            WHERE subject = $1 AND period_key = $2
            "#,
        )
        .bind(&subject)
        .bind(&period_key)
        .execute(&mut *tx)
        .await
        .map_err(|err| AppError::internal(format!("falha ao atualizar quota_period: {err}")))?;

        tx.commit()
            .await
            .map_err(|err| AppError::internal(format!("falha ao commitar confirmação: {err}")))?;
        Ok(LedgerState::Committed)
    }

    async fn refund(&self, entry_id: &str, reason: &str) -> Result<LedgerState, AppError> {
        let entry_uuid = Uuid::parse_str(entry_id).map_err(|_| {
            AppError::not_found(
                "LEDGER_NOT_FOUND",
                "errors.ledger.notFound",
                "entrada de ledger não encontrada",
            )
        })?;

        let mut tx = self
            .pool
            .begin()
            .await
            .map_err(|err| AppError::unavailable(format!("falha ao iniciar transação: {err}")))?;

        let row = sqlx::query(
            r#"
            SELECT subject, period_key, state
            FROM ledger_entries
            WHERE id = $1
            FOR UPDATE
            "#,
        )
        .bind(entry_uuid)
        .fetch_optional(&mut *tx)
        .await
        .map_err(|err| AppError::internal(format!("falha ao travar ledger_entry: {err}")))?
        .ok_or_else(|| {
            AppError::not_found(
                "LEDGER_NOT_FOUND",
                "errors.ledger.notFound",
                "entrada de ledger não encontrada",
            )
        })?;

        let state_raw: String = row
            .try_get("state")
            .map_err(|err| AppError::internal(format!("coluna state inválida: {err}")))?;
        let current = LedgerState::from_str_opt(&state_raw).unwrap_or(LedgerState::Reserved);
        if current != LedgerState::Reserved {
            tx.commit().await.ok();
            return Ok(current);
        }

        let subject: String = row
            .try_get("subject")
            .map_err(|err| AppError::internal(format!("coluna subject inválida: {err}")))?;
        let period_key: String = row
            .try_get("period_key")
            .map_err(|err| AppError::internal(format!("coluna period_key inválida: {err}")))?;

        sqlx::query(
            r#"
            UPDATE ledger_entries
            SET state = 'refunded', refund_reason = $2, updated_at = NOW()
            WHERE id = $1
            "#,
        )
        .bind(entry_uuid)
        .bind(reason)
        .execute(&mut *tx)
        .await
        .map_err(|err| AppError::internal(format!("falha ao estornar ledger_entry: {err}")))?;

        sqlx::query(
            r#"
            UPDATE quota_periods
            SET reserved_count = GREATEST(reserved_count - 1, 0),
                updated_at = NOW()
            WHERE subject = $1 AND period_key = $2
            "#,
        )
        .bind(&subject)
        .bind(&period_key)
        .execute(&mut *tx)
        .await
        .map_err(|err| AppError::internal(format!("falha ao atualizar quota_period: {err}")))?;

        tx.commit()
            .await
            .map_err(|err| AppError::internal(format!("falha ao commitar estorno: {err}")))?;
        Ok(LedgerState::Refunded)
    }

    async fn snapshot(&self, subject: &str, tier: TierName) -> Result<QuotaSnapshot, AppError> {
        let policy = self.tiers.policy(tier)?;
        let now = Utc::now();
        let (period_key, reset_at) = period_window(policy.quota_period, now);

        let row = sqlx::query(
            r#"
            SELECT committed_count, reserved_count
            FROM quota_periods
            WHERE subject = $1 AND period_key = $2
            "#,
        )
        .bind(subject)
        .bind(&period_key)
        .fetch_optional(&self.pool)
        .await
        .map_err(|err| AppError::internal(format!("falha ao consultar cota: {err}")))?;

        let (used, reserved) = match row {
            Some(r) => {
                let c: i64 = r.try_get("committed_count").unwrap_or(0);
                let res: i64 = r.try_get("reserved_count").unwrap_or(0);
                (
                    u64::try_from(c.max(0)).unwrap_or(0),
                    u64::try_from(res.max(0)).unwrap_or(0),
                )
            }
            None => (0, 0),
        };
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
        let safe_limit = limit.clamp(1, 100);
        let safe_offset = offset.max(0);
        let rows = sqlx::query(
            r#"
            SELECT id, job_id, operation, queue_lane, state, period_key,
                   refund_reason, created_at, updated_at
            FROM ledger_entries
            WHERE subject = $1
            ORDER BY created_at DESC
            LIMIT $2 OFFSET $3
            "#,
        )
        .bind(subject)
        .bind(safe_limit)
        .bind(safe_offset)
        .fetch_all(&self.pool)
        .await
        .map_err(|err| AppError::internal(format!("falha ao buscar histórico de uso: {err}")))?;

        let mut items = Vec::with_capacity(rows.len());
        for row in rows {
            let id: Uuid = row
                .try_get("id")
                .map_err(|err| AppError::internal(format!("coluna id inválida: {err}")))?;
            let lane_raw: String = row
                .try_get("queue_lane")
                .map_err(|err| AppError::internal(format!("coluna queue_lane inválida: {err}")))?;
            let state_raw: String = row
                .try_get("state")
                .map_err(|err| AppError::internal(format!("coluna state inválida: {err}")))?;

            items.push(UsageHistoryItem {
                entry_id: id.to_string(),
                job_id: row
                    .try_get("job_id")
                    .map_err(|err| AppError::internal(format!("coluna job_id inválida: {err}")))?,
                operation: row.try_get("operation").map_err(|err| {
                    AppError::internal(format!("coluna operation inválida: {err}"))
                })?,
                queue_lane: QueueLane::from_str_opt(&lane_raw).unwrap_or(QueueLane::Standard),
                state: LedgerState::from_str_opt(&state_raw).unwrap_or(LedgerState::Reserved),
                period_key: row.try_get("period_key").map_err(|err| {
                    AppError::internal(format!("coluna period_key inválida: {err}"))
                })?,
                refund_reason: row.try_get("refund_reason").map_err(|err| {
                    AppError::internal(format!("coluna refund_reason inválida: {err}"))
                })?,
                created_at: row.try_get("created_at").map_err(|err| {
                    AppError::internal(format!("coluna created_at inválida: {err}"))
                })?,
                updated_at: row.try_get("updated_at").map_err(|err| {
                    AppError::internal(format!("coluna updated_at inválida: {err}"))
                })?,
            });
        }
        Ok(items)
    }

    async fn sweep_expired_reservations(
        &self,
        now: DateTime<Utc>,
        limit: i64,
    ) -> Result<Vec<String>, AppError> {
        let safe_limit = limit.clamp(1, 200);
        let mut tx = self
            .pool
            .begin()
            .await
            .map_err(|err| AppError::unavailable(format!("falha ao iniciar sweeper: {err}")))?;

        let rows = sqlx::query(
            r#"
            SELECT id, job_id, subject, period_key
            FROM ledger_entries
            WHERE state = 'reserved' AND expires_at < $1
            ORDER BY expires_at ASC
            LIMIT $2
            FOR UPDATE SKIP LOCKED
            "#,
        )
        .bind(now)
        .bind(safe_limit)
        .fetch_all(&mut *tx)
        .await
        .map_err(|err| AppError::internal(format!("falha ao listar reservas órfãs: {err}")))?;

        let mut refunded_jobs = Vec::with_capacity(rows.len());
        for row in rows {
            let entry_id: Uuid = row
                .try_get("id")
                .map_err(|err| AppError::internal(format!("coluna id inválida: {err}")))?;
            let job_id: String = row
                .try_get("job_id")
                .map_err(|err| AppError::internal(format!("coluna job_id inválida: {err}")))?;
            let subject: String = row
                .try_get("subject")
                .map_err(|err| AppError::internal(format!("coluna subject inválida: {err}")))?;
            let period_key: String = row
                .try_get("period_key")
                .map_err(|err| AppError::internal(format!("coluna period_key inválida: {err}")))?;

            sqlx::query(
                r#"
                UPDATE ledger_entries
                SET state = 'refunded',
                    refund_reason = 'orphan_reservation_timeout',
                    updated_at = $2
                WHERE id = $1
                "#,
            )
            .bind(entry_id)
            .bind(now)
            .execute(&mut *tx)
            .await
            .map_err(|err| AppError::internal(format!("falha ao estornar reserva órfã: {err}")))?;

            sqlx::query(
                r#"
                UPDATE quota_periods
                SET reserved_count = GREATEST(reserved_count - 1, 0),
                    updated_at = $3
                WHERE subject = $1 AND period_key = $2
                "#,
            )
            .bind(&subject)
            .bind(&period_key)
            .bind(now)
            .execute(&mut *tx)
            .await
            .map_err(|err| AppError::internal(format!("falha ao liberar quota_period: {err}")))?;

            refunded_jobs.push(job_id);
        }

        tx.commit()
            .await
            .map_err(|err| AppError::internal(format!("falha ao commitar sweeper: {err}")))?;
        Ok(refunded_jobs)
    }
}

#[async_trait]
impl SessionStore for PgStore {
    async fn create_session(&self, input: NewSession) -> Result<SessionRecord, AppError> {
        let user_id = if input.subject_type == "authenticated_account" || input.email.is_some() {
            let id_str = self
                .ensure_user(
                    &input.subject,
                    input.email.as_deref(),
                    input.display_name.as_deref(),
                )
                .await?;
            Uuid::parse_str(&id_str).ok()
        } else {
            None
        };

        let session_id = Uuid::now_v7();
        sqlx::query(
            r#"
            INSERT INTO user_sessions (id, subject, user_id, token_hash, subject_type, expires_at)
            VALUES ($1, $2, $3, $4, $5, $6)
            "#,
        )
        .bind(session_id)
        .bind(&input.subject)
        .bind(user_id)
        .bind(&input.token_hash)
        .bind(&input.subject_type)
        .bind(input.expires_at)
        .execute(&self.pool)
        .await
        .map_err(|err| AppError::internal(format!("falha ao persistir sessão: {err}")))?;

        Ok(SessionRecord {
            id: session_id.to_string(),
            subject: input.subject,
            user_id: user_id.map(|id| id.to_string()),
            subject_type: input.subject_type,
            expires_at: input.expires_at,
        })
    }

    async fn find_valid_session_by_token_hash(
        &self,
        token_hash: &str,
        now: DateTime<Utc>,
    ) -> Result<Option<SessionRecord>, AppError> {
        let row = sqlx::query(
            r#"
            SELECT id, subject, user_id, subject_type, expires_at
            FROM user_sessions
            WHERE token_hash = $1 AND revoked_at IS NULL AND expires_at > $2
            "#,
        )
        .bind(token_hash)
        .bind(now)
        .fetch_optional(&self.pool)
        .await
        .map_err(|err| AppError::internal(format!("falha ao buscar sessão: {err}")))?;

        let Some(r) = row else {
            return Ok(None);
        };
        let id: Uuid = r
            .try_get("id")
            .map_err(|err| AppError::internal(format!("coluna id inválida: {err}")))?;
        let user_id: Option<Uuid> = r
            .try_get("user_id")
            .map_err(|err| AppError::internal(format!("coluna user_id inválida: {err}")))?;

        Ok(Some(SessionRecord {
            id: id.to_string(),
            subject: r
                .try_get("subject")
                .map_err(|err| AppError::internal(format!("coluna subject inválida: {err}")))?,
            user_id: user_id.map(|u| u.to_string()),
            subject_type: r.try_get("subject_type").map_err(|err| {
                AppError::internal(format!("coluna subject_type inválida: {err}"))
            })?,
            expires_at: r
                .try_get("expires_at")
                .map_err(|err| AppError::internal(format!("coluna expires_at inválida: {err}")))?,
        }))
    }

    async fn revoke_session(&self, token_hash: &str) -> Result<(), AppError> {
        sqlx::query(
            r#"
            UPDATE user_sessions
            SET revoked_at = NOW()
            WHERE token_hash = $1 AND revoked_at IS NULL
            "#,
        )
        .bind(token_hash)
        .execute(&self.pool)
        .await
        .map_err(|err| AppError::internal(format!("falha ao revogar sessão: {err}")))?;
        Ok(())
    }
}

#[async_trait]
impl BillingStore for PgStore {
    async fn ensure_user(
        &self,
        subject: &str,
        email: Option<&str>,
        display_name: Option<&str>,
    ) -> Result<String, AppError> {
        let user_uuid = Uuid::now_v7();
        let row = sqlx::query(
            r#"
            INSERT INTO users (id, subject, email, display_name, status, created_at, updated_at)
            VALUES ($1, $2, $3, $4, 'active', NOW(), NOW())
            ON CONFLICT (subject) DO UPDATE SET
                email = COALESCE(EXCLUDED.email, users.email),
                display_name = COALESCE(EXCLUDED.display_name, users.display_name),
                updated_at = NOW()
            RETURNING id
            "#,
        )
        .bind(user_uuid)
        .bind(subject)
        .bind(email)
        .bind(display_name)
        .fetch_one(&self.pool)
        .await
        .map_err(|err| AppError::internal(format!("falha ao upsert usuário: {err}")))?;

        let id: Uuid = row
            .try_get("id")
            .map_err(|err| AppError::internal(format!("coluna id inválida: {err}")))?;
        Ok(id.to_string())
    }

    async fn resolve_effective_tier(&self, subject: &str) -> Result<TierName, AppError> {
        let rows = sqlx::query(
            r#"
            SELECT s.tier
            FROM subscriptions s
            INNER JOIN users u ON u.id = s.user_id
            WHERE u.subject = $1
              AND s.status IN ('active', 'trialing')
              AND (s.current_period_end IS NULL OR s.current_period_end > NOW())
            "#,
        )
        .bind(subject)
        .fetch_all(&self.pool)
        .await
        .map_err(|err| AppError::internal(format!("falha ao resolver tier efetivo: {err}")))?;

        let mut best = TierName::Free;
        for row in rows {
            let tier_raw: String = row.try_get("tier").unwrap_or_default();
            if let Some(tier) = TierName::from_str_opt(&tier_raw) {
                if tier > best {
                    best = tier;
                }
            }
        }
        Ok(best)
    }

    async fn get_active_subscription(
        &self,
        subject: &str,
    ) -> Result<Option<EffectiveSubscription>, AppError> {
        let row = sqlx::query(
            r#"
            SELECT s.provider, s.provider_customer_id, s.provider_subscription_id,
                   s.tier, s.status, s.current_period_end, s.cancel_at_period_end
            FROM subscriptions s
            INNER JOIN users u ON u.id = s.user_id
            WHERE u.subject = $1
              AND s.status IN ('active', 'trialing')
            ORDER BY s.updated_at DESC
            LIMIT 1
            "#,
        )
        .bind(subject)
        .fetch_optional(&self.pool)
        .await
        .map_err(|err| AppError::internal(format!("falha ao buscar assinatura: {err}")))?;

        let Some(r) = row else {
            return Ok(None);
        };
        let tier_raw: String = r
            .try_get("tier")
            .map_err(|err| AppError::internal(format!("coluna tier inválida: {err}")))?;
        let status_raw: String = r
            .try_get("status")
            .map_err(|err| AppError::internal(format!("coluna status inválida: {err}")))?;
        Ok(Some(EffectiveSubscription {
            provider: r
                .try_get("provider")
                .map_err(|err| AppError::internal(format!("coluna provider inválida: {err}")))?,
            provider_customer_id: r.try_get("provider_customer_id").map_err(|err| {
                AppError::internal(format!("coluna provider_customer_id inválida: {err}"))
            })?,
            provider_subscription_id: r.try_get("provider_subscription_id").map_err(|err| {
                AppError::internal(format!("coluna provider_subscription_id inválida: {err}"))
            })?,
            tier: TierName::from_str_opt(&tier_raw).unwrap_or(TierName::Free),
            status: SubscriptionStatus::from_str_opt(&status_raw)
                .unwrap_or(SubscriptionStatus::Incomplete),
            current_period_end: r.try_get("current_period_end").map_err(|err| {
                AppError::internal(format!("coluna current_period_end inválida: {err}"))
            })?,
            cancel_at_period_end: r.try_get("cancel_at_period_end").map_err(|err| {
                AppError::internal(format!("coluna cancel_at_period_end inválida: {err}"))
            })?,
        }))
    }

    async fn process_webhook_event(
        &self,
        provider: &str,
        event: &WebhookDomainEvent,
        payload_sha256: &str,
    ) -> Result<WebhookProcessOutcome, AppError> {
        let mut tx = self
            .pool
            .begin()
            .await
            .map_err(|err| AppError::unavailable(format!("falha ao iniciar transação: {err}")))?;

        let webhook_row_id = Uuid::now_v7();
        let inserted = sqlx::query(
            r#"
            INSERT INTO billing_webhook_events (
                id, provider, provider_event_id, event_type, payload_sha256, status, received_at
            )
            VALUES ($1, $2, $3, $4, $5, 'received', NOW())
            ON CONFLICT (provider, provider_event_id) DO NOTHING
            RETURNING id
            "#,
        )
        .bind(webhook_row_id)
        .bind(provider)
        .bind(&event.provider_event_id)
        .bind(&event.event_type)
        .bind(payload_sha256)
        .fetch_optional(&mut *tx)
        .await
        .map_err(|err| AppError::internal(format!("falha ao registrar webhook: {err}")))?;

        if inserted.is_none() {
            tx.commit().await.ok();
            return Ok(WebhookProcessOutcome::Duplicate);
        }

        let outcome = if !event.actionable {
            WebhookProcessOutcome::Ignored
        } else if let (Some(sub_id), Some(status)) =
            (&event.provider_subscription_id, event.status)
        {
            // Resolve user_id por subject (novo ou existente) ou pela assinatura existente.
            let existing_user_row = sqlx::query(
                r#"
                SELECT user_id, tier
                FROM subscriptions
                WHERE provider_subscription_id = $1
                "#,
            )
            .bind(sub_id)
            .fetch_optional(&mut *tx)
            .await
            .map_err(|err| AppError::internal(format!("falha ao consultar assinatura: {err}")))?;

            let (user_id_opt, existing_tier) = match existing_user_row {
                Some(r) => {
                    let uid: Uuid = r.try_get("user_id").map_err(|err| {
                        AppError::internal(format!("coluna user_id inválida: {err}"))
                    })?;
                    let tr: String = r.try_get("tier").unwrap_or_default();
                    (Some(uid), TierName::from_str_opt(&tr))
                }
                None => (None, None),
            };

            let resolved_user_id = if let Some(subject) = &event.subject {
                let candidate_uid = Uuid::now_v7();
                let urow = sqlx::query(
                    r#"
                    INSERT INTO users (id, subject, email, status, created_at, updated_at)
                    VALUES ($1, $2, $3, 'active', NOW(), NOW())
                    ON CONFLICT (subject) DO UPDATE SET
                        email = COALESCE(EXCLUDED.email, users.email),
                        updated_at = NOW()
                    RETURNING id
                    "#,
                )
                .bind(candidate_uid)
                .bind(subject)
                .bind(event.email.as_deref())
                .fetch_one(&mut *tx)
                .await
                .map_err(|err| AppError::internal(format!("falha ao upsert usuário: {err}")))?;
                let uid: Uuid = urow
                    .try_get("id")
                    .map_err(|err| AppError::internal(format!("coluna id inválida: {err}")))?;
                Some(uid)
            } else {
                user_id_opt
            };

            if let Some(user_id) = resolved_user_id {
                let tier = event.tier.or(existing_tier).unwrap_or(TierName::Free);
                let sub_uuid = Uuid::now_v7();
                sqlx::query(
                    r#"
                    INSERT INTO subscriptions (
                        id, user_id, provider, provider_customer_id, provider_subscription_id,
                        tier, status, current_period_start, current_period_end,
                        cancel_at_period_end, created_at, updated_at
                    )
                    VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, NOW(), NOW())
                    ON CONFLICT (provider_subscription_id) DO UPDATE SET
                        provider_customer_id = COALESCE(EXCLUDED.provider_customer_id, subscriptions.provider_customer_id),
                        tier = COALESCE($6, subscriptions.tier),
                        status = EXCLUDED.status,
                        current_period_start = COALESCE(EXCLUDED.current_period_start, subscriptions.current_period_start),
                        current_period_end = COALESCE(EXCLUDED.current_period_end, subscriptions.current_period_end),
                        cancel_at_period_end = EXCLUDED.cancel_at_period_end,
                        updated_at = NOW()
                    "#,
                )
                .bind(sub_uuid)
                .bind(user_id)
                .bind(provider)
                .bind(event.provider_customer_id.as_deref())
                .bind(sub_id)
                .bind(tier.as_str())
                .bind(status.as_str())
                .bind(event.current_period_start)
                .bind(event.current_period_end)
                .bind(event.cancel_at_period_end)
                .execute(&mut *tx)
                .await
                .map_err(|err| {
                    AppError::internal(format!("falha ao upsert assinatura: {err}"))
                })?;

                WebhookProcessOutcome::Processed
            } else {
                WebhookProcessOutcome::Ignored
            }
        } else {
            WebhookProcessOutcome::Ignored
        };

        let status_label = match outcome {
            WebhookProcessOutcome::Processed => "processed",
            WebhookProcessOutcome::Ignored | WebhookProcessOutcome::Duplicate => "ignored",
        };
        sqlx::query(
            r#"
            UPDATE billing_webhook_events
            SET status = $2, processed_at = NOW()
            WHERE id = $1
            "#,
        )
        .bind(webhook_row_id)
        .bind(status_label)
        .execute(&mut *tx)
        .await
        .map_err(|err| AppError::internal(format!("falha ao finalizar webhook: {err}")))?;

        tx.commit()
            .await
            .map_err(|err| AppError::internal(format!("falha ao commitar webhook: {err}")))?;
        Ok(outcome)
    }
}
