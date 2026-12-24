use std::{collections::HashMap, fs, net::SocketAddr, path::Path};

use serde::{Deserialize, Serialize};

use crate::error::AppError;

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TierName {
    Free,
    Pro,
    Studio,
}

impl TierName {
    pub fn from_header(raw: &str) -> Option<Self> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "free" => Some(Self::Free),
            "pro" => Some(Self::Pro),
            "studio" => Some(Self::Studio),
            _ => None,
        }
    }

    pub fn from_str_opt(raw: &str) -> Option<Self> {
        Self::from_header(raw)
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Free => "free",
            Self::Pro => "pro",
            Self::Studio => "studio",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum QuotaPeriod {
    Daily,
    Monthly,
}

impl QuotaPeriod {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Daily => "daily",
            Self::Monthly => "monthly",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum QueueLane {
    Priority,
    Standard,
}

impl QueueLane {
    pub fn stream_key(self) -> &'static str {
        match self {
            Self::Priority => "jobs:priority",
            Self::Standard => "jobs:standard",
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Priority => "priority",
            Self::Standard => "standard",
        }
    }

    pub fn from_str_opt(raw: &str) -> Option<Self> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "priority" => Some(Self::Priority),
            "standard" => Some(Self::Standard),
            _ => None,
        }
    }
}

fn default_max_inpaint_coverage() -> u8 {
    35
}

fn default_currency() -> String {
    "USD".to_owned()
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TierPolicy {
    pub quota_period: QuotaPeriod,
    pub quota_limit: u64,
    pub max_upload_bytes: usize,
    pub max_input_megapixels: u32,
    pub max_upscale_output_megapixels: u32,
    #[serde(default = "default_max_inpaint_coverage")]
    pub max_inpaint_mask_coverage_percent: u8,
    pub allowed_upscale_factors: Vec<u8>,
    pub max_concurrent_jobs: u64,
    pub queue_lane: QueueLane,
    pub allowed_execution_modes: Vec<String>,
    pub local_web_gpu_enabled: bool,
    pub batch_jobs_enabled: bool,
    pub ownership_attestation_required_for_inpaint: bool,
    #[serde(default)]
    pub monthly_price_cents: u32,
    #[serde(default = "default_currency")]
    pub currency: String,
    #[serde(default)]
    pub provider_price_ids: HashMap<String, String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TiersConfig {
    pub schema_version: String,
    pub tiers: HashMap<String, TierPolicy>,
}

impl TiersConfig {
    pub fn load_from_path(path: &Path) -> Result<Self, AppError> {
        let content = fs::read_to_string(path)
            .map_err(|err| AppError::internal(format!("falha ao ler config de tiers: {err}")))?;
        let parsed: Self = serde_json::from_str(&content)
            .map_err(|err| AppError::internal(format!("JSON inválido em tiers config: {err}")))?;
        if !parsed.tiers.contains_key("free") {
            return Err(AppError::internal("tiers config precisa definir 'free'"));
        }
        Ok(parsed)
    }

    pub fn policy(&self, tier: TierName) -> Result<&TierPolicy, AppError> {
        self.tiers
            .get(tier.as_str())
            .ok_or_else(|| AppError::internal(format!("tier '{}' não configurado", tier.as_str())))
    }

    pub fn tier_for_provider_price(&self, provider: &str, price_id: &str) -> Option<TierName> {
        for (tier_key, policy) in &self.tiers {
            if let Some(configured) = policy.provider_price_ids.get(provider) {
                if configured == price_id {
                    return TierName::from_str_opt(tier_key);
                }
            }
        }
        None
    }

    pub fn ordered_tiers(&self) -> Vec<(TierName, &TierPolicy)> {
        let order = [TierName::Free, TierName::Pro, TierName::Studio];
        order
            .into_iter()
            .filter_map(|t| self.tiers.get(t.as_str()).map(|p| (t, p)))
            .collect()
    }
}

pub const DEFAULT_SESSION_SIGNING_SECRET: &str = "dev_local_session_secret_change_me";
pub const DEFAULT_BILLING_WEBHOOK_SECRET: &str = "dev_local_webhook_secret_change_me";
pub const DEFAULT_S3_DEV_CREDENTIAL: &str = "minioadmin";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CookieSameSite {
    Lax,
    None,
}

impl CookieSameSite {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Lax => "Lax",
            Self::None => "None",
        }
    }

    pub fn parse(raw: &str) -> Result<Self, AppError> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "lax" => Ok(Self::Lax),
            "none" => Ok(Self::None),
            _ => Err(AppError::internal(
                "COOKIE_SAME_SITE inválido (valores aceitos: Lax, None)",
            )),
        }
    }
}

#[derive(Debug, Clone)]
pub struct AppConfig {
    pub app_env: String,
    pub http_bind: SocketAddr,
    pub cors_allowed_origins: Vec<String>,
    pub tiers: TiersConfig,
    pub db_backend: String,
    pub database_url: String,
    pub db_max_connections: u32,
    pub db_auto_migrate: bool,
    pub billing_provider: String,
    pub billing_webhook_secret: String,
    pub stripe_api_key: Option<String>,
    pub billing_success_url: String,
    pub billing_cancel_url: String,
    pub session_signing_secret: String,
    pub session_ttl_seconds: u64,
    pub cookie_same_site: CookieSameSite,
    pub free_tier_paused: bool,
    pub cloud_worker_enabled: bool,
    pub storage_backend: String,
    pub s3_endpoint: String,
    pub s3_bucket: String,
    pub s3_region: String,
    pub s3_access_key: String,
    pub s3_secret_key: String,
    pub asset_ttl_seconds: u64,
    pub queue_backend: String,
    pub redis_url: String,
    pub sse_replay_max_events: usize,
    pub job_timeout_seconds: u64,
    pub sanitizer_max_concurrency: usize,
    pub proxy_max_edge_desktop: u32,
    pub proxy_max_edge_mobile: u32,
}

impl AppConfig {
    pub fn from_env() -> Result<Self, AppError> {
        let app_env = env_or("APP_ENV", "local");
        let bind_raw = env_or("HTTP_BIND", "0.0.0.0:8080");
        let http_bind: SocketAddr = bind_raw
            .parse()
            .map_err(|err| AppError::internal(format!("HTTP_BIND inválido: {err}")))?;

        let cors_raw = env_or("CORS_ALLOWED_ORIGINS", "http://localhost:5173");
        let cors_allowed_origins = cors_raw
            .split(',')
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToOwned::to_owned)
            .collect();

        let tiers_path = env_or("TIERS_CONFIG_PATH", "infra/config/tiers.local.json");
        let tiers = TiersConfig::load_from_path(Path::new(&tiers_path))?;

        let stripe_api_key = std::env::var("STRIPE_API_KEY")
            .ok()
            .map(|v| v.trim().to_owned())
            .filter(|v| !v.is_empty());

        Ok(Self {
            app_env,
            http_bind,
            cors_allowed_origins,
            tiers,
            db_backend: env_or("DB_BACKEND", "postgres"),
            database_url: env_or(
                "DATABASE_URL",
                "postgres://gdet:gdet_local_dev@localhost:5432/gdet",
            ),
            db_max_connections: parse_env("DB_MAX_CONNECTIONS", 10_u32)?,
            db_auto_migrate: parse_bool_env("DB_AUTO_MIGRATE", true)?,
            billing_provider: env_or("BILLING_PROVIDER", "mock"),
            billing_webhook_secret: env_or(
                "BILLING_WEBHOOK_SECRET",
                DEFAULT_BILLING_WEBHOOK_SECRET,
            ),
            stripe_api_key,
            billing_success_url: env_or(
                "BILLING_SUCCESS_URL",
                "http://localhost:5173/?billing=success",
            ),
            billing_cancel_url: env_or(
                "BILLING_CANCEL_URL",
                "http://localhost:5173/?billing=cancelled",
            ),
            session_signing_secret: env_or(
                "SESSION_SIGNING_SECRET",
                DEFAULT_SESSION_SIGNING_SECRET,
            ),
            session_ttl_seconds: parse_env("SESSION_TTL_SECONDS", 2_592_000_u64)?,
            cookie_same_site: CookieSameSite::parse(&env_or("COOKIE_SAME_SITE", "Lax"))?,
            free_tier_paused: parse_bool_env("FREE_TIER_PAUSED", false)?,
            cloud_worker_enabled: parse_bool_env("CLOUD_WORKER_ENABLED", true)?,
            storage_backend: env_or("STORAGE_BACKEND", "s3"),
            s3_endpoint: env_or("S3_ENDPOINT", "http://localhost:9000"),
            s3_bucket: env_or("S3_BUCKET", "gdet-ephemeral"),
            s3_region: env_or("S3_REGION", "us-east-1"),
            s3_access_key: env_or("S3_ACCESS_KEY", DEFAULT_S3_DEV_CREDENTIAL),
            s3_secret_key: env_or("S3_SECRET_KEY", DEFAULT_S3_DEV_CREDENTIAL),
            asset_ttl_seconds: parse_env("ASSET_TTL_SECONDS", 1800_u64)?,
            queue_backend: env_or("QUEUE_BACKEND", "redis"),
            redis_url: env_or("REDIS_URL", "redis://localhost:6379"),
            sse_replay_max_events: parse_env("SSE_REPLAY_MAX_EVENTS", 50_usize)?,
            job_timeout_seconds: parse_env("JOB_TIMEOUT_SECONDS", 120_u64)?,
            sanitizer_max_concurrency: parse_env("SANITIZER_MAX_CONCURRENCY", 4_usize)?,
            proxy_max_edge_desktop: parse_env("PROXY_MAX_EDGE_DESKTOP", 2048_u32)?,
            proxy_max_edge_mobile: parse_env("PROXY_MAX_EDGE_MOBILE", 1280_u32)?,
        })
    }

    pub fn is_local(&self) -> bool {
        self.app_env.eq_ignore_ascii_case("local")
    }

    pub fn uses_postgres(&self) -> bool {
        !self.db_backend.eq_ignore_ascii_case("memory")
    }

    /// Validação fail-fast no boot para evitar execução insegura ou mal configurada.
    /// Não registra valores de segredos em mensagens de erro.
    pub fn validate_for_runtime(&self) -> Result<(), AppError> {
        if !self.is_local() {
            if self.session_signing_secret.trim().is_empty()
                || self.session_signing_secret == DEFAULT_SESSION_SIGNING_SECRET
            {
                return Err(AppError::internal(
                    "SESSION_SIGNING_SECRET obrigatório e diferente do valor padrão fora de APP_ENV=local",
                ));
            }
            if self.billing_webhook_secret.trim().is_empty()
                || self.billing_webhook_secret == DEFAULT_BILLING_WEBHOOK_SECRET
            {
                return Err(AppError::internal(
                    "BILLING_WEBHOOK_SECRET obrigatório e diferente do valor padrão fora de APP_ENV=local",
                ));
            }
            if !self.storage_backend.eq_ignore_ascii_case("memory") {
                if self.s3_access_key.trim().is_empty()
                    || self.s3_access_key == DEFAULT_S3_DEV_CREDENTIAL
                {
                    return Err(AppError::internal(
                        "S3_ACCESS_KEY obrigatório e diferente do valor padrão 'minioadmin' fora de APP_ENV=local",
                    ));
                }
                if self.s3_secret_key.trim().is_empty()
                    || self.s3_secret_key == DEFAULT_S3_DEV_CREDENTIAL
                {
                    return Err(AppError::internal(
                        "S3_SECRET_KEY obrigatório e diferente do valor padrão 'minioadmin' fora de APP_ENV=local",
                    ));
                }
            }
        }

        if self.billing_provider.eq_ignore_ascii_case("stripe") {
            let has_stripe_key = self
                .stripe_api_key
                .as_deref()
                .map(str::trim)
                .is_some_and(|k| !k.is_empty());
            if !has_stripe_key {
                return Err(AppError::internal(
                    "STRIPE_API_KEY obrigatória quando BILLING_PROVIDER=stripe",
                ));
            }
            if self.billing_webhook_secret.trim().is_empty()
                || self.billing_webhook_secret == DEFAULT_BILLING_WEBHOOK_SECRET
            {
                return Err(AppError::internal(
                    "BILLING_WEBHOOK_SECRET obrigatório e diferente do valor padrão quando BILLING_PROVIDER=stripe",
                ));
            }
        }

        Ok(())
    }
}

fn env_or(key: &str, default: &str) -> String {
    std::env::var(key)
        .ok()
        .filter(|v| !v.trim().is_empty())
        .unwrap_or_else(|| default.to_owned())
}

fn parse_env<T: std::str::FromStr>(key: &str, default: T) -> Result<T, AppError> {
    match std::env::var(key) {
        Ok(val) if !val.trim().is_empty() => val
            .trim()
            .parse::<T>()
            .map_err(|_| AppError::internal(format!("variável de ambiente inválida: {key}"))),
        _ => Ok(default),
    }
}

fn parse_bool_env(key: &str, default: bool) -> Result<bool, AppError> {
    match std::env::var(key) {
        Ok(val) if !val.trim().is_empty() => match val.trim().to_ascii_lowercase().as_str() {
            "true" | "1" | "yes" | "on" => Ok(true),
            "false" | "0" | "no" | "off" => Ok(false),
            _ => Err(AppError::internal(format!(
                "variável booleana inválida: {key}"
            ))),
        },
        _ => Ok(default),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn base_config() -> AppConfig {
        let tiers = TiersConfig {
            schema_version: "1.0".to_owned(),
            tiers: HashMap::new(),
        };
        AppConfig {
            app_env: "local".to_owned(),
            http_bind: "127.0.0.1:8080".parse().expect("valid SocketAddr"),
            cors_allowed_origins: vec!["http://localhost:5173".to_owned()],
            tiers,
            db_backend: "memory".to_owned(),
            database_url: "postgres://gdet:pass@127.0.0.1:5432/gdet".to_owned(),
            db_max_connections: 5,
            db_auto_migrate: false,
            billing_provider: "mock".to_owned(),
            billing_webhook_secret: DEFAULT_BILLING_WEBHOOK_SECRET.to_owned(),
            stripe_api_key: None,
            billing_success_url: "http://localhost:5173/?billing=success".to_owned(),
            billing_cancel_url: "http://localhost:5173/?billing=cancelled".to_owned(),
            session_signing_secret: DEFAULT_SESSION_SIGNING_SECRET.to_owned(),
            session_ttl_seconds: 3600,
            cookie_same_site: CookieSameSite::Lax,
            free_tier_paused: false,
            cloud_worker_enabled: true,
            storage_backend: "s3".to_owned(),
            s3_endpoint: "http://127.0.0.1:9000".to_owned(),
            s3_bucket: "gdet-ephemeral".to_owned(),
            s3_region: "us-east-1".to_owned(),
            s3_access_key: DEFAULT_S3_DEV_CREDENTIAL.to_owned(),
            s3_secret_key: DEFAULT_S3_DEV_CREDENTIAL.to_owned(),
            asset_ttl_seconds: 1800,
            queue_backend: "memory".to_owned(),
            redis_url: "redis://127.0.0.1:6379".to_owned(),
            sse_replay_max_events: 50,
            job_timeout_seconds: 120,
            sanitizer_max_concurrency: 2,
            proxy_max_edge_desktop: 2048,
            proxy_max_edge_mobile: 1280,
        }
    }

    #[test]
    fn local_mock_allows_default_dev_secrets() {
        let cfg = base_config();
        assert!(cfg.validate_for_runtime().is_ok());
    }

    #[test]
    fn non_local_rejects_default_session_webhook_and_s3_credentials() {
        let mut cfg = base_config();
        cfg.app_env = "staging".to_owned();
        assert!(cfg.validate_for_runtime().is_err());

        cfg.session_signing_secret = "custom_session_secret_value".to_owned();
        assert!(cfg.validate_for_runtime().is_err());

        cfg.billing_webhook_secret = "custom_webhook_secret_value".to_owned();
        assert!(cfg.validate_for_runtime().is_err());

        cfg.s3_access_key = "custom_s3_access".to_owned();
        assert!(cfg.validate_for_runtime().is_err());

        cfg.s3_secret_key = "custom_s3_secret".to_owned();
        assert!(cfg.validate_for_runtime().is_ok());
    }

    #[test]
    fn non_local_memory_storage_skips_s3_credential_check() {
        let mut cfg = base_config();
        cfg.app_env = "staging".to_owned();
        cfg.storage_backend = "memory".to_owned();
        cfg.session_signing_secret = "custom_session_secret_value".to_owned();
        cfg.billing_webhook_secret = "custom_webhook_secret_value".to_owned();
        assert!(cfg.validate_for_runtime().is_ok());
    }

    #[test]
    fn stripe_requires_api_key_and_non_default_webhook_secret_even_in_local() {
        let mut cfg = base_config();
        cfg.billing_provider = "stripe".to_owned();
        assert!(cfg.validate_for_runtime().is_err());

        cfg.stripe_api_key = Some("   ".to_owned());
        assert!(cfg.validate_for_runtime().is_err());

        cfg.stripe_api_key = Some("test_stripe_api_key_placeholder".to_owned());
        assert!(cfg.validate_for_runtime().is_err());

        cfg.billing_webhook_secret = "custom_webhook_secret_value".to_owned();
        assert!(cfg.validate_for_runtime().is_ok());

        cfg.app_env = "staging".to_owned();
        cfg.session_signing_secret = "custom_session_secret_value".to_owned();
        cfg.s3_access_key = "custom_s3_access".to_owned();
        cfg.s3_secret_key = "custom_s3_secret".to_owned();
        assert!(cfg.validate_for_runtime().is_ok());
    }

    #[test]
    fn staging_example_tiers_config_loads_and_defines_stripe_prices() {
        let path = Path::new("../../infra/config/tiers.staging.example.json");
        let parsed = TiersConfig::load_from_path(path).expect("tiers.staging.example.json válido");
        assert!(parsed.policy(TierName::Free).is_ok());
        let pro = parsed.policy(TierName::Pro).expect("tier pro");
        let studio = parsed.policy(TierName::Studio).expect("tier studio");
        assert!(pro.provider_price_ids.get("stripe").is_some_and(|v| !v.is_empty()));
        assert!(studio.provider_price_ids.get("stripe").is_some_and(|v| !v.is_empty()));
    }

    #[test]
    fn cookie_same_site_parses_lax_none_and_rejects_invalid() {
        assert_eq!(CookieSameSite::parse("Lax").ok(), Some(CookieSameSite::Lax));
        assert_eq!(CookieSameSite::parse("lax").ok(), Some(CookieSameSite::Lax));
        assert_eq!(CookieSameSite::parse("None").ok(), Some(CookieSameSite::None));
        assert_eq!(CookieSameSite::parse("none").ok(), Some(CookieSameSite::None));
        assert_eq!(
            CookieSameSite::parse(" NONE ").ok(),
            Some(CookieSameSite::None)
        );
        assert!(CookieSameSite::parse("Strict").is_err());
        assert!(CookieSameSite::parse("invalid").is_err());
    }
}
