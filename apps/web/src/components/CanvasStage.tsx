import { forwardRef, useEffect, useImperativeHandle, useRef, useState } from "react";
import {
  type BackdropStyle,
  CanvasEngine,
  type CanvasTool,
  type CompareViewMode,
  type MaskHistoryState,
  type MaskRefineState,
  type PatchPlacement,
  type ResultLayerKind,
} from "../canvas/CanvasEngine";
import {
  DEFAULT_REFINE_BRUSH_SIZE_PX,
  DEFAULT_REFINE_HARDNESS,
  MAX_REFINE_BRUSH_SIZE_PX,
  MIN_REFINE_BRUSH_SIZE_PX,
} from "../canvas/maskBrush";
import {
  DEFAULT_SMART_TOLERANCE,
  MAX_SMART_TOLERANCE,
  MIN_SMART_TOLERANCE,
} from "../canvas/smartSelect";
import type { NormalizedRoi } from "../document/types";
import { messages } from "../i18n";

export interface CanvasStageHandle {
  exportMask: () => Promise<{ blob: Blob; roi: NormalizedRoi } | null>;
  clearMask: () => void;
  exportRefinedMask: () => Promise<Blob | null>;
  resetRefinedMask: () => void;
}

interface CanvasStageProps {
  proxyUrl: string | null;
  resultUrl: string | null;
  resultLayerKind: ResultLayerKind | null;
  patchPlacement: PatchPlacement | null;
  inpaintMode: boolean;
  refineMode: boolean;
  onRefineModeChange?: (enabled: boolean) => void;
  onRefineStateChange?: (state: MaskRefineState) => void;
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
    refineMode,
    onRefineModeChange,
    onRefineStateChange,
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
  const onRefineStateRef = useRef(onRefineStateChange);
  const onRefineModeRef = useRef(onRefineModeChange);
  const smartWarnTimerRef = useRef<number | null>(null);
  const spacePrevToolRef = useRef<CanvasTool | null>(null);
  onProxyErrorRef.current = onProxyError;
  onMaskStateRef.current = onMaskStateChange;
  onRefineStateRef.current = onRefineStateChange;
  onRefineModeRef.current = onRefineModeChange;

  const [zoomPercent, setZoomPercent] = useState(100);
  const [viewMode, setViewMode] = useState<CompareViewMode>("after");
  const [backdrop, setBackdrop] = useState<BackdropStyle>("checkerboard");
  const [splitPercent, setSplitPercent] = useState(50);
  const [tool, setTool] = useState<CanvasTool>("pan");
  const [brushSize, setBrushSize] = useState(DEFAULT_REFINE_BRUSH_SIZE_PX);
  const [refineBrushSize, setRefineBrushSize] = useState(DEFAULT_REFINE_BRUSH_SIZE_PX);
  const [refineHardnessPct, setRefineHardnessPct] = useState(
    Math.round(DEFAULT_REFINE_HARDNESS * 100),
  );
  const [smartTolerance, setSmartTolerance] = useState(DEFAULT_SMART_TOLERANCE);
  const [showRemovedOverlay, setShowRemovedOverlay] = useState(true);
  const [smartLimitWarning, setSmartLimitWarning] = useState(false);
  const [refineState, setRefineState] = useState<MaskRefineState>({
    isDirty: false,
    canUndo: false,
    canRedo: false,
    revision: 0,
  });
  const [maskState, setMaskState] = useState<MaskHistoryState>({
    hasMask: false,
    canUndo: false,
    canRedo: false,
  });

  useImperativeHandle(ref, () => ({
    exportMask: async () => (engineRef.current ? engineRef.current.exportMaskPngAndRoi() : null),
    clearMask: () => engineRef.current?.clearMask(),
    exportRefinedMask: async () =>
      engineRef.current ? engineRef.current.exportRefinedMaskBlob() : null,
    resetRefinedMask: () => engineRef.current?.resetRefinedMask(),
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
      onRefineStateChange: (next) => {
        setRefineState(next);
        onRefineStateRef.current?.(next);
      },
      onSmartSelectLimit: () => {
        setSmartLimitWarning(true);
        if (smartWarnTimerRef.current !== null) {
          window.clearTimeout(smartWarnTimerRef.current);
        }
        smartWarnTimerRef.current = window.setTimeout(() => {
          setSmartLimitWarning(false);
          smartWarnTimerRef.current = null;
        }, 5000);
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
      if (smartWarnTimerRef.current !== null) {
        window.clearTimeout(smartWarnTimerRef.current);
        smartWarnTimerRef.current = null;
      }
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
    engineRef.current?.setRefineMode(refineMode && resultLayerKind === "mask");
    if (refineMode && resultLayerKind === "mask") {
      setShowRemovedOverlay(true);
      setSmartLimitWarning(false);
      setTool("restore");
    } else if (!inpaintMode) {
      setTool("pan");
      setSmartLimitWarning(false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [refineMode, resultLayerKind]);

  useEffect(() => {
    const isRefineActive = refineMode && resultLayerKind === "mask";
    const nextTool: CanvasTool = isRefineActive || inpaintMode ? tool : "pan";
    engineRef.current?.setTool(nextTool);
  }, [inpaintMode, refineMode, resultLayerKind, tool]);

  useEffect(() => {
    if (inpaintMode && !refineMode && proxyUrl && tool === "pan") {
      setTool("brush");
    } else if (!inpaintMode && !refineMode && tool !== "pan") {
      setTool("pan");
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [inpaintMode, refineMode, proxyUrl]);

  useEffect(() => {
    engineRef.current?.setBrushSize(refineMode ? refineBrushSize : brushSize);
  }, [brushSize, refineBrushSize, refineMode]);

  useEffect(() => {
    engineRef.current?.setBrushHardness(refineHardnessPct / 100);
  }, [refineHardnessPct]);

  useEffect(() => {
    engineRef.current?.setShowRemovedOverlay(showRemovedOverlay);
  }, [showRemovedOverlay]);

  useEffect(() => {
    engineRef.current?.setSmartTolerance(smartTolerance);
  }, [smartTolerance]);

  // Atalhos de teclado no modo Refinar (ignora inputs/textareas/selects).
  useEffect(() => {
    if (!refineMode || resultLayerKind !== "mask") return;

    const isEditableTarget = (target: EventTarget | null): boolean => {
      if (!(target instanceof HTMLElement)) return false;
      const tag = target.tagName;
      return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || target.isContentEditable;
    };

    const onKeyDown = (event: KeyboardEvent) => {
      if (isEditableTarget(event.target)) return;
      const mod = event.ctrlKey || event.metaKey;
      const key = event.key.toLowerCase();

      if (mod && key === "z" && !event.shiftKey) {
        event.preventDefault();
        engineRef.current?.undoRefine();
        return;
      }
      if ((mod && key === "z" && event.shiftKey) || (event.ctrlKey && key === "y")) {
        event.preventDefault();
        engineRef.current?.redoRefine();
        return;
      }
      if (event.key === "[") {
        event.preventDefault();
        setRefineBrushSize((prev) =>
          Math.max(MIN_REFINE_BRUSH_SIZE_PX, prev - (prev <= 32 ? 4 : 8)),
        );
        return;
      }
      if (event.key === "]") {
        event.preventDefault();
        setRefineBrushSize((prev) =>
          Math.min(MAX_REFINE_BRUSH_SIZE_PX, prev + (prev < 32 ? 4 : 8)),
        );
        return;
      }
      if (event.code === "Space") {
        event.preventDefault();
        if (!event.repeat && spacePrevToolRef.current === null) {
          setTool((current) => {
            spacePrevToolRef.current = current;
            return "pan";
          });
        }
        return;
      }
      if (key === "r" && !mod) {
        setSmartLimitWarning(false);
        setTool("restore");
        return;
      }
      if (key === "e" && !mod) {
        setSmartLimitWarning(false);
        setTool("erase");
        return;
      }
      if (key === "g" && !mod) {
        setShowRemovedOverlay((prev) => !prev);
        return;
      }
      if (event.key === "Escape") {
        if (engineRef.current?.cancelSmartDrag()) {
          return;
        }
        onRefineModeRef.current?.(false);
      }
    };

    const onKeyUp = (event: KeyboardEvent) => {
      if (event.code === "Space" && spacePrevToolRef.current !== null) {
        const restoreTool = spacePrevToolRef.current;
        spacePrevToolRef.current = null;
        setTool(restoreTool);
      }
    };

    const onWindowBlur = () => {
      if (spacePrevToolRef.current !== null) {
        const restoreTool = spacePrevToolRef.current;
        spacePrevToolRef.current = null;
        setTool(restoreTool);
      }
    };

    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("keyup", onKeyUp);
    window.addEventListener("blur", onWindowBlur);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("keyup", onKeyUp);
      window.removeEventListener("blur", onWindowBlur);
      spacePrevToolRef.current = null;
    };
  }, [refineMode, resultLayerKind]);

  const hasResult = Boolean(resultUrl && resultLayerKind);
  const showBackdropPicker = resultLayerKind === "mask";
  const showRefineControls = refineMode && resultLayerKind === "mask" && Boolean(proxyUrl);
  const activeBrushSize = refineMode ? refineBrushSize : brushSize;
  const cursorClass = !proxyUrl
    ? "cursor-default"
    : tool === "brush" || tool === "eraser" || tool === "restore" || tool === "erase"
      ? "cursor-crosshair"
      : tool === "smart_restore" || tool === "smart_erase"
        ? "cursor-crosshair"
        : "cursor-grab active:cursor-grabbing";
  const previewDiameterPx = Math.round(
    6 +
      ((Math.min(MAX_REFINE_BRUSH_SIZE_PX, Math.max(MIN_REFINE_BRUSH_SIZE_PX, activeBrushSize)) -
        MIN_REFINE_BRUSH_SIZE_PX) /
        (MAX_REFINE_BRUSH_SIZE_PX - MIN_REFINE_BRUSH_SIZE_PX)) *
        20,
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

        <div className="flex items-center gap-2">
          {hasResult && showBackdropPicker && onRefineModeChange && (
            <button
              type="button"
              onClick={() => onRefineModeChange(!refineMode)}
              className="rounded border px-2.5 py-1 text-xs font-semibold transition-colors hover:opacity-90"
              style={{
                borderColor: refineMode ? "var(--accent-bg)" : "var(--border-strong)",
                color: refineMode ? "var(--accent-fg)" : "var(--text-primary)",
                backgroundColor: refineMode ? "var(--accent-bg)" : "var(--bg-surface)",
              }}
            >
              {refineMode ? messages.refine.doneButton : messages.refine.openButton}
            </button>
          )}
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
      </div>

      {showRefineControls && (
        <div
          className="flex flex-col gap-2 border-b px-3 py-2 text-[11px]"
          style={{
            borderColor: "var(--border-subtle)",
            backgroundColor: "var(--bg-surface)",
            color: "var(--text-secondary)",
          }}
        >
          <div className="flex flex-wrap items-center gap-2">
            <div className="flex overflow-hidden rounded border" style={{ borderColor: "var(--border-strong)" }}>
              {(["restore", "erase", "smart_restore", "smart_erase", "pan"] as const).map((t) => {
                const label =
                  t === "restore"
                    ? messages.refine.restore
                    : t === "erase"
                      ? messages.refine.erase
                      : t === "smart_restore"
                        ? messages.refine.smartRestore
                        : t === "smart_erase"
                          ? messages.refine.smartErase
                          : messages.refine.pan;
                return (
                  <button
                    key={t}
                    type="button"
                    onClick={() => {
                      setSmartLimitWarning(false);
                      setTool(t);
                    }}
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

            {(tool === "restore" || tool === "erase") && (
              <>
                <label className="flex items-center gap-2">
                  <span>{messages.refine.brushSize}</span>
                  <input
                    type="range"
                    min={MIN_REFINE_BRUSH_SIZE_PX}
                    max={MAX_REFINE_BRUSH_SIZE_PX}
                    value={refineBrushSize}
                    aria-label={messages.refine.brushSize}
                    onChange={(e) => setRefineBrushSize(Number(e.target.value))}
                    className="w-24"
                  />
                  <span className="w-9 font-mono">{refineBrushSize}px</span>
                  <span
                    aria-hidden="true"
                    title={messages.refine.brushSizePreview}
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
                        borderStyle: tool === "erase" ? "dashed" : "solid",
                        borderColor: "var(--text-primary)",
                        boxShadow: "0 0 0 1px var(--bg-surface)",
                      }}
                    />
                  </span>
                </label>

                <label className="flex items-center gap-2">
                  <span>{messages.refine.hardness}</span>
                  <input
                    type="range"
                    min={0}
                    max={100}
                    value={refineHardnessPct}
                    aria-label={messages.refine.hardness}
                    onChange={(e) => setRefineHardnessPct(Number(e.target.value))}
                    className="w-20"
                  />
                  <span className="w-9 font-mono">{refineHardnessPct}%</span>
                </label>
              </>
            )}

            {(tool === "smart_restore" || tool === "smart_erase") && (
              <label className="flex items-center gap-2">
                <span>{messages.refine.tolerance}</span>
                <input
                  type="range"
                  min={MIN_SMART_TOLERANCE}
                  max={MAX_SMART_TOLERANCE}
                  value={smartTolerance}
                  aria-label={messages.refine.tolerance}
                  onChange={(e) => setSmartTolerance(Number(e.target.value))}
                  className="w-24"
                />
                <span className="w-7 font-mono">{smartTolerance}</span>
              </label>
            )}

            <button
              type="button"
              onClick={() => setShowRemovedOverlay((prev) => !prev)}
              aria-pressed={showRemovedOverlay}
              className="rounded border px-2 py-1 text-[11px] font-medium"
              style={{
                borderColor: showRemovedOverlay ? "var(--text-primary)" : "var(--border-strong)",
                backgroundColor: showRemovedOverlay ? "var(--bg-elevated)" : "var(--bg-surface)",
                color: "var(--text-primary)",
              }}
            >
              {messages.refine.ghostOverlay}
            </button>

            <div className="ml-auto flex flex-wrap items-center gap-1">
              <button
                type="button"
                disabled={!refineState.canUndo}
                onClick={() => engineRef.current?.undoRefine()}
                className="rounded border px-2 py-1 disabled:opacity-40"
                style={{ borderColor: "var(--border-strong)", color: "var(--text-primary)" }}
              >
                {messages.refine.undo}
              </button>
              <button
                type="button"
                disabled={!refineState.canRedo}
                onClick={() => engineRef.current?.redoRefine()}
                className="rounded border px-2 py-1 disabled:opacity-40"
                style={{ borderColor: "var(--border-strong)", color: "var(--text-primary)" }}
              >
                {messages.refine.redo}
              </button>
              <button
                type="button"
                disabled={!refineState.isDirty}
                onClick={() => engineRef.current?.resetRefinedMask()}
                className="rounded border px-2 py-1 disabled:opacity-40"
                style={{ borderColor: "var(--border-strong)", color: "var(--text-primary)" }}
              >
                {messages.refine.reset}
              </button>
            </div>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2 text-[10px]">
            <span>
              {tool === "smart_restore" || tool === "smart_erase"
                ? messages.refine.smartDragHint
                : messages.refine.shortcutsHint}
            </span>
            {smartLimitWarning && (
              <span style={{ color: "var(--status-warn)" }}>
                {messages.refine.smartLimitWarning}
              </span>
            )}
          </div>
        </div>
      )}

      {inpaintMode && !refineMode && proxyUrl && (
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
