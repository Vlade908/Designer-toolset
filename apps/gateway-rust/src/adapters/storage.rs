use std::collections::HashMap;

use async_trait::async_trait;
use chrono::Utc;
use hmac::{Hmac, Mac};
use reqwest::Client;
use sha2::{Digest, Sha256};
use tokio::sync::RwLock;

use crate::error::AppError;

type HmacSha256 = Hmac<Sha256>;

#[async_trait]
pub trait ObjectStorage: Send + Sync {
    async fn put_object(&self, key: &str, bytes: &[u8], content_type: &str) -> Result<(), AppError>;
    async fn get_object(&self, key: &str) -> Result<Vec<u8>, AppError>;
    async fn delete_object(&self, key: &str) -> Result<(), AppError>;
    async fn health_check(&self) -> Result<(), AppError>;
}

#[derive(Default)]
pub struct InMemoryStorage {
    objects: RwLock<HashMap<String, Vec<u8>>>,
}

#[async_trait]
impl ObjectStorage for InMemoryStorage {
    async fn put_object(&self, key: &str, bytes: &[u8], _content_type: &str) -> Result<(), AppError> {
        self.objects
            .write()
            .await
            .insert(key.to_owned(), bytes.to_vec());
        Ok(())
    }

    async fn get_object(&self, key: &str) -> Result<Vec<u8>, AppError> {
        self.objects
            .read()
            .await
            .get(key)
            .cloned()
            .ok_or_else(|| AppError::not_found("ASSET_NOT_FOUND", "errors.asset.notFound", "objeto não encontrado"))
    }

    async fn delete_object(&self, key: &str) -> Result<(), AppError> {
        self.objects.write().await.remove(key);
        Ok(())
    }

    async fn health_check(&self) -> Result<(), AppError> {
        Ok(())
    }
}

/// Cliente S3/MinIO minimalista em Rust puro com assinatura AWS Signature V4 (sem OpenSSL).
pub struct S3Storage {
    client: Client,
    endpoint: String,
    bucket: String,
    region: String,
    access_key: String,
    secret_key: String,
}

impl S3Storage {
    pub fn new(
        endpoint: String,
        bucket: String,
        region: String,
        access_key: String,
        secret_key: String,
    ) -> Result<Self, AppError> {
        let client = Client::builder()
            .timeout(std::time::Duration::from_secs(15))
            .build()
            .map_err(|err| AppError::internal(format!("falha ao criar cliente HTTP S3: {err}")))?;
        Ok(Self {
            client,
            endpoint: endpoint.trim_end_matches('/').to_owned(),
            bucket,
            region,
            access_key,
            secret_key,
        })
    }

    fn host_header(&self) -> Result<String, AppError> {
        let without_scheme = self
            .endpoint
            .split_once("://")
            .map(|(_, rest)| rest)
            .unwrap_or(&self.endpoint);
        let host = without_scheme
            .split('/')
            .next()
            .filter(|s| !s.is_empty())
            .ok_or_else(|| AppError::internal("S3_ENDPOINT inválido"))?;
        Ok(host.to_owned())
    }

    fn object_uri_and_url(&self, key: &str) -> (String, String) {
        let clean_key = key.trim_start_matches('/');
        let uri = format!("/{}/{clean_key}", self.bucket);
        let url = format!("{}{uri}", self.endpoint);
        (uri, url)
    }

    fn sign_headers(
        &self,
        method: &str,
        canonical_uri: &str,
        payload_hash: &str,
        content_type: Option<&str>,
    ) -> Result<(String, String, String), AppError> {
        let now = Utc::now();
        let amz_date = now.format("%Y%m%dT%H%M%SZ").to_string();
        let date_stamp = now.format("%Y%m%d").to_string();
        let host = self.host_header()?;

        let (canonical_headers, signed_headers) = if let Some(ct) = content_type {
            (
                format!("content-type:{ct}\nhost:{host}\nx-amz-content-sha256:{payload_hash}\nx-amz-date:{amz_date}\n"),
                "content-type;host;x-amz-content-sha256;x-amz-date",
            )
        } else {
            (
                format!("host:{host}\nx-amz-content-sha256:{payload_hash}\nx-amz-date:{amz_date}\n"),
                "host;x-amz-content-sha256;x-amz-date",
            )
        };

        let canonical_request = format!(
            "{method}\n{canonical_uri}\n\n{canonical_headers}\n{signed_headers}\n{payload_hash}"
        );
        let scope = format!("{date_stamp}/{}/s3/aws4_request", self.region);
        let string_to_sign = format!(
            "AWS4-HMAC-SHA256\n{amz_date}\n{scope}\n{}",
            sha256_hex(canonical_request.as_bytes())
        );

        let k_date = hmac_sha256(format!("AWS4{}", self.secret_key).as_bytes(), date_stamp.as_bytes())?;
        let k_region = hmac_sha256(&k_date, self.region.as_bytes())?;
        let k_service = hmac_sha256(&k_region, b"s3")?;
        let k_signing = hmac_sha256(&k_service, b"aws4_request")?;
        let signature = hex::encode(hmac_sha256(&k_signing, string_to_sign.as_bytes())?);

        let auth = format!(
            "AWS4-HMAC-SHA256 Credential={}/{scope}, SignedHeaders={signed_headers}, Signature={signature}",
            self.access_key
        );
        Ok((auth, amz_date, payload_hash.to_owned()))
    }
}

#[async_trait]
impl ObjectStorage for S3Storage {
    async fn put_object(&self, key: &str, bytes: &[u8], content_type: &str) -> Result<(), AppError> {
        let (uri, url) = self.object_uri_and_url(key);
        let payload_hash = sha256_hex(bytes);
        let (auth, amz_date, hash) = self.sign_headers("PUT", &uri, &payload_hash, Some(content_type))?;

        let resp = self
            .client
            .put(url)
            .header("Content-Type", content_type)
            .header("x-amz-content-sha256", hash)
            .header("x-amz-date", amz_date)
            .header("Authorization", auth)
            .body(bytes.to_vec())
            .send()
            .await
            .map_err(|err| AppError::unavailable(format!("falha ao gravar no storage: {err}")))?;

        if !resp.status().is_success() {
            return Err(AppError::unavailable(format!(
                "storage retornou status {}",
                resp.status()
            )));
        }
        Ok(())
    }

    async fn get_object(&self, key: &str) -> Result<Vec<u8>, AppError> {
        let (uri, url) = self.object_uri_and_url(key);
        let payload_hash = sha256_hex(b"");
        let (auth, amz_date, hash) = self.sign_headers("GET", &uri, &payload_hash, None)?;

        let resp = self
            .client
            .get(url)
            .header("x-amz-content-sha256", hash)
            .header("x-amz-date", amz_date)
            .header("Authorization", auth)
            .send()
            .await
            .map_err(|err| AppError::unavailable(format!("falha ao ler do storage: {err}")))?;

        if resp.status().as_u16() == 404 {
            return Err(AppError::not_found(
                "ASSET_NOT_FOUND",
                "errors.asset.notFound",
                "asset não encontrado ou expirado",
            ));
        }
        if !resp.status().is_success() {
            return Err(AppError::unavailable(format!(
                "storage retornou status {}",
                resp.status()
            )));
        }
        resp.bytes()
            .await
            .map(|b| b.to_vec())
            .map_err(|err| AppError::internal(format!("falha ao ler bytes do storage: {err}")))
    }

    async fn delete_object(&self, key: &str) -> Result<(), AppError> {
        let (uri, url) = self.object_uri_and_url(key);
        let payload_hash = sha256_hex(b"");
        let (auth, amz_date, hash) = self.sign_headers("DELETE", &uri, &payload_hash, None)?;

        let resp = self
            .client
            .delete(url)
            .header("x-amz-content-sha256", hash)
            .header("x-amz-date", amz_date)
            .header("Authorization", auth)
            .send()
            .await
            .map_err(|err| AppError::unavailable(format!("falha ao remover no storage: {err}")))?;

        if !resp.status().is_success() && resp.status().as_u16() != 404 {
            return Err(AppError::unavailable(format!(
                "storage retornou status {}",
                resp.status()
            )));
        }
        Ok(())
    }

    async fn health_check(&self) -> Result<(), AppError> {
        let uri = format!("/{}", self.bucket);
        let url = format!("{}{uri}", self.endpoint);
        let payload_hash = sha256_hex(b"");
        let (auth, amz_date, hash) = self.sign_headers("HEAD", &uri, &payload_hash, None)?;
        let resp = self
            .client
            .head(url)
            .header("x-amz-content-sha256", hash)
            .header("x-amz-date", amz_date)
            .header("Authorization", auth)
            .send()
            .await
            .map_err(|err| AppError::unavailable(format!("storage indisponível: {err}")))?;
        if resp.status().is_success() {
            Ok(())
        } else {
            Err(AppError::unavailable(format!(
                "storage retornou status {} no healthcheck",
                resp.status()
            )))
        }
    }
}

fn sha256_hex(data: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(data);
    hex::encode(hasher.finalize())
}

fn hmac_sha256(key: &[u8], data: &[u8]) -> Result<Vec<u8>, AppError> {
    let mut mac = HmacSha256::new_from_slice(key)
        .map_err(|err| AppError::internal(format!("falha ao inicializar HMAC: {err}")))?;
    mac.update(data);
    Ok(mac.finalize().into_bytes().to_vec())
}
