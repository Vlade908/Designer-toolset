/**
 * Smart Select (Varinha Inteligente) 100% client-side sem download de modelo:
 * BFS 4-conectado guiado por distância de cor perceptual + barreira de gradiente Sobel 3x3
 * com guarda obrigatória de área máxima e iterações para nunca travar a main thread.
 */

import { clampRect, type DirtyRect } from "./maskBrush";

export interface SmartSelectOptions {
  tolerance?: number;
  edgeThreshold?: number;
  maxAreaRatio?: number;
  maxIterations?: number;
  featherEdges?: boolean;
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

      const grad = sobelMagnitude(rgba, width, height, nx, ny);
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
