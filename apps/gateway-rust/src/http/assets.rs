use axum::{
    body::Body,
    extract::{multipart::MultipartError, Multipart, Path, Query, State},
    http::{header, HeaderMap, HeaderValue, StatusCode},
    response::{IntoResponse, Response},
    Json,
};
use chrono::{Duration, Utc};
use serde::Deserialize;
use uuid::Uuid;

use crate::domain::models::{AssetRecord, AssetUploadResponse};
use crate::domain::sanitizer::{
    apply_alpha_mask_png, compose_patch_png, downscale_png_proxy, sanitize_image,
};
use crate::error::AppError;
use crate::http::{resolve_identity, AppState};

fn map_multipart_error(
    err: MultipartError,
    stage: &'static str,
    code: &'static str,
    message_key: &'static str,
) -> AppError {
    let status = err.status();
    if status == StatusCode::PAYLOAD_TOO_LARGE {
        tracing::warn!(
            stage,
            status = %status,
            "upload multipart excedeu limite de tamanho do corpo"
        );
        return AppError::payload_too_large(
            "errors.upload.tooLarge",
            "upload excede o limite do tier",
        );
    }
    tracing::warn!(
        stage,
        status = %status,
        reason = %err.body_text(),
        "falha ao ler stream multipart de upload"
    );
    AppError::bad_request(code, message_key, "falha ao ler stream")
}

pub async fn upload_asset(
    State(state): State<AppState>,
    headers: HeaderMap,
    mut multipart: Multipart,
) -> Result<(StatusCode, Json<AssetUploadResponse>), AppError> {
    let identity = resolve_identity(&headers, &state).await?;
    let policy = state.config.tiers.policy(identity.tier)?;
    let max_bytes = policy.max_upload_bytes;
    let max_mp = policy.max_input_megapixels;

    let mut raw_bytes: Option<Vec<u8>> = None;
    let mut proxy_hint_mobile = false;

    if let Some(ua) = headers.get(header::USER_AGENT).and_then(|v| v.to_str().ok()) {
        let lower = ua.to_ascii_lowercase();
        proxy_hint_mobile = lower.contains("mobile") || lower.contains("android") || lower.contains("iphone");
    }

    while let Some(mut field) = multipart.next_field().await.map_err(|err| {
        map_multipart_error(
            err,
            "next_field",
            "INVALID_MULTIPART",
            "errors.upload.invalidMultipart",
        )
    })? {
        if field.name() != Some("file") {
            continue;
        }
        let mut buf = Vec::new();
        while let Some(chunk) = field.chunk().await.map_err(|err| {
            map_multipart_error(
                err,
                "chunk",
                "INVALID_UPLOAD_STREAM",
                "errors.upload.streamError",
            )
        })? {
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

    state.ephemeral.put_asset(original_record).await?;
    state.ephemeral.put_asset(proxy_record).await?;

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

#[derive(Debug, Deserialize)]
pub struct AssetDownloadQuery {
    pub download: Option<u8>,
}

pub async fn get_asset(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(asset_id): Path<String>,
    Query(query): Query<AssetDownloadQuery>,
) -> Result<Response, AppError> {
    let identity = resolve_identity(&headers, &state).await?;
    let record = state
        .ephemeral
        .get_asset(&asset_id)
        .await?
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

    if query.download == Some(1) {
        return Ok((
            StatusCode::OK,
            [
                (header::CONTENT_TYPE, content_type),
                (
                    header::CONTENT_DISPOSITION,
                    HeaderValue::from_static("attachment; filename=\"gdet-asset.png\""),
                ),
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
            .into_response());
    }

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

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProxyQuery {
    pub max_edge: Option<u32>,
}

/// Gera preview proxy redimensionado de qualquer asset autorizado (ex.: imagem upscalada 4x)
/// para manter baixo uso de RAM e 60 FPS no CanvasEngine.
pub async fn get_asset_proxy(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(asset_id): Path<String>,
    Query(query): Query<ProxyQuery>,
) -> Result<Response, AppError> {
    let identity = resolve_identity(&headers, &state).await?;
    let record = state
        .ephemeral
        .get_asset(&asset_id)
        .await?
        .ok_or_else(|| {
            AppError::not_found("ASSET_NOT_FOUND", "errors.asset.notFound", "asset não encontrado")
        })?;

    if record.owner_subject != identity.subject || record.expires_at < Utc::now() {
        return Err(AppError::not_found(
            "ASSET_NOT_FOUND",
            "errors.asset.notFound",
            "asset não encontrado",
        ));
    }

    let max_edge = query
        .max_edge
        .unwrap_or(state.config.proxy_max_edge_desktop)
        .clamp(128, 2048);

    let bytes = state.storage.get_object(&record.object_key).await?;
    let _permit = state
        .sanitizer_semaphore
        .clone()
        .acquire_owned()
        .await
        .map_err(|_| AppError::unavailable("processador de imagem sobrecarregado"))?;

    let proxy = tokio::task::spawn_blocking(move || downscale_png_proxy(&bytes, max_edge))
        .await
        .map_err(|err| AppError::internal(format!("falha ao gerar proxy: {err}")))??;

    Ok((
        StatusCode::OK,
        [
            (header::CONTENT_TYPE, HeaderValue::from_static("image/png")),
            (
                header::CACHE_CONTROL,
                HeaderValue::from_static("private, no-store"),
            ),
            (
                header::X_CONTENT_TYPE_OPTIONS,
                HeaderValue::from_static("nosniff"),
            ),
        ],
        Body::from(proxy),
    )
        .into_response())
}

pub async fn delete_asset(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(asset_id): Path<String>,
) -> Result<StatusCode, AppError> {
    let identity = resolve_identity(&headers, &state).await?;

    let existing = state
        .ephemeral
        .get_asset(&asset_id)
        .await?
        .ok_or_else(|| {
            AppError::not_found("ASSET_NOT_FOUND", "errors.asset.notFound", "asset não encontrado")
        })?;
    if existing.owner_subject != identity.subject {
        return Err(AppError::not_found(
            "ASSET_NOT_FOUND",
            "errors.asset.notFound",
            "asset não encontrado",
        ));
    }
    let primary = state.ephemeral.delete_asset(&asset_id).await?.unwrap_or(existing);
    let proxy = match primary.proxy_asset_id.as_deref() {
        Some(pid) => state.ephemeral.delete_asset(pid).await?,
        None => None,
    };

    let _ = state.storage.delete_object(&primary.object_key).await;
    if let Some(p) = proxy {
        let _ = state.storage.delete_object(&p.object_key).await;
    }

    Ok(StatusCode::NO_CONTENT)
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportQuery {
    pub mask_asset_id: String,
}

/// Exporta PNG transparente em resolução original aplicando a máscara alpha não destrutiva
/// no servidor (seguro para celulares com baixa RAM).
pub async fn export_transparent_png(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(asset_id): Path<String>,
    Query(query): Query<ExportQuery>,
) -> Result<Response, AppError> {
    let identity = resolve_identity(&headers, &state).await?;
    let now = Utc::now();

    let source_rec = state.ephemeral.get_asset(&asset_id).await?;
    let mask_rec = state.ephemeral.get_asset(&query.mask_asset_id).await?;

    let source = source_rec
        .filter(|r| r.owner_subject == identity.subject && r.expires_at >= now)
        .ok_or_else(|| {
            AppError::not_found("ASSET_NOT_FOUND", "errors.asset.notFound", "imagem fonte não encontrada")
        })?;
    let mask = mask_rec
        .filter(|r| r.owner_subject == identity.subject && r.expires_at >= now)
        .ok_or_else(|| {
            AppError::not_found("MASK_ASSET_NOT_FOUND", "errors.asset.notFound", "máscara não encontrada")
        })?;

    let source_bytes = state.storage.get_object(&source.object_key).await?;
    let mask_bytes = state.storage.get_object(&mask.object_key).await?;

    let _permit = state
        .sanitizer_semaphore
        .clone()
        .acquire_owned()
        .await
        .map_err(|_| AppError::unavailable("processador de imagem sobrecarregado"))?;

    let composed = tokio::task::spawn_blocking(move || apply_alpha_mask_png(&source_bytes, &mask_bytes))
        .await
        .map_err(|err| AppError::internal(format!("falha ao compor PNG transparente: {err}")))??;

    Ok((
        StatusCode::OK,
        [
            (header::CONTENT_TYPE, HeaderValue::from_static("image/png")),
            (
                header::CONTENT_DISPOSITION,
                HeaderValue::from_static("attachment; filename=\"gdet-cutout.png\""),
            ),
            (
                header::CACHE_CONTROL,
                HeaderValue::from_static("private, no-store"),
            ),
            (
                header::X_CONTENT_TYPE_OPTIONS,
                HeaderValue::from_static("nosniff"),
            ),
        ],
        Body::from(composed),
    )
        .into_response())
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CompositeQuery {
    pub patch_asset_id: String,
    pub offset_x: u32,
    pub offset_y: u32,
}

/// Compõe uma camada `patch` (inpainting) sobre a imagem fonte em resolução original
/// no servidor (seguro para celulares e mantém 100% da nitidez fora da máscara).
pub async fn export_patch_composite_png(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(asset_id): Path<String>,
    Query(query): Query<CompositeQuery>,
) -> Result<Response, AppError> {
    let identity = resolve_identity(&headers, &state).await?;
    let now = Utc::now();

    let source_rec = state.ephemeral.get_asset(&asset_id).await?;
    let patch_rec = state.ephemeral.get_asset(&query.patch_asset_id).await?;

    let source = source_rec
        .filter(|r| r.owner_subject == identity.subject && r.expires_at >= now)
        .ok_or_else(|| {
            AppError::not_found(
                "ASSET_NOT_FOUND",
                "errors.asset.notFound",
                "imagem fonte não encontrada",
            )
        })?;
    let patch = patch_rec
        .filter(|r| r.owner_subject == identity.subject && r.expires_at >= now)
        .ok_or_else(|| {
            AppError::not_found(
                "PATCH_ASSET_NOT_FOUND",
                "errors.asset.notFound",
                "camada patch não encontrada",
            )
        })?;

    let source_bytes = state.storage.get_object(&source.object_key).await?;
    let patch_bytes = state.storage.get_object(&patch.object_key).await?;
    let ox = query.offset_x;
    let oy = query.offset_y;

    let _permit = state
        .sanitizer_semaphore
        .clone()
        .acquire_owned()
        .await
        .map_err(|_| AppError::unavailable("processador de imagem sobrecarregado"))?;

    let composed =
        tokio::task::spawn_blocking(move || compose_patch_png(&source_bytes, &patch_bytes, ox, oy))
            .await
            .map_err(|err| AppError::internal(format!("falha ao compor patch: {err}")))??;

    Ok((
        StatusCode::OK,
        [
            (header::CONTENT_TYPE, HeaderValue::from_static("image/png")),
            (
                header::CONTENT_DISPOSITION,
                HeaderValue::from_static("attachment; filename=\"gdet-cleaned.png\""),
            ),
            (
                header::CACHE_CONTROL,
                HeaderValue::from_static("private, no-store"),
            ),
            (
                header::X_CONTENT_TYPE_OPTIONS,
                HeaderValue::from_static("nosniff"),
            ),
        ],
        Body::from(composed),
    )
        .into_response())
}
