use axum::{
    body::Body,
    extract::{Multipart, Path, State},
    http::{header, HeaderMap, HeaderValue, StatusCode},
    response::{IntoResponse, Response},
    Json,
};
use chrono::{Duration, Utc};
use uuid::Uuid;

use crate::domain::models::{AssetRecord, AssetUploadResponse};
use crate::domain::sanitizer::sanitize_image;
use crate::error::AppError;
use crate::http::{resolve_identity, AppState};

pub async fn upload_asset(
    State(state): State<AppState>,
    headers: HeaderMap,
    mut multipart: Multipart,
) -> Result<(StatusCode, Json<AssetUploadResponse>), AppError> {
    let identity = resolve_identity(&headers, &state.config);
    let policy = state.config.tiers.policy(identity.tier)?;
    let max_bytes = policy.max_upload_bytes;
    let max_mp = policy.max_input_megapixels;

    let mut raw_bytes: Option<Vec<u8>> = None;
    let mut proxy_hint_mobile = false;

    if let Some(ua) = headers.get(header::USER_AGENT).and_then(|v| v.to_str().ok()) {
        let lower = ua.to_ascii_lowercase();
        proxy_hint_mobile = lower.contains("mobile") || lower.contains("android") || lower.contains("iphone");
    }

    while let Some(mut field) = multipart
        .next_field()
        .await
        .map_err(|_| AppError::bad_request("INVALID_MULTIPART", "errors.upload.invalidMultipart", "multipart inválido"))?
    {
        if field.name() != Some("file") {
            continue;
        }
        let mut buf = Vec::new();
        while let Some(chunk) = field
            .chunk()
            .await
            .map_err(|_| AppError::bad_request("INVALID_UPLOAD_STREAM", "errors.upload.streamError", "falha ao ler stream"))?
        {
            if buf.len().saturating_add(chunk.len()) > max_bytes {
                return Err(AppError::payload_too_large(
                    "errors.upload.tooLarge",
                    "upload excede o limite do tier",
                ));
            }
            buf.extend_from_slice(&chunk);
        }
        raw_bytes = Some(buf);
        break;
    }

    let bytes = raw_bytes.ok_or_else(|| {
        AppError::bad_request(
            "MISSING_FILE",
            "errors.upload.missingFile",
            "campo 'file' ausente",
        )
    })?;

    let proxy_max_edge = if proxy_hint_mobile {
        state.config.proxy_max_edge_mobile
    } else {
        state.config.proxy_max_edge_desktop
    };

    let _permit = state
        .sanitizer_semaphore
        .clone()
        .acquire_owned()
        .await
        .map_err(|_| AppError::unavailable("sanitizador sobrecarregado"))?;

    let sanitized = tokio::task::spawn_blocking(move || {
        sanitize_image(&bytes, max_bytes, max_mp, proxy_max_edge)
    })
    .await
    .map_err(|err| AppError::internal(format!("falha na task de sanitização: {err}")))??;

    let now = Utc::now();
    let expires_at = now + Duration::seconds(state.config.asset_ttl_seconds as i64);
    let date_prefix = now.format("%Y-%m-%d").to_string();

    let asset_id = Uuid::now_v7().to_string();
    let proxy_asset_id = Uuid::now_v7().to_string();
    let env_name = &state.config.app_env;

    let original_key = format!("assets/{env_name}/{date_prefix}/{asset_id}.png");
    let proxy_key = format!("assets/{env_name}/{date_prefix}/{proxy_asset_id}.png");

    state
        .storage
        .put_object(&original_key, &sanitized.bytes, sanitized.mime_type)
        .await?;
    state
        .storage
        .put_object(&proxy_key, &sanitized.proxy_bytes, sanitized.mime_type)
        .await?;

    let original_record = AssetRecord {
        id: asset_id.clone(),
        owner_subject: identity.subject.clone(),
        object_key: original_key,
        proxy_asset_id: Some(proxy_asset_id.clone()),
        mime_type: sanitized.mime_type.to_owned(),
        width: sanitized.width,
        height: sanitized.height,
        sha256: sanitized.sha256.clone(),
        expires_at,
    };
    let proxy_record = AssetRecord {
        id: proxy_asset_id.clone(),
        owner_subject: identity.subject,
        object_key: proxy_key,
        proxy_asset_id: None,
        mime_type: sanitized.mime_type.to_owned(),
        width: sanitized.proxy_width,
        height: sanitized.proxy_height,
        sha256: sanitized.sha256.clone(),
        expires_at,
    };

    {
        let mut guard = state.assets.write().await;
        guard.insert(asset_id.clone(), original_record);
        guard.insert(proxy_asset_id.clone(), proxy_record);
    }

    Ok((
        StatusCode::CREATED,
        Json(AssetUploadResponse {
            asset_id,
            mime_type: sanitized.mime_type.to_owned(),
            width: sanitized.width,
            height: sanitized.height,
            sha256: sanitized.sha256,
            proxy_url: format!("/api/v1/assets/{proxy_asset_id}"),
            proxy_width: sanitized.proxy_width,
            proxy_height: sanitized.proxy_height,
            metadata_stripped: true,
            expires_at,
        }),
    ))
}

pub async fn get_asset(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(asset_id): Path<String>,
) -> Result<Response, AppError> {
    let identity = resolve_identity(&headers, &state.config);
    let record = {
        let guard = state.assets.read().await;
        guard.get(&asset_id).cloned()
    }
    .ok_or_else(|| {
        AppError::not_found("ASSET_NOT_FOUND", "errors.asset.notFound", "asset não encontrado")
    })?;

    // Anti-IDOR: retorna 404 para evitar enumeração de assets de outros usuários.
    if record.owner_subject != identity.subject || record.expires_at < Utc::now() {
        return Err(AppError::not_found(
            "ASSET_NOT_FOUND",
            "errors.asset.notFound",
            "asset não encontrado",
        ));
    }

    let bytes = state.storage.get_object(&record.object_key).await?;
    let content_type = HeaderValue::from_str(&record.mime_type)
        .unwrap_or_else(|_| HeaderValue::from_static("application/octet-stream"));

    Ok((
        StatusCode::OK,
        [
            (header::CONTENT_TYPE, content_type),
            (
                header::CACHE_CONTROL,
                HeaderValue::from_static("private, no-store"),
            ),
            (
                header::X_CONTENT_TYPE_OPTIONS,
                HeaderValue::from_static("nosniff"),
            ),
        ],
        Body::from(bytes),
    )
        .into_response())
}

pub async fn delete_asset(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(asset_id): Path<String>,
) -> Result<StatusCode, AppError> {
    let identity = resolve_identity(&headers, &state.config);

    let (primary, proxy) = {
        let mut guard = state.assets.write().await;
        let existing = guard.get(&asset_id).cloned().ok_or_else(|| {
            AppError::not_found("ASSET_NOT_FOUND", "errors.asset.notFound", "asset não encontrado")
        })?;
        if existing.owner_subject != identity.subject {
            return Err(AppError::not_found(
                "ASSET_NOT_FOUND",
                "errors.asset.notFound",
                "asset não encontrado",
            ));
        }
        guard.remove(&asset_id);
        let proxy_removed = existing
            .proxy_asset_id
            .as_deref()
            .and_then(|pid| guard.remove(pid));
        (existing, proxy_removed)
    };

    let _ = state.storage.delete_object(&primary.object_key).await;
    if let Some(p) = proxy {
        let _ = state.storage.delete_object(&p.object_key).await;
    }

    Ok(StatusCode::NO_CONTENT)
}
