import { forwardRef, useEffect, useImperativeHandle, useRef, useState } from "react";
import {
  type BackdropStyle,
  CanvasEngine,
  type CanvasTool,
  type CompareViewMode,
  type MaskHistoryState,
  type PatchPlacement,
  type ResultLayerKind,
} from "../canvas/CanvasEngine";
import type { NormalizedRoi } from "../document/types";
import { messages } from "../i18n";

export interface CanvasStageHandle {
  exportMask: () => Promise<{ blob: Blob; roi: NormalizedRoi } | null>;
  clearMask: () => void;
}

interface CanvasStageProps {
  proxyUrl: string | null;
  resultUrl: string | null;
  resultLayerKind: ResultLayerKind | null;
  patchPlacement: PatchPlacement | null;
  inpaintMode: boolean;
  onMaskStateChange?: (state: MaskHistoryState) => void;
  onProxyError?: () => void;
}

export const CanvasStage = forwardRef<CanvasStageHandle, CanvasStageProps>(function CanvasStage(
  {
    proxyUrl,
    resultUrl,
    resultLayerKind,
    patchPlacement,
    inpaintMode,
    onMaskStateChange,
    onProxyError,
  },
  ref,
) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const engineRef = useRef<CanvasEngine | null>(null);
  const onProxyErrorRef = useRef(onProxyError);
  const onMaskStateRef = useRef(onMaskStateChange);
  onProxyErrorRef.current = onProxyError;
  onMaskStateRef.current = onMaskStateChange;

  const [zoomPercent, setZoomPercent] = useState(100);
  const [viewMode, setViewMode] = useState<CompareViewMode>("after");
  const [backdrop, setBackdrop] = useState<BackdropStyle>("checkerboard");
  const [splitPercent, setSplitPercent] = useState(50);
  const [tool, setTool] = useState<CanvasTool>("pan");
  const [brushSize, setBrushSize] = useState(28);
  const [maskState, setMaskState] = useState<MaskHistoryState>({
    hasMask: false,
    canUndo: false,
    canRedo: false,
  });

  useImperativeHandle(ref, () => ({
    exportMask: async () => (engineRef.current ? engineRef.current.exportMaskPngAndRoi() : null),
    clearMask: () => engineRef.current?.clearMask(),
  }));

  useEffect(() => {
    const container = containerRef.current;
    const canvas = canvasRef.current;
    if (!container || !canvas) return;
    const engine = new CanvasEngine(canvas, {
      onZoomChange: (zoom) => setZoomPercent(zoom),
      onMaskStateChange: (next) => {
        setMaskState(next);
        onMaskStateRef.current?.(next);
      },
    });
    engineRef.current = engine;

    const syncSize = () => {
      engine.resize(container.clientWidth, container.clientHeight);
    };
    syncSize();

    const observer = new ResizeObserver(() => {
      syncSize();
    });
    observer.observe(container);
    window.addEventListener("resize", syncSize);

    return () => {
      window.removeEventListener("resize", syncSize);
      observer.disconnect();
      engine.dispose();
      engineRef.current = null;
    };
  }, []);

  useEffect(() => {
    const engine = engineRef.current;
    if (!engine) return;
    if (!proxyUrl) {
      engine.clear();
      return;
    }
    let cancelled = false;
    void engine.setProxyFromUrl(proxyUrl).catch((err: unknown) => {
      if (cancelled) return;
      if (import.meta.env.DEV) {
        console.warn("[gdet:canvas] proxy load failed", { proxyUrl, err });
      }
      engine.clear();
      onProxyErrorRef.current?.();
    });
    return () => {
      cancelled = true;
    };
  }, [proxyUrl]);

  useEffect(() => {
    const engine = engineRef.current;
    if (!engine) return;
    let cancelled = false;
    void engine.setResultLayer(resultUrl, resultLayerKind, patchPlacement).catch(() => {
      if (cancelled) return;
      void engine.setResultLayer(null, null);
    });
    return () => {
      cancelled = true;
    };
  }, [resultUrl, resultLayerKind, patchPlacement]);

  useEffect(() => {
    engineRef.current?.setViewMode(viewMode);
  }, [viewMode]);

  useEffect(() => {
    engineRef.current?.setBackdropStyle(backdrop);
  }, [backdrop]);

  useEffect(() => {
    engineRef.current?.setSplitPosition(splitPercent / 100);
  }, [splitPercent]);

  useEffect(() => {
    const nextTool: CanvasTool = inpaintMode ? tool : "pan";
    engineRef.current?.setTool(nextTool);
  }, [inpaintMode, tool]);

  useEffect(() => {
    if (inpaintMode && proxyUrl && tool === "pan") {
      setTool("brush");
    } else if (!inpaintMode && tool !== "pan") {
      setTool("pan");
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [inpaintMode, proxyUrl]);

  useEffect(() => {
    engineRef.current?.setBrushSize(brushSize);
  }, [brushSize]);

  const hasResult = Boolean(resultUrl && resultLayerKind);
  const showBackdropPicker = resultLayerKind === "mask";
  const cursorClass = !proxyUrl
    ? "cursor-default"
    : tool === "brush" || tool === "eraser"
      ? "cursor-crosshair"
      : "cursor-grab active:cursor-grabbing";
  const previewDiameterPx = Math.round(
    6 + ((Math.min(120, Math.max(8, brushSize)) - 8) / (120 - 8)) * 20,
  );

  return (
    <section
      className="relative flex flex-1 min-h-[360px] lg:min-h-[540px] flex-col rounded-md border"
      style={{
        backgroundColor: "var(--canvas-bg)",
        borderColor: "var(--border-subtle)",
      }}
    >
      <div
        className="flex flex-wrap items-center justify-between gap-2 border-b px-3 py-2 text-xs"
        style={{
          borderColor: "var(--border-subtle)",
          color: "var(--text-secondary)",
        }}
      >
        <div className="flex flex-wrap items-center gap-2">
          <span className="font-mono">
            {messages.canvas.zoomLabel}: {zoomPercent}%
          </span>

          {hasResult && (
            <>
              <div className="flex overflow-hidden rounded border" style={{ borderColor: "var(--border-strong)" }}>
                {(["after", "before", "split"] as const).map((mode) => {
                  const label =
                    mode === "after"
                      ? messages.canvas.viewAfter
                      : mode === "before"
                        ? messages.canvas.viewBefore
                        : messages.canvas.viewSplit;
                  return (
                    <button
                      key={mode}
                      type="button"
                      onClick={() => setViewMode(mode)}
                      className="px-2 py-1 text-[11px] font-medium"
                      style={{
                        backgroundColor:
                          viewMode === mode ? "var(--accent-bg)" : "var(--bg-surface)",
                        color: viewMode === mode ? "var(--accent-fg)" : "var(--text-primary)",
                      }}
                    >
                      {label}
                    </button>
                  );
                })}
              </div>

              {showBackdropPicker && (
                <div className="flex overflow-hidden rounded border" style={{ borderColor: "var(--border-strong)" }}>
                  {(["checkerboard", "dark", "light"] as const).map((style) => {
                    const label =
                      style === "checkerboard"
                        ? messages.canvas.backdropChecker
                        : style === "dark"
                          ? messages.canvas.backdropDark
                          : messages.canvas.backdropLight;
                    return (
                      <button
                        key={style}
                        type="button"
                        onClick={() => setBackdrop(style)}
                        className="px-2 py-1 text-[11px] font-medium"
                        style={{
                          backgroundColor:
                            backdrop === style ? "var(--bg-elevated)" : "var(--bg-surface)",
                          color: "var(--text-primary)",
                        }}
                      >
                        {label}
                      </button>
                    );
                  })}
                </div>
              )}
            </>
          )}
        </div>

        <button
          type="button"
          onClick={() => engineRef.current?.fitToScreen()}
          className="rounded border px-2 py-1 text-xs font-medium transition-colors hover:opacity-85"
          style={{
            borderColor: "var(--border-strong)",
            color: "var(--text-primary)",
            backgroundColor: "var(--bg-surface)",
          }}
        >
          {messages.canvas.fitButton}
        </button>
      </div>

      {inpaintMode && proxyUrl && (
        <div
          className="flex flex-wrap items-center gap-2 border-b px-3 py-2 text-[11px]"
          style={{
            borderColor: "var(--border-subtle)",
            backgroundColor: "var(--bg-surface)",
            color: "var(--text-secondary)",
          }}
        >
          <div className="flex overflow-hidden rounded border" style={{ borderColor: "var(--border-strong)" }}>
            {(["brush", "eraser", "pan"] as const).map((t) => {
              const label =
                t === "brush"
                  ? messages.mask.brush
                  : t === "eraser"
                    ? messages.mask.eraser
                    : messages.mask.pan;
              return (
                <button
                  key={t}
                  type="button"
                  onClick={() => setTool(t)}
                  className="min-h-[34px] px-2.5 py-1 text-[11px] font-medium"
                  style={{
                    backgroundColor: tool === t ? "var(--accent-bg)" : "var(--bg-surface)",
                    color: tool === t ? "var(--accent-fg)" : "var(--text-primary)",
                  }}
                >
                  {label}
                </button>
              );
            })}
          </div>

          <label className="flex items-center gap-2">
            <span>{messages.mask.brushSize}</span>
            <input
              type="range"
              min={8}
              max={120}
              value={brushSize}
              aria-label={messages.mask.brushSize}
              onChange={(e) => setBrushSize(Number(e.target.value))}
              className="w-24"
            />
            <span className="w-8 font-mono">{brushSize}px</span>
            <span
              aria-hidden="true"
              title={messages.mask.brushSizePreview}
              className="flex h-8 w-8 shrink-0 items-center justify-center rounded border"
              style={{
                borderColor: "var(--border-subtle)",
                backgroundColor: "var(--bg-elevated)",
              }}
            >
              <span
                className="block rounded-full"
                style={{
                  width: `${previewDiameterPx}px`,
                  height: `${previewDiameterPx}px`,
                  borderWidth: "1.5px",
                  borderStyle: tool === "eraser" ? "dashed" : "solid",
                  borderColor: "var(--text-primary)",
                  boxShadow: "0 0 0 1px var(--bg-surface)",
                }}
              />
            </span>
          </label>

          <div className="flex items-center gap-1 ml-auto">
            <button
              type="button"
              disabled={!maskState.canUndo}
              onClick={() => engineRef.current?.undoMask()}
              className="rounded border px-2 py-1 disabled:opacity-40"
              style={{ borderColor: "var(--border-strong)", color: "var(--text-primary)" }}
            >
              {messages.mask.undo}
            </button>
            <button
              type="button"
              disabled={!maskState.canRedo}
              onClick={() => engineRef.current?.redoMask()}
              className="rounded border px-2 py-1 disabled:opacity-40"
              style={{ borderColor: "var(--border-strong)", color: "var(--text-primary)" }}
            >
              {messages.mask.redo}
            </button>
            <button
              type="button"
              disabled={!maskState.hasMask}
              onClick={() => engineRef.current?.clearMask()}
              className="rounded border px-2 py-1 disabled:opacity-40"
              style={{ borderColor: "var(--border-strong)", color: "var(--text-primary)" }}
            >
              {messages.mask.clear}
            </button>
          </div>
        </div>
      )}

      {hasResult && viewMode === "split" && (
        <div
          className="flex items-center gap-3 border-b px-3 py-1.5 text-[11px]"
          style={{ borderColor: "var(--border-subtle)", color: "var(--text-secondary)" }}
        >
          <span>{messages.canvas.splitLabel}</span>
          <input
            type="range"
            min={0}
            max={100}
            value={splitPercent}
            aria-label={messages.canvas.splitLabel}
            onChange={(e) => setSplitPercent(Number(e.target.value))}
            className="flex-1"
          />
          <span className="font-mono w-9 text-right">{splitPercent}%</span>
        </div>
      )}

      <div ref={containerRef} className="relative flex-1 min-h-[300px] overflow-hidden">
        <canvas
          ref={canvasRef}
          aria-label={messages.canvas.ariaLabel}
          className={`absolute inset-0 block ${cursorClass}`}
          style={{ touchAction: "none" }}
        />
        {!proxyUrl && (
          <div className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center p-6 text-center">
            <p className="text-sm font-medium" style={{ color: "var(--text-primary)" }}>
              {messages.canvas.emptyTitle}
            </p>
            <p className="mt-1 max-w-sm text-xs" style={{ color: "var(--text-secondary)" }}>
              {messages.canvas.emptySubtitle}
            </p>
          </div>
        )}
      </div>
    </section>
  );
});
