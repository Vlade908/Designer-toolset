/**
 * Smart Select (Varinha Inteligente) 100% client-side sem download de modelo:
 * BFS 4-conectado guiado por distância de cor perceptual + barreira de gradiente Sobel 3x3
 * com guarda obrigatória de área máxima e iterações para nunca travar a main thread.
 */

import { clampRect, type DirtyRect, type MaskPatchHistory, unionRect } from "./maskBrush";

export type SmartSelectMode = "smart_restore" | "smart_erase";

export interface SmartSelectOptions {
  tolerance?: number;
  edgeThreshold?: number;
  maxAreaRatio?: number;
  maxIterations?: number;
  featherEdges?: boolean;
  sobelMap?: Uint8Array;
}

export interface SmartSelectCommitPatch {
  rect: DirtyRect;
  alpha: Uint8Array;
}

export interface SmartSelectResult {
  applied: boolean;
  hitLimit: boolean;
  pixelCount: number;
  rect: DirtyRect | null;
  alpha: Uint8Array | null;
}

export const DEFAULT_SMART_TOLERANCE = 24;
export const MIN_SMART_TOLERANCE = 5;
export const MAX_SMART_TOLERANCE = 80;
export const DEFAULT_SMART_EDGE_THRESHOLD = 42;
export const DEFAULT_SMART_MAX_AREA_RATIO = 0.45;
export const DEFAULT_SMART_MAX_ITERATIONS = 450_000;

function luminanceAt(
  rgba: Uint8ClampedArray,
  width: number,
  height: number,
  x: number,
  y: number,
): number {
  const cx = Math.min(width - 1, Math.max(0, x));
  const cy = Math.min(height - 1, Math.max(0, y));
  const off = (cy * width + cx) * 4;
  const r = rgba[off] ?? 0;
  const g = rgba[off + 1] ?? 0;
  const b = rgba[off + 2] ?? 0;
  return 0.299 * r + 0.587 * g + 0.114 * b;
}

/**
 * Magnitude do gradiente Sobel 3x3 normalizada aproximada em [0, 255].
 */
export function sobelMagnitude(
  rgba: Uint8ClampedArray,
  width: number,
  height: number,
  x: number,
  y: number,
): number {
  const tl = luminanceAt(rgba, width, height, x - 1, y - 1);
  const tc = luminanceAt(rgba, width, height, x, y - 1);
  const tr = luminanceAt(rgba, width, height, x + 1, y - 1);
  const ml = luminanceAt(rgba, width, height, x - 1, y);
  const mr = luminanceAt(rgba, width, height, x + 1, y);
  const bl = luminanceAt(rgba, width, height, x - 1, y + 1);
  const bc = luminanceAt(rgba, width, height, x, y + 1);
  const br = luminanceAt(rgba, width, height, x + 1, y + 1);

  const gx = -tl + tr - 2 * ml + 2 * mr - bl + br;
  const gy = -tl - 2 * tc - tr + bl + 2 * bc + br;
  return Math.hypot(gx, gy) * 0.25;
}

/**
 * Pré-computa o mapa de gradiente Sobel 3x3 (0..255) para reutilização O(1)
 * durante sessões de arraste da Varinha Inteligente.
 */
export function computeSobelGradientMap(
  rgba: Uint8ClampedArray,
  width: number,
  height: number,
): Uint8Array {
  const total = width * height;
  const map = new Uint8Array(total);
  if (width <= 0 || height <= 0 || rgba.length < total * 4) {
    return map;
  }
  const lum = new Float32Array(total);
  for (let i = 0; i < total; i += 1) {
    const off = i * 4;
    lum[i] =
      0.299 * (rgba[off] ?? 0) +
      0.587 * (rgba[off + 1] ?? 0) +
      0.114 * (rgba[off + 2] ?? 0);
  }
  for (let y = 0; y < height; y += 1) {
    const yUp = Math.max(0, y - 1) * width;
    const yMid = y * width;
    const yDn = Math.min(height - 1, y + 1) * width;
    for (let x = 0; x < width; x += 1) {
      const xL = Math.max(0, x - 1);
      const xR = Math.min(width - 1, x + 1);
      const tl = lum[yUp + xL] ?? 0;
      const tc = lum[yUp + x] ?? 0;
      const tr = lum[yUp + xR] ?? 0;
      const ml = lum[yMid + xL] ?? 0;
      const mr = lum[yMid + xR] ?? 0;
      const bl = lum[yDn + xL] ?? 0;
      const bc = lum[yDn + x] ?? 0;
      const br = lum[yDn + xR] ?? 0;
      const gx = -tl + tr - 2 * ml + 2 * mr - bl + br;
      const gy = -tl - 2 * tc - tr + bl + 2 * bc + br;
      map[yMid + x] = Math.min(255, Math.round(Math.hypot(gx, gy) * 0.25));
    }
  }
  return map;
}

function sampleSeedRgb(
  rgba: Uint8ClampedArray,
  width: number,
  height: number,
  sx: number,
  sy: number,
): [number, number, number] {
  let rSum = 0;
  let gSum = 0;
  let bSum = 0;
  let count = 0;
  for (let dy = -1; dy <= 1; dy += 1) {
    const ny = sy + dy;
    if (ny < 0 || ny >= height) continue;
    for (let dx = -1; dx <= 1; dx += 1) {
      const nx = sx + dx;
      if (nx < 0 || nx >= width) continue;
      const off = (ny * width + nx) * 4;
      rSum += rgba[off] ?? 0;
      gSum += rgba[off + 1] ?? 0;
      bSum += rgba[off + 2] ?? 0;
      count += 1;
    }
  }
  if (count === 0) return [0, 0, 0];
  return [rSum / count, gSum / count, bSum / count];
}

function perceptualColorDist(
  r0: number,
  g0: number,
  b0: number,
  r1: number,
  g1: number,
  b1: number,
): number {
  const dr = r1 - r0;
  const dg = g1 - g0;
  const db = b1 - b0;
  return Math.sqrt(0.3 * dr * dr + 0.59 * dg * dg + 0.11 * db * db);
}

/**
 * Executa crescimento de região a partir de (seedX, seedY) com proteção de borda Sobel
 * e encerramento seguro quando excede `maxAreaRatio` ou `maxIterations`.
 */
export function computeSmartSelectRegion(
  rgba: Uint8ClampedArray,
  width: number,
  height: number,
  seedX: number,
  seedY: number,
  options?: SmartSelectOptions,
): SmartSelectResult {
  const totalPixels = width * height;
  if (width <= 0 || height <= 0 || rgba.length < totalPixels * 4) {
    return { applied: false, hitLimit: false, pixelCount: 0, rect: null, alpha: null };
  }

  const sx = Math.min(width - 1, Math.max(0, Math.floor(seedX)));
  const sy = Math.min(height - 1, Math.max(0, Math.floor(seedY)));

  const tolerance = Math.min(
    MAX_SMART_TOLERANCE,
    Math.max(MIN_SMART_TOLERANCE, options?.tolerance ?? DEFAULT_SMART_TOLERANCE),
  );
  const edgeThreshold = Math.max(1, options?.edgeThreshold ?? DEFAULT_SMART_EDGE_THRESHOLD);
  const maxAreaRatio = Math.min(
    1,
    Math.max(0.01, options?.maxAreaRatio ?? DEFAULT_SMART_MAX_AREA_RATIO),
  );
  const maxPixels = Math.max(64, Math.floor(totalPixels * maxAreaRatio));
  const maxIter = Math.min(
    totalPixels * 2,
    Math.max(64, options?.maxIterations ?? DEFAULT_SMART_MAX_ITERATIONS),
  );
  const featherEdges = options?.featherEdges ?? true;

  const colorLimit = tolerance * 1.4;
  const [seedR, seedG, seedB] = sampleSeedRgb(rgba, width, height, sx, sy);

  const visited = new Uint8Array(totalPixels);
  const selected = new Uint8Array(totalPixels);
  const queueCap = Math.min(totalPixels, maxPixels + 4);
  const queue = new Int32Array(queueCap);

  const seedIdx = sy * width + sx;
  visited[seedIdx] = 1;
  selected[seedIdx] = 1;
  queue[0] = seedIdx;

  let head = 0;
  let tail = 1;
  let pixelCount = 1;
  let iterations = 0;

  let minX = sx;
  let minY = sy;
  let maxX = sx;
  let maxY = sy;

  while (head < tail) {
    iterations += 1;
    if (iterations > maxIter) {
      return { applied: false, hitLimit: true, pixelCount, rect: null, alpha: null };
    }

    const idx = queue[head] ?? 0;
    head += 1;
    const x = idx % width;
    const y = (idx - x) / width;

    const neighbors: [number, number][] = [
      [x - 1, y],
      [x + 1, y],
      [x, y - 1],
      [x, y + 1],
    ];

    for (let k = 0; k < 4; k += 1) {
      const nb = neighbors[k];
      if (!nb) continue;
      const nx = nb[0];
      const ny = nb[1];
      if (nx < 0 || nx >= width || ny < 0 || ny >= height) continue;
      const nIdx = ny * width + nx;
      if (visited[nIdx]) continue;
      visited[nIdx] = 1;

      const off = nIdx * 4;
      const nr = rgba[off] ?? 0;
      const ng = rgba[off + 1] ?? 0;
      const nbVal = rgba[off + 2] ?? 0;
      const dist = perceptualColorDist(seedR, seedG, seedB, nr, ng, nbVal);
      if (dist > colorLimit) continue;

      const grad =
        options?.sobelMap && options.sobelMap.length >= totalPixels
          ? (options.sobelMap[nIdx] ?? 0)
          : sobelMagnitude(rgba, width, height, nx, ny);
      if (grad >= edgeThreshold * 1.6 || (grad >= edgeThreshold && dist > colorLimit * 0.45)) {
        continue;
      }

      pixelCount += 1;
      if (pixelCount > maxPixels || tail >= queueCap) {
        return { applied: false, hitLimit: true, pixelCount, rect: null, alpha: null };
      }

      selected[nIdx] = 1;
      queue[tail] = nIdx;
      tail += 1;

      if (nx < minX) minX = nx;
      if (ny < minY) minY = ny;
      if (nx > maxX) maxX = nx;
      if (ny > maxY) maxY = ny;
    }
  }

  const rect = clampRect(
    {
      x: minX - 2,
      y: minY - 2,
      width: maxX - minX + 5,
      height: maxY - minY + 5,
    },
    width,
    height,
  );
  if (!rect) {
    return { applied: false, hitLimit: false, pixelCount: 0, rect: null, alpha: null };
  }

  const rw = rect.width;
  const rh = rect.height;
  const local = new Uint8Array(rw * rh);
  for (let ly = 0; ly < rh; ly += 1) {
    const gy = rect.y + ly;
    for (let lx = 0; lx < rw; lx += 1) {
      const gx = rect.x + lx;
      local[ly * rw + lx] = selected[gy * width + gx] ? 255 : 0;
    }
  }

  // Fechamento morfológico leve (1px) para preencher microfuros internos.
  const closed = new Uint8Array(local);
  for (let ly = 1; ly < rh - 1; ly += 1) {
    for (let lx = 1; lx < rw - 1; lx += 1) {
      const p = ly * rw + lx;
      if (local[p]) continue;
      let count = 0;
      if (local[p - 1]) count += 1;
      if (local[p + 1]) count += 1;
      if (local[p - rw]) count += 1;
      if (local[p + rw]) count += 1;
      if (count >= 3) {
        closed[p] = 255;
      }
    }
  }

  if (!featherEdges) {
    return { applied: true, hitLimit: false, pixelCount, rect, alpha: closed };
  }

  // Feathering suave 3x3 [1, 2, 1]/4 apenas em pixels de borda.
  const alpha = new Uint8Array(closed);
  for (let ly = 1; ly < rh - 1; ly += 1) {
    for (let lx = 1; lx < rw - 1; lx += 1) {
      const p = ly * rw + lx;
      const c = closed[p] ?? 0;
      const hasDiffNeighbor =
        closed[p - 1] !== c ||
        closed[p + 1] !== c ||
        closed[p - rw] !== c ||
        closed[p + rw] !== c;
      if (!hasDiffNeighbor) continue;

      const sum =
        (closed[p - rw - 1] ?? 0) +
        2 * (closed[p - rw] ?? 0) +
        (closed[p - rw + 1] ?? 0) +
        2 * (closed[p - 1] ?? 0) +
        4 * c +
        2 * (closed[p + 1] ?? 0) +
        (closed[p + rw - 1] ?? 0) +
        2 * (closed[p + rw] ?? 0) +
        (closed[p + rw + 1] ?? 0);
      alpha[p] = Math.round(sum / 16);
    }
  }

  return { applied: true, hitLimit: false, pixelCount, rect, alpha };
}

/**
 * Sessão interativa de seleção por arraste (acumula sementes sem mutar a máscara de trabalho
 * nem registrar Undo/Redo até `pointerup`).
 */
export class SmartSelectSession {
  public readonly mode: SmartSelectMode;
  private readonly rgba: Uint8ClampedArray;
  private readonly width: number;
  private readonly height: number;
  private readonly options: SmartSelectOptions;
  private readonly maxPixels: number;
  private accumulated: Uint8Array;
  private rect: DirtyRect | null = null;
  private selectedPixelCount = 0;
  private hitLimitFlag = false;
  private lastSeedX = Number.NEGATIVE_INFINITY;
  private lastSeedY = Number.NEGATIVE_INFINITY;

  constructor(
    rgba: Uint8ClampedArray,
    width: number,
    height: number,
    mode: SmartSelectMode,
    options?: SmartSelectOptions,
  ) {
    this.rgba = rgba;
    this.width = width;
    this.height = height;
    this.mode = mode;
    this.options = options ?? {};
    const ratio = Math.min(
      1,
      Math.max(0.01, this.options.maxAreaRatio ?? DEFAULT_SMART_MAX_AREA_RATIO),
    );
    this.maxPixels = Math.max(64, Math.floor(width * height * ratio));
    this.accumulated = new Uint8Array(width * height);
  }

  public get hitLimit(): boolean {
    return this.hitLimitFlag;
  }

  public get selectionRect(): DirtyRect | null {
    return this.rect ? { ...this.rect } : null;
  }

  public get pixelCount(): number {
    return this.selectedPixelCount;
  }

  public addSeed(
    seedX: number,
    seedY: number,
    force = false,
  ): { changed: boolean; hitLimit: boolean } {
    if (this.width <= 0 || this.height <= 0) {
      return { changed: false, hitLimit: false };
    }
    const sx = Math.min(this.width - 1, Math.max(0, Math.floor(seedX)));
    const sy = Math.min(this.height - 1, Math.max(0, Math.floor(seedY)));

    if (!force) {
      const dist = Math.hypot(sx - this.lastSeedX, sy - this.lastSeedY);
      if (dist < 4) {
        return { changed: false, hitLimit: false };
      }
      if ((this.accumulated[sy * this.width + sx] ?? 0) >= 200) {
        this.lastSeedX = sx;
        this.lastSeedY = sy;
        return { changed: false, hitLimit: false };
      }
    }

    this.lastSeedX = sx;
    this.lastSeedY = sy;

    const res = computeSmartSelectRegion(
      this.rgba,
      this.width,
      this.height,
      sx,
      sy,
      this.options,
    );
    if (res.hitLimit) {
      this.hitLimitFlag = true;
      return { changed: false, hitLimit: true };
    }
    if (!res.applied || !res.rect || !res.alpha) {
      return { changed: false, hitLimit: false };
    }

    const r = res.rect;
    const sel = res.alpha;
    let added = 0;
    for (let ly = 0; ly < r.height; ly += 1) {
      const rowOffset = (r.y + ly) * this.width + r.x;
      const selRow = ly * r.width;
      for (let lx = 0; lx < r.width; lx += 1) {
        const prev = this.accumulated[rowOffset + lx] ?? 0;
        const next = sel[selRow + lx] ?? 0;
        if (prev < 128 && next >= 128) {
          added += 1;
        }
      }
    }
    if (this.selectedPixelCount + added > this.maxPixels) {
      this.hitLimitFlag = true;
      return { changed: false, hitLimit: true };
    }

    let changed = false;
    for (let ly = 0; ly < r.height; ly += 1) {
      const rowOffset = (r.y + ly) * this.width + r.x;
      const selRow = ly * r.width;
      for (let lx = 0; lx < r.width; lx += 1) {
        const idx = rowOffset + lx;
        const prev = this.accumulated[idx] ?? 0;
        const next = sel[selRow + lx] ?? 0;
        if (next > prev) {
          this.accumulated[idx] = next;
          changed = true;
        }
      }
    }

    if (changed) {
      this.selectedPixelCount += added;
      this.rect = unionRect(this.rect, r);
    }
    return { changed, hitLimit: false };
  }

  /**
   * Constrói overlay RGBA somente no recorte `this.rect` com cor/hachura e contorno tracejado
   * distintos para Restaurar (esmeralda) vs Apagar (vermelho).
   */
  public buildPreviewOverlayRgba(): { rect: DirtyRect; data: Uint8ClampedArray } | null {
    if (!this.rect) return null;
    const r = this.rect;
    const data = new Uint8ClampedArray(r.width * r.height * 4);

    const isRestore = this.mode === "smart_restore";
    const cr = isRestore ? 34 : 239;
    const cg = isRestore ? 197 : 68;
    const cb = isRestore ? 94 : 68;

    for (let ly = 0; ly < r.height; ly += 1) {
      const gy = r.y + ly;
      const rowOffset = gy * this.width + r.x;
      for (let lx = 0; lx < r.width; lx += 1) {
        const gx = r.x + lx;
        const a = this.accumulated[rowOffset + lx] ?? 0;
        if (a < 32) continue;

        const left = gx > 0 ? (this.accumulated[gy * this.width + gx - 1] ?? 0) : 0;
        const right =
          gx + 1 < this.width ? (this.accumulated[gy * this.width + gx + 1] ?? 0) : 0;
        const up = gy > 0 ? (this.accumulated[(gy - 1) * this.width + gx] ?? 0) : 0;
        const down =
          gy + 1 < this.height ? (this.accumulated[(gy + 1) * this.width + gx] ?? 0) : 0;
        const isEdge = a >= 128 && (left < 128 || right < 128 || up < 128 || down < 128);

        const off = (ly * r.width + lx) * 4;
        if (isEdge) {
          const dashOn = (gx + gy) % 8 < 4;
          if (dashOn) {
            data[off] = 250;
            data[off + 1] = 250;
            data[off + 2] = 250;
            data[off + 3] = 245;
          } else {
            data[off] = cr;
            data[off + 1] = cg;
            data[off + 2] = cb;
            data[off + 3] = 255;
          }
        } else {
          const hatch = isRestore ? (gx + gy) % 8 === 0 : (gx - gy + 8192) % 8 === 0;
          data[off] = cr;
          data[off + 1] = cg;
          data[off + 2] = cb;
          data[off + 3] = hatch ? 92 : 56;
        }
      }
    }

    return { rect: { ...r }, data };
  }

  public buildCommitPatch(): SmartSelectCommitPatch | null {
    if (!this.rect || this.selectedPixelCount <= 0) return null;
    const r = this.rect;
    const alpha = new Uint8Array(r.width * r.height);
    for (let ly = 0; ly < r.height; ly += 1) {
      const rowOffset = (r.y + ly) * this.width + r.x;
      const dstRow = ly * r.width;
      for (let lx = 0; lx < r.width; lx += 1) {
        alpha[dstRow + lx] = this.accumulated[rowOffset + lx] ?? 0;
      }
    }
    return { rect: { ...r }, alpha };
  }

  public cancel(): void {
    this.accumulated.fill(0);
    this.rect = null;
    this.selectedPixelCount = 0;
    this.hitLimitFlag = false;
    this.lastSeedX = Number.NEGATIVE_INFINITY;
    this.lastSeedY = Number.NEGATIVE_INFINITY;
  }
}

/**
 * Aplica um commit consolidado da Varinha Inteligente em um buffer RGBA de máscara
 * e registra exatamente 1 entrada de Undo/Redo por dirty rect no `MaskPatchHistory`.
 */
export function applySmartSelectCommitToBuffer(
  maskRgba: Uint8ClampedArray,
  width: number,
  height: number,
  commit: SmartSelectCommitPatch,
  mode: SmartSelectMode,
  history: MaskPatchHistory,
): boolean {
  const r = clampRect(commit.rect, width, height);
  if (!r || commit.alpha.length < r.width * r.height) return false;

  const patchLen = r.width * r.height * 4;
  const beforeData = new Uint8ClampedArray(patchLen);
  const afterData = new Uint8ClampedArray(patchLen);

  for (let ly = 0; ly < r.height; ly += 1) {
    const gy = r.y + ly;
    for (let lx = 0; lx < r.width; lx += 1) {
      const gx = r.x + lx;
      const globalOff = (gy * width + gx) * 4;
      const localIdx = ly * r.width + lx;
      const localOff = localIdx * 4;

      const br = maskRgba[globalOff] ?? 255;
      const bg = maskRgba[globalOff + 1] ?? 255;
      const bb = maskRgba[globalOff + 2] ?? 255;
      const ba = maskRgba[globalOff + 3] ?? 0;
      beforeData[localOff] = br;
      beforeData[localOff + 1] = bg;
      beforeData[localOff + 2] = bb;
      beforeData[localOff + 3] = ba;

      const selA = commit.alpha[localIdx] ?? 0;
      const nextA =
        mode === "smart_restore"
          ? Math.max(ba, selA)
          : Math.round(ba * (1 - selA / 255));

      afterData[localOff] = 255;
      afterData[localOff + 1] = 255;
      afterData[localOff + 2] = 255;
      afterData[localOff + 3] = nextA;

      maskRgba[globalOff] = 255;
      maskRgba[globalOff + 1] = 255;
      maskRgba[globalOff + 2] = 255;
      maskRgba[globalOff + 3] = nextA;
    }
  }

  history.push({
    rect: r,
    before: { width: r.width, height: r.height, data: beforeData },
    after: { width: r.width, height: r.height, data: afterData },
  });
  return true;
}
