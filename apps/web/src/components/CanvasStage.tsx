import { useEffect, useRef, useState } from "react";
import { CanvasEngine } from "../canvas/CanvasEngine";
import { messages } from "../i18n";

interface CanvasStageProps {
  proxyUrl: string | null;
}

export function CanvasStage({ proxyUrl }: CanvasStageProps) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const engineRef = useRef<CanvasEngine | null>(null);
  const [zoomPercent, setZoomPercent] = useState(100);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const engine = new CanvasEngine(canvas, (zoom) => {
      setZoomPercent(zoom);
    });
    engineRef.current = engine;
    engine.resize();

    const observer = new ResizeObserver(() => {
      engine.resize();
    });
    observer.observe(canvas);

    return () => {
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
    void engine.setProxyFromUrl(proxyUrl).catch(() => {
      engine.clear();
    });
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

      <div className="relative flex-1 overflow-hidden">
        <canvas
          ref={canvasRef}
          aria-label={messages.canvas.ariaLabel}
          className="h-full w-full block cursor-grab active:cursor-grabbing"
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
