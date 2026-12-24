import type { NormalizedPoint, NormalizedRoi } from "../document/types";

export interface ViewportTransform {
  scale: number;
  offsetX: number;
  offsetY: number;
}

export type CompareViewMode = "after" | "before" | "split";
export type BackdropStyle = "checkerboard" | "dark" | "light";
export type ResultLayerKind = "mask" | "raster" | "patch";
export type CanvasTool = "pan" | "brush" | "eraser";

export interface PatchPlacement {
  offsetX: number;
  offsetY: number;
  width: number;
  height: number;
  originalWidth: number;
  originalHeight: number;
}

export interface MaskHistoryState {
  hasMask: boolean;
  canUndo: boolean;
  canRedo: boolean;
}

const MAX_MASK_HISTORY = 20;
const LOUPE_RADIUS = 48;
const LOUPE_ZOOM = 1.8;
const LOUPE_OFFSET_Y = 72;
export const MIN_BRUSH_CURSOR_RADIUS_PX = 3;

/**
 * Calcula o raio do anel de pré-visualização do pincel/borracha em pixels de tela,
 * escalado pelo zoom atual (`brushSizePx * zoomScale / 2`) e limitado a `[min, max]`.
 */
export function computeBrushPreviewRadius(
  brushSizePx: number,
  zoomScale: number,
  minRadiusPx = MIN_BRUSH_CURSOR_RADIUS_PX,
  maxRadiusPx = Number.POSITIVE_INFINITY,
): number {
  if (
    !Number.isFinite(brushSizePx) ||
    !Number.isFinite(zoomScale) ||
    brushSizePx <= 0 ||
    zoomScale <= 0
  ) {
    return minRadiusPx;
  }
  const raw = (brushSizePx * zoomScale) / 2;
  return Math.min(maxRadiusPx, Math.max(minRadiusPx, raw));
}

/**
 * Determina se o anel circular de pré-visualização do pincel/borracha deve ser exibido
 * para o ponteiro atual (mouse/caneta fora de gestos touch/pinch).
 */
export function shouldShowBrushCursor(
  tool: CanvasTool,
  hasImage: boolean,
  pointerActive: boolean,
  pointerType: string,
  isTouchPainting: boolean,
  activePointerCount: number,
): boolean {
  return (
    (tool === "brush" || tool === "eraser") &&
    hasImage &&
    pointerActive &&
    pointerType !== "touch" &&
    !isTouchPainting &&
    activePointerCount < 2
  );
}

export function clampUnit(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(1, Math.max(0, value));
}

export function clampSplitPosition(value: number): number {
  return clampUnit(value);
}

/**
 * Calcula o ROI normalizado [0, 1] que envolve todos os pixels pintados (alpha >= 128).
 */
export function computeNormalizedBoundsFromAlpha(
  rgbaData: Uint8ClampedArray,
  width: number,
  height: number,
): NormalizedRoi | null {
  if (width <= 0 || height <= 0 || rgbaData.length < width * height * 4) {
    return null;
  }
  let minX = width;
  let minY = height;
  let maxX = -1;
  let maxY = -1;

  for (let y = 0; y < height; y += 1) {
    const rowOffset = y * width * 4;
    for (let x = 0; x < width; x += 1) {
      const alpha = rgbaData[rowOffset + x * 4 + 3] ?? 0;
      if (alpha >= 128) {
        if (x < minX) minX = x;
        if (y < minY) minY = y;
        if (x > maxX) maxX = x;
        if (y > maxY) maxY = y;
      }
    }
  }

  if (maxX < minX || maxY < minY) {
    return null;
  }
  return {
    x: clampUnit(minX / width),
    y: clampUnit(minY / height),
    width: clampUnit((maxX + 1 - minX) / width),
    height: clampUnit((maxY + 1 - minY) / height),
  };
}

/**
 * Calcula escala uniforme e centralização para exibir a imagem inteira sem corte nem distorção.
 */
export function computeFitTransform(
  viewportWidth: number,
  viewportHeight: number,
  imageWidth: number,
  imageHeight: number,
  padding = 16,
): ViewportTransform {
  if (viewportWidth <= 0 || viewportHeight <= 0 || imageWidth <= 0 || imageHeight <= 0) {
    return { scale: 1, offsetX: 0, offsetY: 0 };
  }
  const safePadding = Math.min(padding, viewportWidth / 4, viewportHeight / 4);
  const availW = Math.max(1, viewportWidth - safePadding * 2);
  const availH = Math.max(1, viewportHeight - safePadding * 2);
  const scale = Math.min(availW / imageWidth, availH / imageHeight, 4);
  const offsetX = (viewportWidth - imageWidth * scale) / 2;
  const offsetY = (viewportHeight - imageHeight * scale) / 2;
  return { scale, offsetX, offsetY };
}

/**
 * Converte coordenadas de tela (relativas ao elemento canvas) para espaço normalizado [0.0, 1.0].
 */
export function screenToNormalized(
  screenX: number,
  screenY: number,
  transform: ViewportTransform,
  imageWidth: number,
  imageHeight: number,
): NormalizedPoint {
  if (transform.scale <= 0 || imageWidth <= 0 || imageHeight <= 0) {
    return { x: 0, y: 0 };
  }
  const imgX = (screenX - transform.offsetX) / transform.scale;
  const imgY = (screenY - transform.offsetY) / transform.scale;
  return {
    x: clampUnit(imgX / imageWidth),
    y: clampUnit(imgY / imageHeight),
  };
}

/**
 * Converte uma região normalizada [0.0, 1.0] para pixels reais da imagem original no servidor.
 */
export function normalizedRoiToPixels(
  roi: NormalizedRoi,
  originalWidth: number,
  originalHeight: number,
): { x: number; y: number; width: number; height: number } {
  const x0 = clampUnit(roi.x);
  const y0 = clampUnit(roi.y);
  const x1 = clampUnit(roi.x + Math.max(0, roi.width));
  const y1 = clampUnit(roi.y + Math.max(0, roi.height));
  const left = Math.round(x0 * originalWidth);
  const top = Math.round(y0 * originalHeight);
  const right = Math.round(x1 * originalWidth);
  const bottom = Math.round(y1 * originalHeight);
  return {
    x: left,
    y: top,
    width: Math.max(1, right - left),
    height: Math.max(1, bottom - top),
  };
}

/**
 * Motor imperativo de canvas em TypeScript puro (fora do ciclo de re-render do React).
 * Suporta proxy, pan/zoom/pinch, pintura de máscara com undo/redo, lupa touch
 * e composição não destrutiva de camadas `mask`, `raster` e `patch`.
 */
export class CanvasEngine {
  private readonly canvas: HTMLCanvasElement;
  private readonly ctx: CanvasRenderingContext2D | null;
  private proxyBitmap: ImageBitmap | null = null;
  private maskBitmap: ImageBitmap | null = null;
  private resultRasterBitmap: ImageBitmap | null = null;
  private patchBitmap: ImageBitmap | null = null;
  private patchPlacement: PatchPlacement | null = null;
  private resultLayerKind: ResultLayerKind | null = null;
  private compositeCanvas: HTMLCanvasElement | null = null;
  private checkerboardPattern: CanvasPattern | null = null;

  // Camada imperativa de pintura de máscara para inpainting.
  private maskDrawCanvas: HTMLCanvasElement | null = null;
  private maskDrawCtx: CanvasRenderingContext2D | null = null;
  private maskHistory: ImageData[] = [];
  private maskHistoryIndex = -1;
  private preStrokeSnapshot: ImageData | null = null;

  private tool: CanvasTool = "pan";
  private brushSizePx = 28;
  private viewMode: CompareViewMode = "after";
  private backdropStyle: BackdropStyle = "checkerboard";
  private splitPosition = 0.5;
  private transform: ViewportTransform = { scale: 1, offsetX: 0, offsetY: 0 };
  private viewportWidth = 0;
  private viewportHeight = 0;
  private userInteracted = false;

  private isDragging = false;
  private isPainting = false;
  private isTouchPainting = false;
  private lastPointerX = 0;
  private lastPointerY = 0;
  private lastPaintImgX = 0;
  private lastPaintImgY = 0;
  private activeTouchX = 0;
  private activeTouchY = 0;
  private hoverCursorX = 0;
  private hoverCursorY = 0;
  private hoverCursorVisible = false;
  private hoverPointerType = "";
  private activePointers = new Map<number, { x: number; y: number }>();
  private lastPinchDistance: number | null = null;
  private rafPending = false;
  private proxyLoadSeq = 0;
  private disposed = false;

  private readonly onZoomChange?: (zoomPercent: number) => void;
  private readonly onMaskStateChange?: (state: MaskHistoryState) => void;

  constructor(
    canvas: HTMLCanvasElement,
    callbacks?: {
      onZoomChange?: (zoomPercent: number) => void;
      onMaskStateChange?: (state: MaskHistoryState) => void;
    },
  ) {
    this.canvas = canvas;
    this.ctx = canvas.getContext("2d");
    this.onZoomChange = callbacks?.onZoomChange;
    this.onMaskStateChange = callbacks?.onMaskStateChange;
    this.bindEvents();
  }

  public async setProxyFromUrl(url: string): Promise<void> {
    const seq = ++this.proxyLoadSeq;
    const isLocalUrl = url.startsWith("blob:") || url.startsWith("data:");
    const response = await fetch(url, isLocalUrl ? undefined : { credentials: "include" });
    if (!response.ok) {
      throw new Error(`proxy fetch failed: ${response.status}`);
    }
    const blob = await response.blob();
    const bitmap = await createImageBitmap(blob);
    if (this.disposed || seq !== this.proxyLoadSeq) {
      bitmap.close();
      return;
    }
    this.replaceBitmap(bitmap);
    this.initMaskLayer(bitmap.width, bitmap.height);
    this.rebuildComposite();
    this.userInteracted = false;
    this.resize();
    this.fitToScreen();
    this.syncCanvasCursor();
  }

  public async setResultLayer(
    url: string | null,
    kind: ResultLayerKind | null,
    patchPlacement?: PatchPlacement | null,
  ): Promise<void> {
    if (!url || !kind) {
      this.resultLayerKind = null;
      this.patchPlacement = null;
      this.replaceMaskBitmap(null);
      this.replaceResultRasterBitmap(null);
      this.replacePatchBitmap(null);
      this.rebuildComposite();
      this.scheduleRender();
      return;
    }

    const isLocalUrl = url.startsWith("blob:") || url.startsWith("data:");
    const response = await fetch(url, isLocalUrl ? undefined : { credentials: "include" });
    if (!response.ok) {
      throw new Error(`result fetch failed: ${response.status}`);
    }
    const blob = await response.blob();
    const bitmap = await createImageBitmap(blob);

    this.resultLayerKind = kind;
    if (kind === "mask") {
      this.patchPlacement = null;
      this.replaceResultRasterBitmap(null);
      this.replacePatchBitmap(null);
      this.replaceMaskBitmap(bitmap);
      this.rebuildComposite();
    } else if (kind === "raster") {
      this.patchPlacement = null;
      this.replaceMaskBitmap(null);
      this.replacePatchBitmap(null);
      this.replaceResultRasterBitmap(bitmap);
      this.compositeCanvas = null;
    } else {
      this.patchPlacement = patchPlacement ?? null;
      this.replaceMaskBitmap(null);
      this.replaceResultRasterBitmap(null);
      this.replacePatchBitmap(bitmap);
      this.rebuildComposite();
    }
    this.scheduleRender();
  }

  public setTool(tool: CanvasTool): void {
    this.tool = tool;
    this.isDragging = false;
    this.isPainting = false;
    this.isTouchPainting = false;
    if (tool === "pan") {
      this.hoverCursorVisible = false;
    }
    this.syncCanvasCursor();
    this.scheduleRender();
  }

  public setBrushSize(px: number): void {
    this.brushSizePx = Math.min(160, Math.max(4, Math.round(px)));
    this.scheduleRender();
  }

  public setViewMode(mode: CompareViewMode): void {
    this.viewMode = mode;
    this.scheduleRender();
  }

  public setBackdropStyle(style: BackdropStyle): void {
    this.backdropStyle = style;
    this.scheduleRender();
  }

  public setSplitPosition(position: number): void {
    this.splitPosition = clampSplitPosition(position);
    this.scheduleRender();
  }

  public undoMask(): void {
    if (!this.maskDrawCtx || this.maskHistoryIndex <= 0) return;
    this.maskHistoryIndex -= 1;
    const snap = this.maskHistory[this.maskHistoryIndex];
    if (snap) {
      this.maskDrawCtx.putImageData(snap, 0, 0);
    }
    this.notifyMaskState();
    this.scheduleRender();
  }

  public redoMask(): void {
    if (!this.maskDrawCtx || this.maskHistoryIndex >= this.maskHistory.length - 1) return;
    this.maskHistoryIndex += 1;
    const snap = this.maskHistory[this.maskHistoryIndex];
    if (snap) {
      this.maskDrawCtx.putImageData(snap, 0, 0);
    }
    this.notifyMaskState();
    this.scheduleRender();
  }

  public clearMask(): void {
    if (!this.maskDrawCanvas || !this.maskDrawCtx) return;
    this.maskDrawCtx.clearRect(0, 0, this.maskDrawCanvas.width, this.maskDrawCanvas.height);
    this.pushMaskSnapshot();
    this.scheduleRender();
  }

  public async exportMaskPngAndRoi(): Promise<{ blob: Blob; roi: NormalizedRoi } | null> {
    if (!this.maskDrawCanvas || !this.maskDrawCtx) return null;
    const { width, height } = this.maskDrawCanvas;
    const imageData = this.maskDrawCtx.getImageData(0, 0, width, height);
    const roi = computeNormalizedBoundsFromAlpha(imageData.data, width, height);
    if (!roi) return null;

    // Gera PNG binário (branco opaco na máscara, transparente fora).
    const outCanvas = document.createElement("canvas");
    outCanvas.width = width;
    outCanvas.height = height;
    const outCtx = outCanvas.getContext("2d");
    if (!outCtx) return null;
    const outData = outCtx.createImageData(width, height);
    for (let i = 0; i < imageData.data.length; i += 4) {
      const active = (imageData.data[i + 3] ?? 0) >= 128;
      if (active) {
        outData.data[i] = 255;
        outData.data[i + 1] = 255;
        outData.data[i + 2] = 255;
        outData.data[i + 3] = 255;
      }
    }
    outCtx.putImageData(outData, 0, 0);

    const blob = await new Promise<Blob | null>((resolve) => {
      outCanvas.toBlob((b) => resolve(b), "image/png");
    });
    if (!blob) return null;
    return { blob, roi };
  }

  public clear(): void {
    this.proxyLoadSeq += 1;
    this.userInteracted = false;
    this.resultLayerKind = null;
    this.patchPlacement = null;
    this.replaceBitmap(null);
    this.replaceMaskBitmap(null);
    this.replaceResultRasterBitmap(null);
    this.replacePatchBitmap(null);
    this.compositeCanvas = null;
    this.maskDrawCanvas = null;
    this.maskDrawCtx = null;
    this.maskHistory = [];
    this.maskHistoryIndex = -1;
    this.hoverCursorVisible = false;
    this.transform = { scale: 1, offsetX: 0, offsetY: 0 };
    this.syncCanvasCursor();
    this.notifyZoom();
    this.notifyMaskState();
    this.scheduleRender();
  }

  public fitToScreen(): void {
    this.userInteracted = false;
    if (!this.proxyBitmap || this.viewportWidth <= 0 || this.viewportHeight <= 0) {
      this.transform = { scale: 1, offsetX: 0, offsetY: 0 };
      this.notifyZoom();
      this.scheduleRender();
      return;
    }
    this.transform = computeFitTransform(
      this.viewportWidth,
      this.viewportHeight,
      this.proxyBitmap.width,
      this.proxyBitmap.height,
      16,
    );
    this.notifyZoom();
    this.scheduleRender();
  }

  public resize(cssWidth?: number, cssHeight?: number): void {
    const parent = this.canvas.parentElement;
    const width =
      cssWidth ?? (parent ? parent.clientWidth : this.canvas.getBoundingClientRect().width);
    const height =
      cssHeight ?? (parent ? parent.clientHeight : this.canvas.getBoundingClientRect().height);
    if (width <= 0 || height <= 0) return;

    this.viewportWidth = width;
    this.viewportHeight = height;

    const dpr = Math.min(window.devicePixelRatio || 1, 3);
    const nextW = Math.max(1, Math.round(width * dpr));
    const nextH = Math.max(1, Math.round(height * dpr));

    if (this.canvas.width !== nextW || this.canvas.height !== nextH) {
      this.canvas.width = nextW;
      this.canvas.height = nextH;
    }
    this.canvas.style.width = `${width}px`;
    this.canvas.style.height = `${height}px`;

    if (this.proxyBitmap && !this.userInteracted) {
      this.fitToScreen();
    } else {
      this.scheduleRender();
    }
  }

  public dispose(): void {
    this.disposed = true;
    this.proxyLoadSeq += 1;
    this.canvas.removeEventListener("pointerdown", this.handlePointerDown);
    this.canvas.removeEventListener("pointermove", this.handlePointerMove);
    this.canvas.removeEventListener("pointerup", this.handlePointerUp);
    this.canvas.removeEventListener("pointercancel", this.handlePointerCancel);
    this.canvas.removeEventListener("pointerleave", this.handlePointerLeave);
    this.canvas.removeEventListener("wheel", this.handleWheel);
    this.canvas.style.cursor = "";
    this.replaceBitmap(null);
    this.replaceMaskBitmap(null);
    this.replaceResultRasterBitmap(null);
    this.replacePatchBitmap(null);
    this.compositeCanvas = null;
  }

  private initMaskLayer(width: number, height: number): void {
    const c = document.createElement("canvas");
    c.width = width;
    c.height = height;
    this.maskDrawCanvas = c;
    this.maskDrawCtx = c.getContext("2d", { willReadFrequently: true });
    this.maskHistory = [];
    this.maskHistoryIndex = -1;
    this.pushMaskSnapshot();
  }

  private pushMaskSnapshot(): void {
    if (!this.maskDrawCanvas || !this.maskDrawCtx) return;
    const snap = this.maskDrawCtx.getImageData(
      0,
      0,
      this.maskDrawCanvas.width,
      this.maskDrawCanvas.height,
    );
    if (this.maskHistoryIndex < this.maskHistory.length - 1) {
      this.maskHistory = this.maskHistory.slice(0, this.maskHistoryIndex + 1);
    }
    this.maskHistory.push(snap);
    if (this.maskHistory.length > MAX_MASK_HISTORY) {
      this.maskHistory.shift();
    }
    this.maskHistoryIndex = this.maskHistory.length - 1;
    this.notifyMaskState();
  }

  private hasActiveMaskPixels(): boolean {
    const snap = this.maskHistory[this.maskHistoryIndex];
    if (!snap) return false;
    for (let i = 3; i < snap.data.length; i += 4) {
      if ((snap.data[i] ?? 0) >= 128) return true;
    }
    return false;
  }

  private notifyMaskState(): void {
    this.onMaskStateChange?.({
      hasMask: this.hasActiveMaskPixels(),
      canUndo: this.maskHistoryIndex > 0,
      canRedo: this.maskHistoryIndex < this.maskHistory.length - 1,
    });
  }

  private replaceBitmap(next: ImageBitmap | null): void {
    if (this.proxyBitmap) this.proxyBitmap.close();
    this.proxyBitmap = next;
  }

  private replaceMaskBitmap(next: ImageBitmap | null): void {
    if (this.maskBitmap) this.maskBitmap.close();
    this.maskBitmap = next;
  }

  private replaceResultRasterBitmap(next: ImageBitmap | null): void {
    if (this.resultRasterBitmap) this.resultRasterBitmap.close();
    this.resultRasterBitmap = next;
  }

  private replacePatchBitmap(next: ImageBitmap | null): void {
    if (this.patchBitmap) this.patchBitmap.close();
    this.patchBitmap = next;
  }

  private rebuildComposite(): void {
    if (!this.proxyBitmap) {
      this.compositeCanvas = null;
      return;
    }

    if (this.resultLayerKind === "mask" && this.maskBitmap) {
      const offscreen = document.createElement("canvas");
      offscreen.width = this.proxyBitmap.width;
      offscreen.height = this.proxyBitmap.height;
      const octx = offscreen.getContext("2d");
      if (!octx) {
        this.compositeCanvas = null;
        return;
      }
      octx.clearRect(0, 0, offscreen.width, offscreen.height);
      octx.imageSmoothingEnabled = true;
      octx.imageSmoothingQuality = "high";
      octx.drawImage(this.proxyBitmap, 0, 0);
      octx.globalCompositeOperation = "destination-in";
      octx.drawImage(this.maskBitmap, 0, 0, offscreen.width, offscreen.height);
      octx.globalCompositeOperation = "source-over";
      this.compositeCanvas = offscreen;
      return;
    }

    if (this.resultLayerKind === "patch" && this.patchBitmap && this.patchPlacement) {
      const offscreen = document.createElement("canvas");
      offscreen.width = this.proxyBitmap.width;
      offscreen.height = this.proxyBitmap.height;
      const octx = offscreen.getContext("2d");
      if (!octx) {
        this.compositeCanvas = null;
        return;
      }
      octx.drawImage(this.proxyBitmap, 0, 0);
      const sx = offscreen.width / this.patchPlacement.originalWidth;
      const sy = offscreen.height / this.patchPlacement.originalHeight;
      octx.drawImage(
        this.patchBitmap,
        this.patchPlacement.offsetX * sx,
        this.patchPlacement.offsetY * sy,
        this.patchPlacement.width * sx,
        this.patchPlacement.height * sy,
      );
      this.compositeCanvas = offscreen;
      return;
    }

    this.compositeCanvas = null;
  }

  private getCheckerboardPattern(ctx: CanvasRenderingContext2D): CanvasPattern | null {
    if (this.checkerboardPattern) return this.checkerboardPattern;
    const tile = document.createElement("canvas");
    tile.width = 16;
    tile.height = 16;
    const tctx = tile.getContext("2d");
    if (!tctx) return null;
    tctx.fillStyle = "#2a2a30";
    tctx.fillRect(0, 0, 16, 16);
    tctx.fillStyle = "#1c1c21";
    tctx.fillRect(0, 0, 8, 8);
    tctx.fillRect(8, 8, 8, 8);
    this.checkerboardPattern = ctx.createPattern(tile, "repeat");
    return this.checkerboardPattern;
  }

  private isBrushCursorActive(): boolean {
    return shouldShowBrushCursor(
      this.tool,
      this.proxyBitmap !== null,
      this.hoverCursorVisible,
      this.hoverPointerType,
      this.isTouchPainting,
      this.activePointers.size,
    );
  }

  private syncCanvasCursor(): void {
    this.canvas.style.cursor = this.isBrushCursorActive() ? "none" : "";
  }

  private bindEvents(): void {
    this.canvas.addEventListener("pointerdown", this.handlePointerDown);
    this.canvas.addEventListener("pointermove", this.handlePointerMove);
    this.canvas.addEventListener("pointerup", this.handlePointerUp);
    this.canvas.addEventListener("pointercancel", this.handlePointerCancel);
    this.canvas.addEventListener("pointerleave", this.handlePointerLeave);
    this.canvas.addEventListener("wheel", this.handleWheel, { passive: false });
  }

  private screenToImage(clientX: number, clientY: number): { x: number; y: number; sx: number; sy: number } {
    const rect = this.canvas.getBoundingClientRect();
    const sx = clientX - rect.left;
    const sy = clientY - rect.top;
    return {
      x: (sx - this.transform.offsetX) / this.transform.scale,
      y: (sy - this.transform.offsetY) / this.transform.scale,
      sx,
      sy,
    };
  }

  private drawMaskStroke(x0: number, y0: number, x1: number, y1: number): void {
    const mctx = this.maskDrawCtx;
    if (!mctx) return;
    mctx.save();
    mctx.lineCap = "round";
    mctx.lineJoin = "round";
    mctx.lineWidth = this.brushSizePx;
    if (this.tool === "eraser") {
      mctx.globalCompositeOperation = "destination-out";
      mctx.strokeStyle = "rgba(0,0,0,1)";
    } else {
      mctx.globalCompositeOperation = "source-over";
      mctx.strokeStyle = "rgba(255,255,255,1)";
    }
    mctx.beginPath();
    mctx.moveTo(x0, y0);
    mctx.lineTo(x1, y1);
    mctx.stroke();
    mctx.restore();
  }

  private readonly handlePointerDown = (event: PointerEvent): void => {
    this.canvas.setPointerCapture(event.pointerId);
    this.activePointers.set(event.pointerId, { x: event.clientX, y: event.clientY });

    if (event.pointerType === "touch") {
      this.hoverCursorVisible = false;
      this.hoverPointerType = "touch";
    } else {
      const rect = this.canvas.getBoundingClientRect();
      this.hoverCursorX = event.clientX - rect.left;
      this.hoverCursorY = event.clientY - rect.top;
      this.hoverPointerType = event.pointerType;
      this.hoverCursorVisible = true;
    }
    this.syncCanvasCursor();

    if (this.activePointers.size === 2) {
      // Dois dedos: cancela traço acidental e entra em modo pinch/pan.
      if (this.isPainting && this.preStrokeSnapshot && this.maskDrawCtx) {
        this.maskDrawCtx.putImageData(this.preStrokeSnapshot, 0, 0);
      }
      this.isPainting = false;
      this.isTouchPainting = false;
      this.preStrokeSnapshot = null;
      this.isDragging = false;
      this.lastPinchDistance = this.computePinchDistance();
      this.syncCanvasCursor();
      this.scheduleRender();
      return;
    }

    if ((this.tool === "brush" || this.tool === "eraser") && this.proxyBitmap && this.maskDrawCtx) {
      const pt = this.screenToImage(event.clientX, event.clientY);
      this.preStrokeSnapshot = this.maskDrawCtx.getImageData(
        0,
        0,
        this.maskDrawCanvas!.width,
        this.maskDrawCanvas!.height,
      );
      this.isPainting = true;
      this.isTouchPainting = event.pointerType === "touch";
      this.activeTouchX = pt.sx;
      this.activeTouchY = pt.sy;
      this.lastPaintImgX = pt.x;
      this.lastPaintImgY = pt.y;
      this.syncCanvasCursor();
      this.drawMaskStroke(pt.x, pt.y, pt.x + 0.01, pt.y + 0.01);
      this.scheduleRender();
      return;
    }

    this.isDragging = true;
    this.lastPointerX = event.clientX;
    this.lastPointerY = event.clientY;
  };

  private readonly handlePointerMove = (event: PointerEvent): void => {
    if (event.pointerType !== "touch") {
      const rect = this.canvas.getBoundingClientRect();
      this.hoverCursorX = event.clientX - rect.left;
      this.hoverCursorY = event.clientY - rect.top;
      this.hoverPointerType = event.pointerType;
      this.hoverCursorVisible = true;
      this.syncCanvasCursor();
      if (this.isBrushCursorActive() && !this.activePointers.has(event.pointerId)) {
        this.scheduleRender();
      }
    }

    if (!this.activePointers.has(event.pointerId)) return;
    this.activePointers.set(event.pointerId, { x: event.clientX, y: event.clientY });

    if (this.activePointers.size === 2) {
      const distance = this.computePinchDistance();
      if (this.lastPinchDistance && this.lastPinchDistance > 0 && distance) {
        const factor = distance / this.lastPinchDistance;
        const rect = this.canvas.getBoundingClientRect();
        this.zoomAround(rect.width / 2, rect.height / 2, factor);
      }
      this.lastPinchDistance = distance;
      return;
    }

    if (this.isPainting) {
      const pt = this.screenToImage(event.clientX, event.clientY);
      this.drawMaskStroke(this.lastPaintImgX, this.lastPaintImgY, pt.x, pt.y);
      this.lastPaintImgX = pt.x;
      this.lastPaintImgY = pt.y;
      this.activeTouchX = pt.sx;
      this.activeTouchY = pt.sy;
      this.scheduleRender();
      return;
    }

    if (!this.isDragging) return;
    const dx = event.clientX - this.lastPointerX;
    const dy = event.clientY - this.lastPointerY;
    this.lastPointerX = event.clientX;
    this.lastPointerY = event.clientY;
    this.userInteracted = true;
    this.transform.offsetX += dx;
    this.transform.offsetY += dy;
    this.scheduleRender();
  };

  private readonly handlePointerUp = (event: PointerEvent): void => {
    this.activePointers.delete(event.pointerId);
    if (event.pointerType === "touch") {
      this.hoverCursorVisible = false;
    }
    if (this.activePointers.size < 2) {
      this.lastPinchDistance = null;
    }
    if (this.isPainting) {
      this.isPainting = false;
      this.isTouchPainting = false;
      this.preStrokeSnapshot = null;
      this.pushMaskSnapshot();
      this.syncCanvasCursor();
      this.scheduleRender();
      return;
    }
    if (this.activePointers.size === 0) {
      this.isDragging = false;
    }
    this.syncCanvasCursor();
  };

  private readonly handlePointerCancel = (event: PointerEvent): void => {
    this.hoverCursorVisible = false;
    this.handlePointerUp(event);
    this.scheduleRender();
  };

  private readonly handlePointerLeave = (): void => {
    this.hoverCursorVisible = false;
    this.syncCanvasCursor();
    this.scheduleRender();
  };

  private readonly handleWheel = (event: WheelEvent): void => {
    event.preventDefault();
    const rect = this.canvas.getBoundingClientRect();
    const factor = event.deltaY < 0 ? 1.1 : 1 / 1.1;
    this.zoomAround(event.clientX - rect.left, event.clientY - rect.top, factor);
  };

  private computePinchDistance(): number | null {
    const pts = Array.from(this.activePointers.values());
    if (pts.length < 2) return null;
    const a = pts[0];
    const b = pts[1];
    if (!a || !b) return null;
    return Math.hypot(b.x - a.x, b.y - a.y);
  }

  private zoomAround(cx: number, cy: number, factor: number): void {
    this.userInteracted = true;
    const nextScale = Math.min(8, Math.max(0.1, this.transform.scale * factor));
    const ratio = nextScale / this.transform.scale;
    this.transform.offsetX = cx - (cx - this.transform.offsetX) * ratio;
    this.transform.offsetY = cy - (cy - this.transform.offsetY) * ratio;
    this.transform.scale = nextScale;
    this.notifyZoom();
    this.scheduleRender();
  }

  private notifyZoom(): void {
    this.onZoomChange?.(Math.round(this.transform.scale * 100));
  }

  private scheduleRender(): void {
    if (this.rafPending) return;
    this.rafPending = true;
    window.requestAnimationFrame(() => {
      this.rafPending = false;
      this.render();
    });
  }

  private drawSceneContents(ctx: CanvasRenderingContext2D): void {
    if (!this.proxyBitmap) return;
    const imgW = this.proxyBitmap.width;
    const imgH = this.proxyBitmap.height;
    const afterDrawable: CanvasImageSource | null =
      this.resultLayerKind === "mask" || this.resultLayerKind === "patch"
        ? this.compositeCanvas
        : this.resultLayerKind === "raster"
          ? this.resultRasterBitmap
          : null;
    const hasAfter = afterDrawable !== null;

    if (this.resultLayerKind === "mask" && hasAfter && this.viewMode !== "before") {
      if (this.backdropStyle === "checkerboard") {
        ctx.fillStyle = this.getCheckerboardPattern(ctx) ?? "#1c1c21";
      } else if (this.backdropStyle === "light") {
        ctx.fillStyle = "#f4f4f5";
      } else {
        ctx.fillStyle = "#09090b";
      }
      ctx.fillRect(0, 0, imgW, imgH);
    }

    if (!hasAfter || this.viewMode === "before") {
      ctx.drawImage(this.proxyBitmap, 0, 0, imgW, imgH);
    } else if (this.viewMode === "after" && afterDrawable) {
      ctx.drawImage(afterDrawable, 0, 0, imgW, imgH);
    } else if (this.viewMode === "split" && afterDrawable) {
      const splitX = imgW * this.splitPosition;
      ctx.save();
      ctx.beginPath();
      ctx.rect(0, 0, splitX, imgH);
      ctx.clip();
      ctx.drawImage(this.proxyBitmap, 0, 0, imgW, imgH);
      ctx.restore();

      ctx.save();
      ctx.beginPath();
      ctx.rect(splitX, 0, imgW - splitX, imgH);
      ctx.clip();
      ctx.drawImage(afterDrawable, 0, 0, imgW, imgH);
      ctx.restore();

      ctx.strokeStyle = "#f4f4f5";
      ctx.lineWidth = Math.max(1.5 / this.transform.scale, 1);
      ctx.beginPath();
      ctx.moveTo(splitX, 0);
      ctx.lineTo(splitX, imgH);
      ctx.stroke();
    }

    // Sobreposição translúcida da máscara sendo pintada no modo pincel/borracha.
    if (this.maskDrawCanvas && (this.tool === "brush" || this.tool === "eraser")) {
      ctx.save();
      ctx.globalAlpha = 0.55;
      ctx.drawImage(this.maskDrawCanvas, 0, 0, imgW, imgH);
      ctx.restore();
    }
  }

  private drawBrushRing(
    ctx: CanvasRenderingContext2D,
    cx: number,
    cy: number,
    radius: number,
    tool: "brush" | "eraser",
  ): void {
    ctx.save();
    const dash = tool === "eraser" ? [5, 4] : [];
    ctx.strokeStyle = "rgba(9, 9, 11, 0.88)";
    ctx.lineWidth = 3;
    ctx.setLineDash(dash);
    ctx.beginPath();
    ctx.arc(cx, cy, radius, 0, Math.PI * 2);
    ctx.stroke();

    ctx.strokeStyle = "#fafafa";
    ctx.lineWidth = 1.25;
    ctx.setLineDash(dash);
    ctx.beginPath();
    ctx.arc(cx, cy, radius, 0, Math.PI * 2);
    ctx.stroke();
    ctx.restore();
  }

  private drawBrushCursor(ctx: CanvasRenderingContext2D): void {
    if (!this.isBrushCursorActive()) return;
    const radius = computeBrushPreviewRadius(this.brushSizePx, this.transform.scale);
    this.drawBrushRing(
      ctx,
      this.hoverCursorX,
      this.hoverCursorY,
      radius,
      this.tool === "eraser" ? "eraser" : "brush",
    );
  }

  private drawTouchLoupe(ctx: CanvasRenderingContext2D): void {
    if (!this.isTouchPainting || !this.proxyBitmap) return;
    const tx = this.activeTouchX;
    const ty = this.activeTouchY;
    const offsetY = ty < LOUPE_OFFSET_Y + LOUPE_RADIUS + 8 ? LOUPE_OFFSET_Y : -LOUPE_OFFSET_Y;
    const lx = Math.min(this.viewportWidth - LOUPE_RADIUS - 8, Math.max(LOUPE_RADIUS + 8, tx));
    const ly = Math.min(
      this.viewportHeight - LOUPE_RADIUS - 8,
      Math.max(LOUPE_RADIUS + 8, ty + offsetY),
    );

    ctx.save();
    ctx.beginPath();
    ctx.arc(lx, ly, LOUPE_RADIUS, 0, Math.PI * 2);
    ctx.clip();

    ctx.fillStyle = "#09090b";
    ctx.fillRect(lx - LOUPE_RADIUS, ly - LOUPE_RADIUS, LOUPE_RADIUS * 2, LOUPE_RADIUS * 2);

    ctx.translate(lx, ly);
    ctx.scale(this.transform.scale * LOUPE_ZOOM, this.transform.scale * LOUPE_ZOOM);
    ctx.translate(-this.lastPaintImgX, -this.lastPaintImgY);
    this.drawSceneContents(ctx);
    ctx.restore();

    // Borda externa e anel duplo de alto contraste do pincel/borracha.
    ctx.save();
    ctx.strokeStyle = "#f4f4f5";
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.arc(lx, ly, LOUPE_RADIUS, 0, Math.PI * 2);
    ctx.stroke();
    ctx.restore();

    const reticleRadius = computeBrushPreviewRadius(
      this.brushSizePx,
      this.transform.scale * LOUPE_ZOOM,
      MIN_BRUSH_CURSOR_RADIUS_PX,
      LOUPE_RADIUS - 4,
    );
    this.drawBrushRing(
      ctx,
      lx,
      ly,
      reticleRadius,
      this.tool === "eraser" ? "eraser" : "brush",
    );
  }

  private render(): void {
    const ctx = this.ctx;
    if (!ctx || this.viewportWidth <= 0 || this.viewportHeight <= 0) return;

    const scaleX = this.canvas.width / this.viewportWidth;
    const scaleY = this.canvas.height / this.viewportHeight;
    ctx.setTransform(scaleX, 0, 0, scaleY, 0, 0);
    ctx.clearRect(0, 0, this.viewportWidth, this.viewportHeight);

    if (!this.proxyBitmap) return;
    ctx.save();
    ctx.translate(this.transform.offsetX, this.transform.offsetY);
    ctx.scale(this.transform.scale, this.transform.scale);
    this.drawSceneContents(ctx);
    ctx.restore();

    this.drawTouchLoupe(ctx);
    this.drawBrushCursor(ctx);
  }
}
