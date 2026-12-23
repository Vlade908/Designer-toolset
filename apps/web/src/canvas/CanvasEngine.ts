import type { NormalizedPoint, NormalizedRoi } from "../document/types";

export interface ViewportTransform {
  scale: number;
  offsetX: number;
  offsetY: number;
}

export type CompareViewMode = "after" | "before" | "split";
export type BackdropStyle = "checkerboard" | "dark" | "light";
export type ResultLayerKind = "mask" | "raster";

export function clampSplitPosition(value: number): number {
  return clampUnit(value);
}

export function clampUnit(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(1, Math.max(0, value));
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
 * Independe da resolução do proxy exibido localmente (ADR-0007).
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
 * Opera sobre proxy leve e libera ImageBitmap ao trocar/descartar imagem.
 */
export class CanvasEngine {
  private readonly canvas: HTMLCanvasElement;
  private readonly ctx: CanvasRenderingContext2D | null;
  private proxyBitmap: ImageBitmap | null = null;
  private maskBitmap: ImageBitmap | null = null;
  private resultRasterBitmap: ImageBitmap | null = null;
  private resultLayerKind: ResultLayerKind | null = null;
  private compositeCanvas: HTMLCanvasElement | null = null;
  private checkerboardPattern: CanvasPattern | null = null;
  private viewMode: CompareViewMode = "after";
  private backdropStyle: BackdropStyle = "checkerboard";
  private splitPosition = 0.5;
  private transform: ViewportTransform = { scale: 1, offsetX: 0, offsetY: 0 };
  private viewportWidth = 0;
  private viewportHeight = 0;
  private userInteracted = false;
  private isDragging = false;
  private lastPointerX = 0;
  private lastPointerY = 0;
  private activePointers = new Map<number, { x: number; y: number }>();
  private lastPinchDistance: number | null = null;
  private rafPending = false;
  private readonly onZoomChange?: (zoomPercent: number) => void;

  constructor(canvas: HTMLCanvasElement, onZoomChange?: (zoomPercent: number) => void) {
    this.canvas = canvas;
    this.ctx = canvas.getContext("2d");
    this.onZoomChange = onZoomChange;
    this.bindEvents();
  }

  public async setProxyFromUrl(url: string): Promise<void> {
    const response = await fetch(url);
    if (!response.ok) {
      throw new Error(`proxy fetch failed: ${response.status}`);
    }
    const blob = await response.blob();
    const bitmap = await createImageBitmap(blob);
    this.replaceBitmap(bitmap);
    this.rebuildComposite();
    this.userInteracted = false;
    this.resize();
    this.fitToScreen();
  }

  public async setResultLayer(
    url: string | null,
    kind: ResultLayerKind | null,
  ): Promise<void> {
    if (!url || !kind) {
      this.resultLayerKind = null;
      this.replaceMaskBitmap(null);
      this.replaceResultRasterBitmap(null);
      this.rebuildComposite();
      this.scheduleRender();
      return;
    }

    const response = await fetch(url);
    if (!response.ok) {
      throw new Error(`result fetch failed: ${response.status}`);
    }
    const blob = await response.blob();
    const bitmap = await createImageBitmap(blob);

    this.resultLayerKind = kind;
    if (kind === "mask") {
      this.replaceResultRasterBitmap(null);
      this.replaceMaskBitmap(bitmap);
      this.rebuildComposite();
    } else {
      this.replaceMaskBitmap(null);
      this.compositeCanvas = null;
      this.replaceResultRasterBitmap(bitmap);
    }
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

  public clear(): void {
    this.userInteracted = false;
    this.resultLayerKind = null;
    this.replaceBitmap(null);
    this.replaceMaskBitmap(null);
    this.replaceResultRasterBitmap(null);
    this.compositeCanvas = null;
    this.transform = { scale: 1, offsetX: 0, offsetY: 0 };
    this.notifyZoom();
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
    const width = cssWidth ?? (parent ? parent.clientWidth : this.canvas.getBoundingClientRect().width);
    const height = cssHeight ?? (parent ? parent.clientHeight : this.canvas.getBoundingClientRect().height);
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
    this.canvas.removeEventListener("pointerdown", this.handlePointerDown);
    this.canvas.removeEventListener("pointermove", this.handlePointerMove);
    this.canvas.removeEventListener("pointerup", this.handlePointerUp);
    this.canvas.removeEventListener("pointercancel", this.handlePointerUp);
    this.canvas.removeEventListener("wheel", this.handleWheel);
    this.replaceBitmap(null);
    this.replaceMaskBitmap(null);
    this.replaceResultRasterBitmap(null);
    this.compositeCanvas = null;
  }

  private replaceBitmap(next: ImageBitmap | null): void {
    if (this.proxyBitmap) {
      this.proxyBitmap.close();
    }
    this.proxyBitmap = next;
  }

  private replaceMaskBitmap(next: ImageBitmap | null): void {
    if (this.maskBitmap) {
      this.maskBitmap.close();
    }
    this.maskBitmap = next;
  }

  private replaceResultRasterBitmap(next: ImageBitmap | null): void {
    if (this.resultRasterBitmap) {
      this.resultRasterBitmap.close();
    }
    this.resultRasterBitmap = next;
  }

  private rebuildComposite(): void {
    if (!this.proxyBitmap || !this.maskBitmap) {
      this.compositeCanvas = null;
      return;
    }
    const offscreen = document.createElement("canvas");
    offscreen.width = this.proxyBitmap.width;
    offscreen.height = this.proxyBitmap.height;
    const octx = offscreen.getContext("2d");
    if (!octx) {
      this.compositeCanvas = null;
      return;
    }
    octx.clearRect(0, 0, offscreen.width, offscreen.height);
    octx.drawImage(this.proxyBitmap, 0, 0);
    octx.globalCompositeOperation = "destination-in";
    octx.drawImage(this.maskBitmap, 0, 0, offscreen.width, offscreen.height);
    octx.globalCompositeOperation = "source-over";
    this.compositeCanvas = offscreen;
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

  private bindEvents(): void {
    this.canvas.addEventListener("pointerdown", this.handlePointerDown);
    this.canvas.addEventListener("pointermove", this.handlePointerMove);
    this.canvas.addEventListener("pointerup", this.handlePointerUp);
    this.canvas.addEventListener("pointercancel", this.handlePointerUp);
    this.canvas.addEventListener("wheel", this.handleWheel, { passive: false });
  }

  private readonly handlePointerDown = (event: PointerEvent): void => {
    this.canvas.setPointerCapture(event.pointerId);
    this.activePointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
    if (this.activePointers.size === 1) {
      this.isDragging = true;
      this.lastPointerX = event.clientX;
      this.lastPointerY = event.clientY;
    } else if (this.activePointers.size === 2) {
      this.isDragging = false;
      this.lastPinchDistance = this.computePinchDistance();
    }
  };

  private readonly handlePointerMove = (event: PointerEvent): void => {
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
    if (this.activePointers.size < 2) {
      this.lastPinchDistance = null;
    }
    if (this.activePointers.size === 0) {
      this.isDragging = false;
    }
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

  private render(): void {
    const ctx = this.ctx;
    if (!ctx || this.viewportWidth <= 0 || this.viewportHeight <= 0) return;

    const scaleX = this.canvas.width / this.viewportWidth;
    const scaleY = this.canvas.height / this.viewportHeight;
    ctx.setTransform(scaleX, 0, 0, scaleY, 0, 0);
    ctx.clearRect(0, 0, this.viewportWidth, this.viewportHeight);

    if (!this.proxyBitmap) return;
    const imgW = this.proxyBitmap.width;
    const imgH = this.proxyBitmap.height;
    const afterDrawable: CanvasImageSource | null =
      this.resultLayerKind === "mask"
        ? this.compositeCanvas
        : this.resultLayerKind === "raster"
          ? this.resultRasterBitmap
          : null;
    const hasAfter = afterDrawable !== null;

    ctx.save();
    ctx.translate(this.transform.offsetX, this.transform.offsetY);
    ctx.scale(this.transform.scale, this.transform.scale);

    // Fundo discreto sob áreas transparentes quando existe máscara alpha aplicada.
    if (this.resultLayerKind === "mask" && hasAfter && this.viewMode !== "before") {
      if (this.backdropStyle === "checkerboard") {
        const pattern = this.getCheckerboardPattern(ctx);
        ctx.fillStyle = pattern ?? "#1c1c21";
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
      // Lado esquerdo: Antes (imagem original imutável)
      ctx.save();
      ctx.beginPath();
      ctx.rect(0, 0, splitX, imgH);
      ctx.clip();
      ctx.drawImage(this.proxyBitmap, 0, 0, imgW, imgH);
      ctx.restore();

      // Lado direito: Depois (máscara alpha composta ou raster upscalado em proxy)
      ctx.save();
      ctx.beginPath();
      ctx.rect(splitX, 0, imgW - splitX, imgH);
      ctx.clip();
      ctx.drawImage(afterDrawable, 0, 0, imgW, imgH);
      ctx.restore();

      // Linha divisória nítida de alto contraste
      ctx.strokeStyle = "#f4f4f5";
      ctx.lineWidth = Math.max(1.5 / this.transform.scale, 1);
      ctx.beginPath();
      ctx.moveTo(splitX, 0);
      ctx.lineTo(splitX, imgH);
      ctx.stroke();
    }

    ctx.restore();
  }
}
