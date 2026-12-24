use std::{collections::HashMap, fs, net::SocketAddr, path::Path};

use serde::{Deserialize, Serialize};

use crate::error::AppError;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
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
}

fn default_max_inpaint_coverage() -> u8 {
    35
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
}

#[derive(Debug, Clone)]
pub struct AppConfig {
    pub app_env: String,
    pub http_bind: SocketAddr,
    pub cors_allowed_origins: Vec<String>,
    pub tiers: TiersConfig,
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

        Ok(Self {
            app_env,
            http_bind,
            cors_allowed_origins,
            tiers,
            storage_backend: env_or("STORAGE_BACKEND", "s3"),
            s3_endpoint: env_or("S3_ENDPOINT", "http://localhost:9000"),
            s3_bucket: env_or("S3_BUCKET", "gdet-ephemeral"),
            s3_region: env_or("S3_REGION", "us-east-1"),
            s3_access_key: env_or("S3_ACCESS_KEY", "minioadmin"),
            s3_secret_key: env_or("S3_SECRET_KEY", "minioadmin"),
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
