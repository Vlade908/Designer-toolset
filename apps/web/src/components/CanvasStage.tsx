import { useEffect, useRef, useState } from "react";
import {
  type BackdropStyle,
  CanvasEngine,
  type CompareViewMode,
  type ResultLayerKind,
} from "../canvas/CanvasEngine";
import { messages } from "../i18n";

interface CanvasStageProps {
  proxyUrl: string | null;
  resultUrl: string | null;
  resultLayerKind: ResultLayerKind | null;
  onProxyError?: () => void;
}

export function CanvasStage({
  proxyUrl,
  resultUrl,
  resultLayerKind,
  onProxyError,
}: CanvasStageProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const engineRef = useRef<CanvasEngine | null>(null);
  const onProxyErrorRef = useRef(onProxyError);
  onProxyErrorRef.current = onProxyError;

  const [zoomPercent, setZoomPercent] = useState(100);
  const [viewMode, setViewMode] = useState<CompareViewMode>("after");
  const [backdrop, setBackdrop] = useState<BackdropStyle>("checkerboard");
  const [splitPercent, setSplitPercent] = useState(50);

  useEffect(() => {
    const container = containerRef.current;
    const canvas = canvasRef.current;
    if (!container || !canvas) return;
    const engine = new CanvasEngine(canvas, (zoom) => {
      setZoomPercent(zoom);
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
    void engine.setProxyFromUrl(proxyUrl).catch(() => {
      if (cancelled) return;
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
    void engine.setResultLayer(resultUrl, resultLayerKind).catch(() => {
      if (cancelled) return;
      void engine.setResultLayer(null, null);
    });
    return () => {
      cancelled = true;
    };
  }, [resultUrl, resultLayerKind]);

  useEffect(() => {
    engineRef.current?.setViewMode(viewMode);
  }, [viewMode]);

  useEffect(() => {
    engineRef.current?.setBackdropStyle(backdrop);
  }, [backdrop]);

  useEffect(() => {
    engineRef.current?.setSplitPosition(splitPercent / 100);
  }, [splitPercent]);

  const hasResult = Boolean(resultUrl && resultLayerKind);
  const showBackdropPicker = resultLayerKind === "mask";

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
          className="absolute inset-0 block cursor-grab active:cursor-grabbing"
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
}
