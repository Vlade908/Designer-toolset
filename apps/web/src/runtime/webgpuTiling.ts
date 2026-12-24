/**
 * Utilitários puros e sem DOM para inferência WebGPU em tiles (Real-ESRGAN)
 * e ROI crop-and-composite (LaMa) no navegador.
 */

import type { NormalizedRoi } from "../document/types";
import { float16BitsToFloat32 } from "./maskPostprocess";

export interface TileCoord {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
  width: number;
  height: number;
}

export interface InpaintRoiBox {
  left: number;
  top: number;
  width: number;
  height: number;
}

function axisStarts(length: number, tileSize: number, overlap: number): number[] {
  if (length <= tileSize) return [0];
  const stride = Math.max(1, tileSize - overlap);
  const starts: number[] = [];
  let pos = 0;
  while (true) {
    if (pos + tileSize >= length) {
      const last = Math.max(0, length - tileSize);
      if (starts.length === 0 || starts[starts.length - 1] !== last) {
        starts.push(last);
      }
      break;
    }
    starts.push(pos);
    pos += stride;
  }
  return starts;
}

/**
 * Gera grade determinística de tiles cobrindo 100% da imagem sem esticar bordas.
 */
export function computeWebGpuTileGrid(
  width: number,
  height: number,
  tileSize = 128,
  overlap = 16,
): TileCoord[] {
  if (width < 1 || height < 1) return [];
  const safeTile = Math.max(16, Math.round(tileSize));
  const safeOverlap = Math.max(0, Math.min(Math.round(overlap), Math.floor(safeTile / 2)));

  const xs = axisStarts(width, safeTile, safeOverlap);
  const ys = axisStarts(height, safeTile, safeOverlap);
  const tiles: TileCoord[] = [];
  for (const y0 of ys) {
    const y1 = Math.min(height, y0 + safeTile);
    for (const x0 of xs) {
      const x1 = Math.min(width, x0 + safeTile);
      tiles.push({ x0, y0, x1, y1, width: x1 - x0, height: y1 - y0 });
    }
  }
  return tiles;
}

/**
 * Janela 2D Hann (raised-cosine) aplicada apenas nas bordas internas de sobreposição.
 */
export function makeHannFeatherWeight2d(
  tileW: number,
  tileH: number,
  overlapOut: number,
  neighbors: { hasLeft: boolean; hasTop: boolean; hasRight: boolean; hasBottom: boolean },
): Float32Array {
  const wx = new Float32Array(tileW).fill(1);
  const wy = new Float32Array(tileH).fill(1);

  const fadeX = Math.min(Math.max(0, overlapOut), Math.floor(tileW / 2));
  if (fadeX > 0) {
    const ramp = new Float32Array(fadeX);
    for (let i = 0; i < fadeX; i += 1) {
      const v = 0.5 * (1 - Math.cos((Math.PI * (i + 0.5)) / fadeX));
      ramp[i] = Math.max(1e-3, v);
    }
    if (neighbors.hasLeft) {
      for (let i = 0; i < fadeX; i += 1) {
        wx[i] = (wx[i] ?? 1) * (ramp[i] ?? 1);
      }
    }
    if (neighbors.hasRight) {
      for (let i = 0; i < fadeX; i += 1) {
        const idx = tileW - fadeX + i;
        wx[idx] = (wx[idx] ?? 1) * (ramp[fadeX - 1 - i] ?? 1);
      }
    }
  }

  const fadeY = Math.min(Math.max(0, overlapOut), Math.floor(tileH / 2));
  if (fadeY > 0) {
    const ramp = new Float32Array(fadeY);
    for (let i = 0; i < fadeY; i += 1) {
      const v = 0.5 * (1 - Math.cos((Math.PI * (i + 0.5)) / fadeY));
      ramp[i] = Math.max(1e-3, v);
    }
    if (neighbors.hasTop) {
      for (let i = 0; i < fadeY; i += 1) {
        wy[i] = (wy[i] ?? 1) * (ramp[i] ?? 1);
      }
    }
    if (neighbors.hasBottom) {
      for (let i = 0; i < fadeY; i += 1) {
        const idx = tileH - fadeY + i;
        wy[idx] = (wy[idx] ?? 1) * (ramp[fadeY - 1 - i] ?? 1);
      }
    }
  }

  const out = new Float32Array(tileW * tileH);
  for (let y = 0; y < tileH; y += 1) {
    const ry = wy[y] ?? 1;
    const row = y * tileW;
    for (let x = 0; x < tileW; x += 1) {
      out[row + x] = ry * (wx[x] ?? 1);
    }
  }
  return out;
}

/**
 * Acumulador float32 para costura suave (seam-free) de tiles escalados via janela Hann.
 */
export class HannTiledAccumulator {
  private readonly outWidth: number;
  private readonly outHeight: number;
  private readonly accum: Float32Array;
  private readonly weights: Float32Array;

  constructor(outWidth: number, outHeight: number) {
    this.outWidth = outWidth;
    this.outHeight = outHeight;
    this.accum = new Float32Array(outWidth * outHeight * 3);
    this.weights = new Float32Array(outWidth * outHeight);
  }

  public addTileRgbFloat(
    tileRgb01: Float32Array,
    tileW: number,
    tileH: number,
    outX0: number,
    outY0: number,
    weight2d: Float32Array,
  ): void {
    for (let ty = 0; ty < tileH; ty += 1) {
      const gy = outY0 + ty;
      if (gy < 0 || gy >= this.outHeight) continue;
      for (let tx = 0; tx < tileW; tx += 1) {
        const gx = outX0 + tx;
        if (gx < 0 || gx >= this.outWidth) continue;
        const tIdx = ty * tileW + tx;
        const w = weight2d[tIdx] ?? 1;
        const gIdx = gy * this.outWidth + gx;
        const srcOff = tIdx * 3;
        const dstOff = gIdx * 3;
        this.accum[dstOff] = (this.accum[dstOff] ?? 0) + (tileRgb01[srcOff] ?? 0) * w;
        this.accum[dstOff + 1] =
          (this.accum[dstOff + 1] ?? 0) + (tileRgb01[srcOff + 1] ?? 0) * w;
        this.accum[dstOff + 2] =
          (this.accum[dstOff + 2] ?? 0) + (tileRgb01[srcOff + 2] ?? 0) * w;
        this.weights[gIdx] = (this.weights[gIdx] ?? 0) + w;
      }
    }
  }

  public finalizeRgba(alphaChannel?: Uint8ClampedArray): Uint8ClampedArray {
    const total = this.outWidth * this.outHeight;
    const rgba = new Uint8ClampedArray(total * 4);
    for (let i = 0; i < total; i += 1) {
      const w = Math.max(1e-6, this.weights[i] ?? 0);
      const srcOff = i * 3;
      const dstOff = i * 4;
      const r = Math.min(1, Math.max(0, (this.accum[srcOff] ?? 0) / w));
      const g = Math.min(1, Math.max(0, (this.accum[srcOff + 1] ?? 0) / w));
      const b = Math.min(1, Math.max(0, (this.accum[srcOff + 2] ?? 0) / w));
      rgba[dstOff] = Math.round(r * 255);
      rgba[dstOff + 1] = Math.round(g * 255);
      rgba[dstOff + 2] = Math.round(b * 255);
      rgba[dstOff + 3] = alphaChannel ? (alphaChannel[i] ?? 255) : 255;
    }
    return rgba;
  }
}

/**
 * Expande ROI normalizado [0, 1] com padding e alinha largura/altura a múltiplos de 8.
 */
export function computeInpaintRoiBox(
  origW: number,
  origH: number,
  normalizedRoi: NormalizedRoi,
  paddingPx = 128,
): InpaintRoiBox {
  const safePad = Math.max(16, Math.round(paddingPx));
  const rx0 = Math.max(0, Math.floor(normalizedRoi.x * origW));
  const ry0 = Math.max(0, Math.floor(normalizedRoi.y * origH));
  const rx1 = Math.min(origW, Math.ceil((normalizedRoi.x + normalizedRoi.width) * origW));
  const ry1 = Math.min(origH, Math.ceil((normalizedRoi.y + normalizedRoi.height) * origH));

  let left = Math.max(0, rx0 - safePad);
  let top = Math.max(0, ry0 - safePad);
  const right = Math.min(origW, rx1 + safePad);
  const bottom = Math.min(origH, ry1 + safePad);

  const w = Math.max(8, right - left);
  const h = Math.max(8, bottom - top);
  const alignedW = Math.min(origW, Math.ceil(w / 8) * 8);
  const alignedH = Math.min(origH, Math.ceil(h / 8) * 8);

  if (left + alignedW > origW) left = Math.max(0, origW - alignedW);
  if (top + alignedH > origH) top = Math.max(0, origH - alignedH);

  return { left, top, width: alignedW, height: alignedH };
}

/**
 * Dilata 2px e aplica suavização separável apenas na borda externa da máscara ROI,
 * mantendo o núcleo em 255 e o fundo distante em 0.
 */
export function buildFeatheredMaskAlpha(
  maskU8: Uint8Array,
  width: number,
  height: number,
  featherPx = 8,
): Uint8Array {
  if (featherPx <= 0 || width < 3 || height < 3) {
    return new Uint8Array(maskU8);
  }
  const total = width * height;
  const dilated = new Uint8Array(total);
  const dilateR = 2;

  for (let y = 0; y < height; y += 1) {
    const y0 = Math.max(0, y - dilateR);
    const y1 = Math.min(height - 1, y + dilateR);
    for (let x = 0; x < width; x += 1) {
      const x0 = Math.max(0, x - dilateR);
      const x1 = Math.min(width - 1, x + dilateR);
      let maxV = 0;
      for (let ky = y0; ky <= y1; ky += 1) {
        const row = ky * width;
        for (let kx = x0; kx <= x1; kx += 1) {
          const v = maskU8[row + kx] ?? 0;
          if (v > maxV) maxV = v;
        }
      }
      dilated[y * width + x] = maxV;
    }
  }

  const r = Math.min(24, Math.max(1, Math.round(featherPx)));
  const horiz = new Float32Array(total);
  for (let y = 0; y < height; y += 1) {
    const row = y * width;
    for (let x = 0; x < width; x += 1) {
      const x0 = Math.max(0, x - r);
      const x1 = Math.min(width - 1, x + r);
      let sum = 0;
      for (let kx = x0; kx <= x1; kx += 1) {
        sum += dilated[row + kx] ?? 0;
      }
      horiz[row + x] = sum / (x1 - x0 + 1);
    }
  }

  const out = new Uint8Array(total);
  for (let y = 0; y < height; y += 1) {
    const y0 = Math.max(0, y - r);
    const y1 = Math.min(height - 1, y + r);
    const count = y1 - y0 + 1;
    const row = y * width;
    for (let x = 0; x < width; x += 1) {
      let sum = 0;
      for (let ky = y0; ky <= y1; ky += 1) {
        sum += horiz[ky * width + x] ?? 0;
      }
      const blurred = Math.round(sum / count);
      out[row + x] = Math.max(maskU8[row + x] ?? 0, blurred);
    }
  }
  return out;
}

/**
 * Converte buffer RGBA uint8 para tensor NCHW float32 em [0, 1] (Real-ESRGAN / LaMa).
 */
export function normalizeRgb01ToNchwFloat32(
  rgba: Uint8ClampedArray,
  width: number,
  height: number,
): Float32Array {
  const hw = width * height;
  const out = new Float32Array(3 * hw);
  for (let i = 0; i < hw; i += 1) {
    const base = i * 4;
    out[i] = (rgba[base] ?? 0) / 255;
    out[hw + i] = (rgba[base + 1] ?? 0) / 255;
    out[2 * hw + i] = (rgba[base + 2] ?? 0) / 255;
  }
  return out;
}

/**
 * Converte saída NCHW (1, 3, H, W) em float32 ou float16 (faixa [0,1] ou [0,255])
 * para buffer HWC float32 em [0, 1].
 */
export function decodeNchwRgbFloat(
  data: ArrayLike<number>,
  width: number,
  height: number,
  isFp16: boolean,
): Float32Array {
  const hw = width * height;
  const raw = new Float32Array(3 * hw);
  let maxVal = Number.NEGATIVE_INFINITY;

  for (let i = 0; i < 3 * hw; i += 1) {
    const v = isFp16 ? float16BitsToFloat32(data[i] ?? 0) : (data[i] ?? 0);
    const safe = Number.isFinite(v) ? v : 0;
    raw[i] = safe;
    if (safe > maxVal) maxVal = safe;
  }

  const scale = maxVal > 1.5 ? 1 / 255 : 1;
  const hwc = new Float32Array(3 * hw);
  for (let i = 0; i < hw; i += 1) {
    const off = i * 3;
    hwc[off] = Math.min(1, Math.max(0, (raw[i] ?? 0) * scale));
    hwc[off + 1] = Math.min(1, Math.max(0, (raw[hw + i] ?? 0) * scale));
    hwc[off + 2] = Math.min(1, Math.max(0, (raw[2 * hw + i] ?? 0) * scale));
  }
  return hwc;
}
