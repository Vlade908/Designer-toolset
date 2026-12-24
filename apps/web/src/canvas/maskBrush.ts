/**
 * Utilitários puros e sem DOM para o refino interativo de máscara alpha:
 * perfil radial por dureza (smoothstep), interpolação contínua de traço,
 * álgebra de DirtyRect, histórico Undo/Redo por recorte (dirty-rect patches)
 * e compositor de referência sem sangramento de cor (color bleed).
 */

export interface DirtyRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface MaskPatchData {
  width: number;
  height: number;
  data: Uint8ClampedArray;
}

export interface MaskPatchEntry {
  rect: DirtyRect;
  before: MaskPatchData;
  after: MaskPatchData;
  isReset?: boolean;
}

export interface MaskRefineState {
  isDirty: boolean;
  canUndo: boolean;
  canRedo: boolean;
  revision: number;
}

export const DEFAULT_REFINE_BRUSH_SIZE_PX = 28;
export const DEFAULT_REFINE_HARDNESS = 0.75;
export const MIN_REFINE_BRUSH_SIZE_PX = 4;
export const MAX_REFINE_BRUSH_SIZE_PX = 140;
export const MAX_REFINE_HISTORY_ENTRIES = 30;

export function clampRect(
  rect: DirtyRect,
  maxWidth: number,
  maxHeight: number,
): DirtyRect | null {
  if (maxWidth <= 0 || maxHeight <= 0) return null;
  const x0 = Math.max(0, Math.floor(rect.x));
  const y0 = Math.max(0, Math.floor(rect.y));
  const x1 = Math.min(maxWidth, Math.ceil(rect.x + rect.width));
  const y1 = Math.min(maxHeight, Math.ceil(rect.y + rect.height));
  if (x1 <= x0 || y1 <= y0) return null;
  return { x: x0, y: y0, width: x1 - x0, height: y1 - y0 };
}

export function unionRect(a: DirtyRect | null, b: DirtyRect | null): DirtyRect | null {
  if (!a) return b ? { ...b } : null;
  if (!b) return { ...a };
  const x0 = Math.min(a.x, b.x);
  const y0 = Math.min(a.y, b.y);
  const x1 = Math.max(a.x + a.width, b.x + b.width);
  const y1 = Math.max(a.y + a.height, b.y + b.height);
  return { x: x0, y: y0, width: x1 - x0, height: y1 - y0 };
}

export function computeStrokeBounds(
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  radiusPx: number,
  maxWidth: number,
  maxHeight: number,
): DirtyRect | null {
  const pad = Math.max(1, radiusPx) + 2;
  const minX = Math.min(x0, x1) - pad;
  const minY = Math.min(y0, y1) - pad;
  const maxX = Math.max(x0, x1) + pad;
  const maxY = Math.max(y0, y1) + pad;
  return clampRect(
    { x: minX, y: minY, width: maxX - minX, height: maxY - minY },
    maxWidth,
    maxHeight,
  );
}

/**
 * Calcula a opacidade [0, 1] do pincel radial com decaimento smoothstep controlado pela dureza.
 */
export function computeBrushAlpha(normalizedDist: number, hardness: number): number {
  const h = Math.min(1, Math.max(0, Number.isFinite(hardness) ? hardness : DEFAULT_REFINE_HARDNESS));
  if (!Number.isFinite(normalizedDist) || normalizedDist >= 1) return 0;
  if (normalizedDist <= h) return 1;
  const t = (normalizedDist - h) / Math.max(1e-6, 1 - h);
  return 1 - t * t * (3 - 2 * t);
}

/**
 * Gera um stamp RGBA cacheável.
 * - "restore": RGB sempre (255, 255, 255) para evitar halo escuro; apenas alpha varia.
 * - "erase": RGB (0, 0, 0) para composição `destination-out`.
 */
export function buildBrushStampRgba(
  diameterPx: number,
  hardness: number,
  mode: "restore" | "erase",
): { size: number; data: Uint8ClampedArray } {
  const size = Math.max(2, Math.ceil(diameterPx));
  const data = new Uint8ClampedArray(size * size * 4);
  const radius = size / 2;
  const channel = mode === "restore" ? 255 : 0;

  for (let y = 0; y < size; y += 1) {
    const dy = y + 0.5 - radius;
    const row = y * size * 4;
    for (let x = 0; x < size; x += 1) {
      const dx = x + 0.5 - radius;
      const dist = Math.hypot(dx, dy) / radius;
      const alpha = Math.round(computeBrushAlpha(dist, hardness) * 255);
      const off = row + x * 4;
      data[off] = channel;
      data[off + 1] = channel;
      data[off + 2] = channel;
      data[off + 3] = alpha;
    }
  }
  return { size, data };
}

/**
 * Interpola pontos ao longo de um segmento de traço para manter pinceladas contínuas em 60fps.
 */
export function interpolateStrokePoints(
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  stepPx: number,
): Array<{ x: number; y: number }> {
  const safeStep = Math.max(1, stepPx);
  const dist = Math.hypot(x1 - x0, y1 - y0);
  if (dist < 1e-3) {
    return [{ x: x1, y: y1 }];
  }
  const steps = Math.max(1, Math.ceil(dist / safeStep));
  const pts: Array<{ x: number; y: number }> = [];
  for (let i = 1; i <= steps; i += 1) {
    const t = i / steps;
    pts.push({
      x: x0 + (x1 - x0) * t,
      y: y0 + (y1 - y0) * t,
    });
  }
  return pts;
}

/**
 * Pilha de Undo/Redo baseada em dirty-rect patches (evita clonar a máscara inteira por traço).
 * Entradas com `isReset: true` marcam `isDirty = false` enquanto continuam reversíveis via Undo.
 */
export class MaskPatchHistory {
  private entries: MaskPatchEntry[] = [];
  private cursor = -1;
  private rev = 0;
  private readonly maxEntries: number;

  constructor(maxEntries = MAX_REFINE_HISTORY_ENTRIES) {
    this.maxEntries = Math.max(1, maxEntries);
  }

  public get canUndo(): boolean {
    return this.cursor >= 0;
  }

  public get canRedo(): boolean {
    return this.cursor < this.entries.length - 1;
  }

  public get isDirty(): boolean {
    if (this.cursor < 0) return false;
    return !this.entries[this.cursor]?.isReset;
  }

  public get revision(): number {
    return this.rev;
  }

  public get length(): number {
    return this.entries.length;
  }

  public state(): MaskRefineState {
    return {
      isDirty: this.isDirty,
      canUndo: this.canUndo,
      canRedo: this.canRedo,
      revision: this.rev,
    };
  }

  public push(entry: MaskPatchEntry): void {
    if (this.cursor < this.entries.length - 1) {
      this.entries = this.entries.slice(0, this.cursor + 1);
    }
    this.entries.push(entry);
    if (this.entries.length > this.maxEntries) {
      const overflow = this.entries.length - this.maxEntries;
      this.entries.splice(0, overflow);
    }
    this.cursor = this.entries.length - 1;
    this.rev += 1;
  }

  public undo(): MaskPatchEntry | null {
    if (this.cursor < 0) return null;
    const entry = this.entries[this.cursor] ?? null;
    this.cursor -= 1;
    this.rev += 1;
    return entry;
  }

  public redo(): MaskPatchEntry | null {
    if (this.cursor >= this.entries.length - 1) return null;
    this.cursor += 1;
    const entry = this.entries[this.cursor] ?? null;
    this.rev += 1;
    return entry;
  }

  public clear(): void {
    this.entries = [];
    this.cursor = -1;
    this.rev += 1;
  }
}

/**
 * Compositor de referência puro: preserva integralmente o RGB da imagem original
 * e aplica apenas o canal alpha da máscara (zero sangramento/halo escuro em áreas restauradas).
 */
export function composeRgbaWithAlphaMask(
  srcRgba: Uint8ClampedArray,
  maskRgba: Uint8ClampedArray,
): Uint8ClampedArray {
  const len = Math.min(srcRgba.length, maskRgba.length);
  const out = new Uint8ClampedArray(len);
  for (let i = 0; i < len; i += 4) {
    out[i] = srcRgba[i] ?? 0;
    out[i + 1] = srcRgba[i + 1] ?? 0;
    out[i + 2] = srcRgba[i + 2] ?? 0;
    const srcA = srcRgba[i + 3] ?? 255;
    const maskA = maskRgba[i + 3] ?? 0;
    out[i + 3] = Math.round((srcA * maskA) / 255);
  }
  return out;
}
