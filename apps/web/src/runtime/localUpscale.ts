/**
 * Fallback local leve de Upscale em tiles (sem IA):
 * interpolação de alta qualidade via Canvas 2D (`imageSmoothingQuality = "high"`)
 * com padding entre tiles e Unsharp Mask sutil opcional para evitar emendas visíveis.
 */

export const LOCAL_UPSCALE_MODEL_ID = "local-tiled-bicubic-unsharp";
export const LOCAL_UPSCALE_MODEL_VERSION = "1.0";
export const DEFAULT_LOCAL_UPSCALE_TILE_SIZE = 512;
export const DEFAULT_LOCAL_UPSCALE_SHARPEN_AMOUNT = 0.35;
export const DEFAULT_LOCAL_UPSCALE_SHARPEN_THRESHOLD = 4;
export const MAX_LOCAL_UPSCALE_EDGE = 8192;
export const MAX_LOCAL_UPSCALE_PIXELS = 32_000_000;

export interface LocalUpscaleTile {
  dstX: number;
  dstY: number;
  dstW: number;
  dstH: number;
  padLeft: number;
  padTop: number;
  padRight: number;
  padBottom: number;
}

export type LocalUpscaleBoundsResult =
  | { ok: true; outWidth: number; outHeight: number }
  | { ok: false; reason: "exceeds_tier" | "exceeds_browser_limit" };

export function validateLocalUpscaleBounds(
  srcWidth: number,
  srcHeight: number,
  scaleFactor: 2 | 4,
  maxMegapixels?: number,
): LocalUpscaleBoundsResult {
  const outWidth = Math.max(1, Math.round(srcWidth * scaleFactor));
  const outHeight = Math.max(1, Math.round(srcHeight * scaleFactor));
  const totalPixels = outWidth * outHeight;

  if (
    typeof maxMegapixels === "number" &&
    maxMegapixels > 0 &&
    totalPixels > maxMegapixels * 1_000_000
  ) {
    return { ok: false, reason: "exceeds_tier" };
  }
  if (
    outWidth > MAX_LOCAL_UPSCALE_EDGE ||
    outHeight > MAX_LOCAL_UPSCALE_EDGE ||
    totalPixels > MAX_LOCAL_UPSCALE_PIXELS
  ) {
    return { ok: false, reason: "exceeds_browser_limit" };
  }
  return { ok: true, outWidth, outHeight };
}

/**
 * Particiona a imagem de saída em tiles não sobrepostos com padding clampado
 * para permitir Unsharp Mask 3x3 contínuo sem emendas.
 */
export function planUpscaleTiles(
  outWidth: number,
  outHeight: number,
  tileSize = DEFAULT_LOCAL_UPSCALE_TILE_SIZE,
  pad = 4,
): LocalUpscaleTile[] {
  if (outWidth <= 0 || outHeight <= 0) return [];
  const safeTile = Math.max(16, Math.round(tileSize));
  const safePad = Math.max(0, Math.round(pad));
  const tiles: LocalUpscaleTile[] = [];

  for (let y = 0; y < outHeight; y += safeTile) {
    const dstH = Math.min(safeTile, outHeight - y);
    const padTop = Math.min(safePad, y);
    const padBottom = Math.min(safePad, outHeight - (y + dstH));
    for (let x = 0; x < outWidth; x += safeTile) {
      const dstW = Math.min(safeTile, outWidth - x);
      const padLeft = Math.min(safePad, x);
      const padRight = Math.min(safePad, outWidth - (x + dstW));
      tiles.push({ dstX: x, dstY: y, dstW, dstH, padLeft, padTop, padRight, padBottom });
    }
  }
  return tiles;
}

/**
 * Aplica Unsharp Mask 3x3 ([1,2,1;2,4,2;1,2,1]/16) apenas nos canais RGB,
 * preservando o canal alpha e ignorando variações sutis abaixo de `threshold`.
 */
export function applyUnsharpMaskRgba(
  rgba: Uint8ClampedArray,
  width: number,
  height: number,
  amount = DEFAULT_LOCAL_UPSCALE_SHARPEN_AMOUNT,
  threshold = DEFAULT_LOCAL_UPSCALE_SHARPEN_THRESHOLD,
): Uint8ClampedArray {
  const out = new Uint8ClampedArray(rgba);
  if (width < 3 || height < 3 || amount <= 0) {
    return out;
  }

  for (let y = 1; y < height - 1; y += 1) {
    for (let x = 1; x < width - 1; x += 1) {
      const centerOff = (y * width + x) * 4;
      for (let c = 0; c < 3; c += 1) {
        const tl = rgba[((y - 1) * width + (x - 1)) * 4 + c] ?? 0;
        const tc = rgba[((y - 1) * width + x) * 4 + c] ?? 0;
        const tr = rgba[((y - 1) * width + (x + 1)) * 4 + c] ?? 0;
        const ml = rgba[(y * width + (x - 1)) * 4 + c] ?? 0;
        const mc = rgba[centerOff + c] ?? 0;
        const mr = rgba[(y * width + (x + 1)) * 4 + c] ?? 0;
        const bl = rgba[((y + 1) * width + (x - 1)) * 4 + c] ?? 0;
        const bc = rgba[((y + 1) * width + x) * 4 + c] ?? 0;
        const br = rgba[((y + 1) * width + (x + 1)) * 4 + c] ?? 0;

        const blur = (tl + 2 * tc + tr + 2 * ml + 4 * mc + 2 * mr + bl + 2 * bc + br) / 16;
        const diff = mc - blur;
        if (Math.abs(diff) < threshold) {
          continue;
        }
        const sharpened = Math.round(mc + diff * amount);
        out[centerOff + c] = Math.min(255, Math.max(0, sharpened));
      }
      // Preserva alpha original sem alteração.
      out[centerOff + 3] = rgba[centerOff + 3] ?? 255;
    }
  }
  return out;
}

export interface LocalUpscaleOptions {
  sharpen?: boolean;
  sharpenAmount?: number;
  maxMegapixels?: number;
  proxyMaxEdge?: number;
  onProgress?: (stage: string, percent: number) => void;
}

export interface LocalUpscaleOutput {
  blob: Blob;
  url: string;
  proxyUrl: string;
  width: number;
  height: number;
  sharpened: boolean;
}

export class LocalUpscaleLimitError extends Error {
  public readonly messageKey: string;

  constructor(messageKey: string, message: string) {
    super(message);
    this.name = "LocalUpscaleLimitError";
    this.messageKey = messageKey;
  }
}

export async function runLocalTiledUpscale(
  source: Blob,
  scaleFactor: 2 | 4,
  options?: LocalUpscaleOptions,
): Promise<LocalUpscaleOutput> {
  const sharpen = options?.sharpen ?? true;
  const sharpenAmount = options?.sharpenAmount ?? DEFAULT_LOCAL_UPSCALE_SHARPEN_AMOUNT;
  const proxyMaxEdge = options?.proxyMaxEdge ?? 1600;

  options?.onProgress?.("local_tiled_upscale", 5);
  const srcBitmap = await createImageBitmap(source);
  try {
    const bounds = validateLocalUpscaleBounds(
      srcBitmap.width,
      srcBitmap.height,
      scaleFactor,
      options?.maxMegapixels,
    );
    if (!bounds.ok) {
      if (bounds.reason === "exceeds_tier") {
        throw new LocalUpscaleLimitError(
          "errors.job.upscaleExceedsTier",
          "Upscale local excede o limite de megapixels do plano atual.",
        );
      }
      throw new LocalUpscaleLimitError(
        "errors.upscale.browserLimitExceeded",
        "Upscale local excede o limite seguro de memória do navegador.",
      );
    }

    const { outWidth, outHeight } = bounds;
    const outCanvas = document.createElement("canvas");
    outCanvas.width = outWidth;
    outCanvas.height = outHeight;
    const outCtx = outCanvas.getContext("2d");
    if (!outCtx) {
      throw new Error("Contexto 2D indisponível para upscale local");
    }

    const tiles = planUpscaleTiles(outWidth, outHeight, DEFAULT_LOCAL_UPSCALE_TILE_SIZE, 4);
    const tileCanvas = document.createElement("canvas");

    for (let i = 0; i < tiles.length; i += 1) {
      const tile = tiles[i];
      if (!tile) continue;
      const paddedW = tile.padLeft + tile.dstW + tile.padRight;
      const paddedH = tile.padTop + tile.dstH + tile.padBottom;
      if (tileCanvas.width !== paddedW || tileCanvas.height !== paddedH) {
        tileCanvas.width = paddedW;
        tileCanvas.height = paddedH;
      }
      const tctx = tileCanvas.getContext("2d", { willReadFrequently: sharpen });
      if (!tctx) {
        throw new Error("Contexto 2D indisponível para tile de upscale");
      }

      const srcX = (tile.dstX - tile.padLeft) / scaleFactor;
      const srcY = (tile.dstY - tile.padTop) / scaleFactor;
      const srcW = paddedW / scaleFactor;
      const srcH = paddedH / scaleFactor;

      tctx.clearRect(0, 0, paddedW, paddedH);
      tctx.imageSmoothingEnabled = true;
      tctx.imageSmoothingQuality = "high";
      tctx.drawImage(srcBitmap, srcX, srcY, srcW, srcH, 0, 0, paddedW, paddedH);

      if (sharpen) {
        const imgData = tctx.getImageData(0, 0, paddedW, paddedH);
        const sharpened = applyUnsharpMaskRgba(imgData.data, paddedW, paddedH, sharpenAmount);
        imgData.data.set(sharpened);
        tctx.putImageData(imgData, 0, 0);
      }

      outCtx.drawImage(
        tileCanvas,
        tile.padLeft,
        tile.padTop,
        tile.dstW,
        tile.dstH,
        tile.dstX,
        tile.dstY,
        tile.dstW,
        tile.dstH,
      );

      const pct = Math.min(88, 10 + Math.round(((i + 1) / tiles.length) * 78));
      options?.onProgress?.("local_tiled_upscale", pct);
      if ((i + 1) % 4 === 0 && i + 1 < tiles.length) {
        await new Promise<void>((resolve) => {
          window.setTimeout(resolve, 0);
        });
      }
    }

    options?.onProgress?.("local_tiled_upscale", 94);
    const fullBlob = await new Promise<Blob | null>((resolve) => {
      outCanvas.toBlob((b) => resolve(b), "image/png");
    });
    if (!fullBlob) {
      throw new Error("Falha ao codificar imagem ampliada em PNG");
    }

    // Gera proxy leve (<= proxyMaxEdge) para preview fluido no CanvasEngine.
    const longest = Math.max(outWidth, outHeight);
    let proxyBlob = fullBlob;
    if (longest > proxyMaxEdge) {
      const scale = proxyMaxEdge / longest;
      const pw = Math.max(1, Math.round(outWidth * scale));
      const ph = Math.max(1, Math.round(outHeight * scale));
      const proxyCanvas = document.createElement("canvas");
      proxyCanvas.width = pw;
      proxyCanvas.height = ph;
      const pctx = proxyCanvas.getContext("2d");
      if (pctx) {
        pctx.imageSmoothingEnabled = true;
        pctx.imageSmoothingQuality = "high";
        pctx.drawImage(outCanvas, 0, 0, pw, ph);
        const encodedProxy = await new Promise<Blob | null>((resolve) => {
          proxyCanvas.toBlob((b) => resolve(b), "image/png");
        });
        if (encodedProxy) {
          proxyBlob = encodedProxy;
        }
      }
    }

    const url = URL.createObjectURL(fullBlob);
    const proxyUrl = proxyBlob === fullBlob ? url : URL.createObjectURL(proxyBlob);
    return {
      blob: fullBlob,
      url,
      proxyUrl,
      width: outWidth,
      height: outHeight,
      sharpened: sharpen,
    };
  } finally {
    srcBitmap.close();
  }
}
