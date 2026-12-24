use std::io::Cursor;

use image::{
    imageops::FilterType, ImageEncoder, ImageFormat, ImageReader, Limits,
};
use sha2::{Digest, Sha256};

use crate::error::AppError;

const MIN_DIMENSION: u32 = 16;
const MAX_DIMENSION: u32 = 16_384;
const MAX_DECODE_ALLOC_BYTES: u64 = 256 * 1024 * 1024;

#[derive(Debug, Clone)]
pub struct SanitizedImage {
    pub bytes: Vec<u8>,
    pub mime_type: &'static str,
    pub width: u32,
    pub height: u32,
    pub sha256: String,
    pub proxy_bytes: Vec<u8>,
    pub proxy_width: u32,
    pub proxy_height: u32,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum AllowedFormat {
    Png,
    Jpeg,
    Webp,
}

impl AllowedFormat {
    fn to_image_format(self) -> ImageFormat {
        match self {
            Self::Png => ImageFormat::Png,
            Self::Jpeg => ImageFormat::Jpeg,
            Self::Webp => ImageFormat::WebP,
        }
    }
}

fn detect_magic_bytes(bytes: &[u8]) -> Option<AllowedFormat> {
    if bytes.len() >= 8 && bytes[..8] == [0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A] {
        return Some(AllowedFormat::Png);
    }
    if bytes.len() >= 3 && bytes[..3] == [0xFF, 0xD8, 0xFF] {
        return Some(AllowedFormat::Jpeg);
    }
    if bytes.len() >= 12 && &bytes[..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        return Some(AllowedFormat::Webp);
    }
    None
}

pub fn sanitize_image(
    bytes: &[u8],
    max_bytes: usize,
    max_megapixels: u32,
    proxy_max_edge: u32,
) -> Result<SanitizedImage, AppError> {
    if bytes.is_empty() {
        return Err(AppError::bad_request(
            "EMPTY_UPLOAD",
            "errors.upload.empty",
            "arquivo vazio",
        ));
    }
    if bytes.len() > max_bytes {
        return Err(AppError::payload_too_large(
            "errors.upload.tooLarge",
            "arquivo excede o limite de bytes do tier",
        ));
    }

    let format = detect_magic_bytes(bytes).ok_or_else(|| {
        AppError::unsupported_media_type(
            "errors.upload.unsupportedFormat",
            "apenas PNG, JPEG e WebP válidos são aceitos",
        )
    })?;

    // Etapa 1: Lê apenas o cabeçalho e valida teto de dimensões/pixels ANTES de alocar buffer.
    let mut header_reader = ImageReader::new(Cursor::new(bytes));
    header_reader.set_format(format.to_image_format());
    let (width, height) = header_reader.into_dimensions().map_err(|_| {
        AppError::unprocessable(
            "INVALID_IMAGE_HEADER",
            "errors.upload.invalidHeader",
            "cabeçalho de imagem inválido ou corrompido",
        )
    })?;

    validate_dimensions(width, height, max_megapixels)?;

    // Etapa 2: Decode memory-safe com limites rígidos.
    let mut limits = Limits::default();
    limits.max_image_width = Some(MAX_DIMENSION);
    limits.max_image_height = Some(MAX_DIMENSION);
    limits.max_alloc = Some(MAX_DECODE_ALLOC_BYTES);

    let mut reader = ImageReader::new(Cursor::new(bytes));
    reader.set_format(format.to_image_format());
    reader.limits(limits);

    let decoded = reader.decode().map_err(|_| {
        AppError::unprocessable(
            "IMAGE_DECODE_FAILED",
            "errors.upload.decodeFailed",
            "falha ao decodificar pixels da imagem",
        )
    })?;

    let rgba = decoded.to_rgba8();
    let (out_w, out_h) = (rgba.width(), rgba.height());
    validate_dimensions(out_w, out_h, max_megapixels)?;

    // Etapa 3: Re-encoding limpo para PNG (remove 100% EXIF, GPS, IPTC, XMP e trailing bytes).
    let clean_bytes = encode_clean_png(rgba.as_raw(), out_w, out_h)?;

    let mut hasher = Sha256::new();
    hasher.update(&clean_bytes);
    let sha256 = hex::encode(hasher.finalize());

    // Etapa 4: Gera proxy leve para o CanvasEngine mobile/desktop.
    let max_edge = out_w.max(out_h);
    let (proxy_bytes, proxy_width, proxy_height) = if max_edge > proxy_max_edge && proxy_max_edge >= MIN_DIMENSION {
        let proxy_img = image::DynamicImage::ImageRgba8(rgba).resize(
            proxy_max_edge,
            proxy_max_edge,
            FilterType::Triangle,
        );
        let p_rgba = proxy_img.to_rgba8();
        let (pw, ph) = (p_rgba.width(), p_rgba.height());
        let p_bytes = encode_clean_png(p_rgba.as_raw(), pw, ph)?;
        (p_bytes, pw, ph)
    } else {
        (clean_bytes.clone(), out_w, out_h)
    };

    Ok(SanitizedImage {
        bytes: clean_bytes,
        mime_type: "image/png",
        width: out_w,
        height: out_h,
        sha256,
        proxy_bytes,
        proxy_width,
        proxy_height,
    })
}

fn validate_dimensions(width: u32, height: u32, max_megapixels: u32) -> Result<(), AppError> {
    if width < MIN_DIMENSION || height < MIN_DIMENSION {
        return Err(AppError::unprocessable(
            "IMAGE_TOO_SMALL",
            "errors.upload.tooSmall",
            "dimensões mínimas são 16x16 pixels",
        ));
    }
    if width > MAX_DIMENSION || height > MAX_DIMENSION {
        return Err(AppError::unprocessable(
            "IMAGE_DIMENSIONS_EXCEEDED",
            "errors.upload.dimensionsExceeded",
            "dimensões excedem o teto absoluto permitido",
        ));
    }
    let total_pixels = width
        .checked_mul(height)
        .ok_or_else(|| {
            AppError::unprocessable(
                "IMAGE_PIXEL_OVERFLOW",
                "errors.upload.dimensionsExceeded",
                "overflow no cálculo de megapixels",
            )
        })?;
    let max_pixels = max_megapixels
        .checked_mul(1_000_000)
        .ok_or_else(|| AppError::internal("overflow em max_megapixels"))?;
    if total_pixels > max_pixels {
        return Err(AppError::unprocessable(
            "IMAGE_MEGAPIXELS_EXCEEDED",
            "errors.upload.megapixelsExceeded",
            "imagem excede o limite de megapixels do tier",
        ));
    }
    Ok(())
}

fn encode_clean_png(raw_rgba: &[u8], width: u32, height: u32) -> Result<Vec<u8>, AppError> {
    let mut out = Vec::new();
    let encoder = image::codecs::png::PngEncoder::new(&mut out);
    encoder
        .write_image(raw_rgba, width, height, image::ExtendedColorType::Rgba8)
        .map_err(|err| AppError::internal(format!("falha ao re-codificar PNG limpo: {err}")))?;
    Ok(out)
}

/// Aplica o canal alpha de uma máscara PNG não destrutiva sobre a imagem fonte PNG em Rust puro.
pub fn apply_alpha_mask_png(source_png: &[u8], mask_png: &[u8]) -> Result<Vec<u8>, AppError> {
    let mut limits = Limits::default();
    limits.max_image_width = Some(MAX_DIMENSION);
    limits.max_image_height = Some(MAX_DIMENSION);
    limits.max_alloc = Some(MAX_DECODE_ALLOC_BYTES);

    let mut src_reader = ImageReader::new(Cursor::new(source_png));
    src_reader.set_format(ImageFormat::Png);
    src_reader.limits(limits.clone());
    let mut src_rgba = src_reader
        .decode()
        .map_err(|_| AppError::unprocessable("INVALID_SOURCE_PNG", "errors.upload.decodeFailed", "falha ao ler imagem fonte"))?
        .to_rgba8();

    let mut mask_reader = ImageReader::new(Cursor::new(mask_png));
    mask_reader.set_format(ImageFormat::Png);
    mask_reader.limits(limits);
    let mask_rgba = mask_reader
        .decode()
        .map_err(|_| AppError::unprocessable("INVALID_MASK_PNG", "errors.upload.decodeFailed", "falha ao ler máscara alpha"))?
        .to_rgba8();

    let (sw, sh) = (src_rgba.width(), src_rgba.height());
    let mask_aligned = if mask_rgba.width() == sw && mask_rgba.height() == sh {
        mask_rgba
    } else {
        image::DynamicImage::ImageRgba8(mask_rgba)
            .resize_exact(sw, sh, FilterType::Triangle)
            .to_rgba8()
    };

    for (src_px, mask_px) in src_rgba.pixels_mut().zip(mask_aligned.pixels()) {
        src_px[3] = mask_px[3];
    }

    encode_clean_png(src_rgba.as_raw(), sw, sh)
}

/// Redimensiona um PNG existente em Rust puro para preview leve no CanvasEngine.
pub fn downscale_png_proxy(png_bytes: &[u8], max_edge: u32) -> Result<Vec<u8>, AppError> {
    let clamped_edge = max_edge.clamp(128, 2048);
    let mut limits = Limits::default();
    limits.max_image_width = Some(MAX_DIMENSION);
    limits.max_image_height = Some(MAX_DIMENSION);
    limits.max_alloc = Some(MAX_DECODE_ALLOC_BYTES);

    let mut reader = ImageReader::new(Cursor::new(png_bytes));
    reader.set_format(ImageFormat::Png);
    reader.limits(limits);
    let decoded = reader
        .decode()
        .map_err(|_| {
            AppError::unprocessable(
                "INVALID_PROXY_SOURCE",
                "errors.upload.decodeFailed",
                "falha ao decodificar PNG para gerar proxy",
            )
        })?;

    let (w, h) = (decoded.width(), decoded.height());
    if w.max(h) <= clamped_edge {
        return Ok(png_bytes.to_vec());
    }
    let resized = decoded.resize(clamped_edge, clamped_edge, FilterType::Triangle);
    let rgba = resized.to_rgba8();
    encode_clean_png(rgba.as_raw(), rgba.width(), rgba.height())
}

/// Valida a máscara PNG de inpainting (não vazia e dentro do teto de cobertura do tier).
pub fn validate_inpaint_mask_png(
    mask_png: &[u8],
    max_coverage_percent: u8,
) -> Result<f32, AppError> {
    let mut limits = Limits::default();
    limits.max_image_width = Some(MAX_DIMENSION);
    limits.max_image_height = Some(MAX_DIMENSION);
    limits.max_alloc = Some(MAX_DECODE_ALLOC_BYTES);

    let mut reader = ImageReader::new(Cursor::new(mask_png));
    reader.set_format(ImageFormat::Png);
    reader.limits(limits);
    let rgba = reader
        .decode()
        .map_err(|_| {
            AppError::unprocessable(
                "INVALID_MASK_PNG",
                "errors.upload.decodeFailed",
                "máscara PNG inválida",
            )
        })?
        .to_rgba8();

    let total = u64::from(rgba.width())
        .checked_mul(u64::from(rgba.height()))
        .ok_or_else(|| AppError::internal("overflow em dimensões da máscara"))?;
    if total == 0 {
        return Err(AppError::unprocessable(
            "EMPTY_INPAINT_MASK",
            "errors.job.emptyInpaintMask",
            "máscara de limpeza vazia",
        ));
    }

    let has_transparency = rgba.pixels().any(|p| p[3] < 255);
    let mut active_count: u64 = 0;
    for px in rgba.pixels() {
        let lum = (u16::from(px[0]) + u16::from(px[1]) + u16::from(px[2])) / 3;
        let is_active = if has_transparency {
            px[3] >= 128 && lum >= 32
        } else {
            lum >= 128
        };
        if is_active {
            active_count += 1;
        }
    }

    if active_count == 0 {
        return Err(AppError::unprocessable(
            "EMPTY_INPAINT_MASK",
            "errors.job.emptyInpaintMask",
            "pinte pelo menos uma área antes de executar",
        ));
    }

    let coverage_pct = (active_count as f64 / total as f64) * 100.0;
    if coverage_pct > f64::from(max_coverage_percent) {
        return Err(AppError::unprocessable(
            "INPAINT_MASK_TOO_LARGE",
            "errors.job.inpaintMaskTooLarge",
            "área mascarada excede o limite do tier atual",
        ));
    }

    Ok(coverage_pct as f32)
}

/// Compõe uma camada `patch` RGBA sobre a imagem fonte em resolução original (source-over),
/// preservando 100% dos pixels fora do patch.
pub fn compose_patch_png(
    source_png: &[u8],
    patch_png: &[u8],
    offset_x: u32,
    offset_y: u32,
) -> Result<Vec<u8>, AppError> {
    let mut limits = Limits::default();
    limits.max_image_width = Some(MAX_DIMENSION);
    limits.max_image_height = Some(MAX_DIMENSION);
    limits.max_alloc = Some(MAX_DECODE_ALLOC_BYTES);

    let mut src_reader = ImageReader::new(Cursor::new(source_png));
    src_reader.set_format(ImageFormat::Png);
    src_reader.limits(limits.clone());
    let mut src_rgba = src_reader
        .decode()
        .map_err(|_| {
            AppError::unprocessable(
                "INVALID_SOURCE_PNG",
                "errors.upload.decodeFailed",
                "falha ao ler imagem fonte",
            )
        })?
        .to_rgba8();

    let mut patch_reader = ImageReader::new(Cursor::new(patch_png));
    patch_reader.set_format(ImageFormat::Png);
    patch_reader.limits(limits);
    let patch_rgba = patch_reader
        .decode()
        .map_err(|_| {
            AppError::unprocessable(
                "INVALID_PATCH_PNG",
                "errors.upload.decodeFailed",
                "falha ao ler patch de inpainting",
            )
        })?
        .to_rgba8();

    let (sw, sh) = (src_rgba.width(), src_rgba.height());
    for (px_x, px_y, p_px) in patch_rgba.enumerate_pixels() {
        let dst_x = offset_x.saturating_add(px_x);
        let dst_y = offset_y.saturating_add(px_y);
        if dst_x >= sw || dst_y >= sh || p_px[3] == 0 {
            continue;
        }
        let alpha = f32::from(p_px[3]) / 255.0;
        let inv = 1.0 - alpha;
        let dst = src_rgba.get_pixel_mut(dst_x, dst_y);
        dst[0] = (f32::from(p_px[0]) * alpha + f32::from(dst[0]) * inv).round() as u8;
        dst[1] = (f32::from(p_px[1]) * alpha + f32::from(dst[1]) * inv).round() as u8;
        dst[2] = (f32::from(p_px[2]) * alpha + f32::from(dst[2]) * inv).round() as u8;
    }

    encode_clean_png(src_rgba.as_raw(), sw, sh)
}

#[cfg(test)]
mod tests {
    use super::*;
    use image::RgbaImage;

    fn make_png(width: u32, height: u32) -> Vec<u8> {
        let img = RgbaImage::from_fn(width, height, |x, y| {
            image::Rgba([(x % 255) as u8, (y % 255) as u8, 128, 255])
        });
        let mut out = Vec::new();
        let encoder = image::codecs::png::PngEncoder::new(&mut out);
        let _ = encoder.write_image(img.as_raw(), width, height, image::ExtendedColorType::Rgba8);
        out
    }

    fn make_jpeg(width: u32, height: u32) -> Vec<u8> {
        let img = image::RgbImage::from_pixel(width, height, image::Rgb([120, 80, 40]));
        let mut out = Vec::new();
        let mut cursor = Cursor::new(&mut out);
        let _ = image::DynamicImage::ImageRgb8(img).write_to(&mut cursor, ImageFormat::Jpeg);
        out
    }

    #[test]
    fn rejects_invalid_magic_bytes_and_svg() {
        let svg = br#"<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>"#;
        let err = sanitize_image(svg, 1_000_000, 12, 1280);
        assert!(matches!(err, Err(AppError::UnsupportedMediaType { .. })));

        let random = b"not an image at all!!";
        let err2 = sanitize_image(random, 1_000_000, 12, 1280);
        assert!(matches!(err2, Err(AppError::UnsupportedMediaType { .. })));
    }

    #[test]
    fn rejects_oversized_payload_bytes() {
        let png = make_png(32, 32);
        let err = sanitize_image(&png, 10, 12, 1280);
        assert!(matches!(err, Err(AppError::PayloadTooLarge { .. })));
    }

    #[test]
    fn rejects_decompression_bomb_header_before_decode() {
        // Cabeçalho PNG mínimo declarando 10000x10000 (100 MP) sem body de imagem.
        let mut bomb = Vec::new();
        bomb.extend_from_slice(&[0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A]);
        bomb.extend_from_slice(&13_u32.to_be_bytes());
        bomb.extend_from_slice(b"IHDR");
        bomb.extend_from_slice(&10_000_u32.to_be_bytes());
        bomb.extend_from_slice(&10_000_u32.to_be_bytes());
        bomb.extend_from_slice(&[8, 6, 0, 0, 0]);
        bomb.extend_from_slice(&0_u32.to_be_bytes());

        let err = sanitize_image(&bomb, 1_000_000, 12, 1280);
        assert!(matches!(err, Err(AppError::UnprocessableEntity { .. })));
    }

    #[test]
    fn strips_exif_metadata_and_trailing_polyglot_bytes() {
        let base_jpeg = make_jpeg(32, 32);
        assert!(base_jpeg.len() > 4);

        // Injeta segmento APP1 EXIF após SOI (FF D8) e bytes polyglot ao final.
        let exif_payload = b"Exif\0\0GPS_SECRET_COORD_23_55S";
        let mut dirty = Vec::new();
        dirty.extend_from_slice(&base_jpeg[..2]);
        dirty.extend_from_slice(&[0xFF, 0xE1]);
        let seg_len = (exif_payload.len() + 2) as u16;
        dirty.extend_from_slice(&seg_len.to_be_bytes());
        dirty.extend_from_slice(exif_payload);
        dirty.extend_from_slice(&base_jpeg[2..]);
        dirty.extend_from_slice(b"<script>alert(1)</script>");

        let sanitized = sanitize_image(&dirty, 1_000_000, 12, 1280);
        assert!(sanitized.is_ok());
        if let Ok(img) = sanitized {
            assert_eq!(img.mime_type, "image/png");
            assert_eq!(img.width, 32);
            assert_eq!(img.height, 32);
            let needle_exif = b"GPS_SECRET_COORD_23_55S";
            let needle_xss = b"<script>alert(1)</script>";
            assert!(!img.bytes.windows(needle_exif.len()).any(|w| w == needle_exif));
            assert!(!img.bytes.windows(needle_xss.len()).any(|w| w == needle_xss));
        }
    }

    #[test]
    fn downscales_proxy_preserving_aspect_ratio() {
        let png = make_png(640, 320);
        let sanitized = sanitize_image(&png, 2_000_000, 12, 160);
        assert!(sanitized.is_ok());
        if let Ok(img) = sanitized {
            assert_eq!(img.width, 640);
            assert_eq!(img.height, 320);
            assert_eq!(img.proxy_width, 160);
            assert_eq!(img.proxy_height, 80);
        }
    }

    #[test]
    fn applies_alpha_mask_preserving_rgb_and_dimensions() {
        let src = make_png(32, 24);
        let mask_img = RgbaImage::from_fn(32, 24, |x, _y| {
            let alpha = if x < 16 { 0 } else { 255 };
            image::Rgba([255, 255, 255, alpha])
        });
        let mut mask_png = Vec::new();
        let encoder = image::codecs::png::PngEncoder::new(&mut mask_png);
        let _ = encoder.write_image(mask_img.as_raw(), 32, 24, image::ExtendedColorType::Rgba8);

        let exported = apply_alpha_mask_png(&src, &mask_png);
        assert!(exported.is_ok());
        if let Ok(bytes) = exported {
            let decoded = image::load_from_memory_with_format(&bytes, ImageFormat::Png);
            assert!(decoded.is_ok());
            if let Ok(img) = decoded {
                let rgba = img.to_rgba8();
                assert_eq!((rgba.width(), rgba.height()), (32, 24));
                assert_eq!(rgba.get_pixel(4, 12)[3], 0);
                assert_eq!(rgba.get_pixel(24, 12)[3], 255);
                assert_eq!(rgba.get_pixel(24, 12)[0], 24);
            }
        }
    }

    #[test]
    fn downscales_existing_png_into_proxy() {
        let src = make_png(640, 320);
        let proxy = downscale_png_proxy(&src, 160);
        assert!(proxy.is_ok());
        if let Ok(bytes) = proxy {
            let decoded = image::load_from_memory_with_format(&bytes, ImageFormat::Png);
            assert!(decoded.is_ok());
            if let Ok(img) = decoded {
                assert_eq!((img.width(), img.height()), (160, 80));
            }
        }
    }

    #[test]
    fn validates_inpaint_mask_coverage_and_empty_rejection() {
        let empty = RgbaImage::from_pixel(40, 40, image::Rgba([0, 0, 0, 0]));
        let mut empty_bytes = Vec::new();
        let _ = image::codecs::png::PngEncoder::new(&mut empty_bytes).write_image(
            empty.as_raw(),
            40,
            40,
            image::ExtendedColorType::Rgba8,
        );
        assert!(matches!(
            validate_inpaint_mask_png(&empty_bytes, 35),
            Err(AppError::UnprocessableEntity {
                code: "EMPTY_INPAINT_MASK",
                ..
            })
        ));

        let partial = RgbaImage::from_fn(40, 40, |x, y| {
            if x < 10 && y < 40 {
                image::Rgba([255, 255, 255, 255])
            } else {
                image::Rgba([0, 0, 0, 0])
            }
        });
        let mut partial_bytes = Vec::new();
        let _ = image::codecs::png::PngEncoder::new(&mut partial_bytes).write_image(
            partial.as_raw(),
            40,
            40,
            image::ExtendedColorType::Rgba8,
        );
        // 25% coverage: ok com limite 35%, bloqueia com limite 20%.
        assert!(validate_inpaint_mask_png(&partial_bytes, 35).is_ok());
        assert!(matches!(
            validate_inpaint_mask_png(&partial_bytes, 20),
            Err(AppError::UnprocessableEntity {
                code: "INPAINT_MASK_TOO_LARGE",
                ..
            })
        ));
    }

    #[test]
    fn composes_patch_preserving_outer_pixels() {
        let src = make_png(32, 32);
        let patch = RgbaImage::from_fn(8, 8, |x, _| {
            if x < 4 {
                image::Rgba([200, 10, 10, 255])
            } else {
                image::Rgba([200, 10, 10, 0])
            }
        });
        let mut patch_bytes = Vec::new();
        let _ = image::codecs::png::PngEncoder::new(&mut patch_bytes).write_image(
            patch.as_raw(),
            8,
            8,
            image::ExtendedColorType::Rgba8,
        );

        let composed = compose_patch_png(&src, &patch_bytes, 10, 10);
        assert!(composed.is_ok());
        if let Ok(bytes) = composed {
            let img = image::load_from_memory_with_format(&bytes, ImageFormat::Png);
            assert!(img.is_ok());
            if let Ok(decoded) = img {
                let rgba = decoded.to_rgba8();
                assert_eq!(rgba.get_pixel(11, 12)[0], 200);
                assert_eq!(rgba.get_pixel(16, 12)[0], 16);
                assert_eq!(rgba.get_pixel(2, 2)[0], 2);
            }
        }
    }
}
