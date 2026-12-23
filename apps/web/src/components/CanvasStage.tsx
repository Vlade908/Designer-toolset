import { useEffect, useRef, useState } from "react";
import { CanvasEngine } from "../canvas/CanvasEngine";
import { messages } from "../i18n";

interface CanvasStageProps {
  proxyUrl: string | null;
  onProxyError?: () => void;
}

export function CanvasStage({ proxyUrl, onProxyError }: CanvasStageProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const engineRef = useRef<CanvasEngine | null>(null);
  const onProxyErrorRef = useRef(onProxyError);
  onProxyErrorRef.current = onProxyError;
  const [zoomPercent, setZoomPercent] = useState(100);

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

  return (
    <section
      className="relative flex flex-1 min-h-[360px] lg:min-h-[540px] flex-col rounded-md border"
      style={{
        backgroundColor: "var(--canvas-bg)",
        borderColor: "var(--border-subtle)",
      }}
    >
      <div
        className="flex items-center justify-between border-b px-3 py-2 text-xs"
        style={{
          borderColor: "var(--border-subtle)",
          color: "var(--text-secondary)",
        }}
      >
        <span className="font-mono">
          {messages.canvas.zoomLabel}: {zoomPercent}%
        </span>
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
