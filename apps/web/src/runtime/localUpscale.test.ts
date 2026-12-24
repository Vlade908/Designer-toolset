import { describe, expect, it } from "vitest";
import { errorMessageForOperation } from "../i18n";
import {
  applyUnsharpMaskRgba,
  MAX_LOCAL_UPSCALE_EDGE,
  planUpscaleTiles,
  validateLocalUpscaleBounds,
} from "./localUpscale";

describe("localUpscale tiled non-AI fallback", () => {
  it("partitions output dimensions into exact non-overlapping tiles with clamped padding", () => {
    const outW = 1200;
    const outH = 900;
    const tiles = planUpscaleTiles(outW, outH, 512, 4);
    expect(tiles.length).toBe(6); // 3 cols x 2 rows

    let coveredArea = 0;
    for (const t of tiles) {
      coveredArea += t.dstW * t.dstH;
      expect(t.dstX - t.padLeft).toBeGreaterThanOrEqual(0);
      expect(t.dstY - t.padTop).toBeGreaterThanOrEqual(0);
      expect(t.dstX + t.dstW + t.padRight).toBeLessThanOrEqual(outW);
      expect(t.dstY + t.dstH + t.padBottom).toBeLessThanOrEqual(outH);
    }
    expect(coveredArea).toBe(outW * outH);
  });

  it("applies unsharp mask only to high-contrast RGB edges and preserves alpha", () => {
    const w = 5;
    const h = 5;
    const rgba = new Uint8ClampedArray(w * h * 4);
    for (let y = 0; y < h; y += 1) {
      for (let x = 0; x < w; x += 1) {
        const off = (y * w + x) * 4;
        const val = x >= 2 ? 200 : 60;
        rgba[off] = val;
        rgba[off + 1] = val;
        rgba[off + 2] = val;
        rgba[off + 3] = 180;
      }
    }

    const identity = applyUnsharpMaskRgba(rgba, w, h, 0);
    expect(Array.from(identity)).toEqual(Array.from(rgba));

    const sharp = applyUnsharpMaskRgba(rgba, w, h, 0.35, 4);
    // Borda clara (x=2, y=2) deve subir acima de 200 e borda escura (x=1, y=2) cair abaixo de 60.
    const brightEdgeOff = (2 * w + 2) * 4;
    const darkEdgeOff = (2 * w + 1) * 4;
    expect(sharp[brightEdgeOff]).toBeGreaterThan(200);
    expect(sharp[darkEdgeOff]).toBeLessThan(60);
    // Alpha preservado intacto.
    expect(sharp[brightEdgeOff + 3]).toBe(180);
    expect(sharp[darkEdgeOff + 3]).toBe(180);
  });

  it("validates tier megapixel cap and browser safety ceiling", () => {
    expect(validateLocalUpscaleBounds(1000, 1000, 2, 16)).toEqual({
      ok: true,
      outWidth: 2000,
      outHeight: 2000,
    });
    expect(validateLocalUpscaleBounds(2000, 1500, 4, 16)).toEqual({
      ok: false,
      reason: "exceeds_tier",
    });
    expect(validateLocalUpscaleBounds(MAX_LOCAL_UPSCALE_EDGE, 1000, 2)).toEqual({
      ok: false,
      reason: "exceeds_browser_limit",
    });
  });
});

describe("contextual cloudWorkerOffline error messages", () => {
  it("returns operation-specific copy for remove_bg, upscale and inpaint", () => {
    const removeBgMsg = errorMessageForOperation("errors.job.cloudWorkerOffline", "remove_bg");
    const upscaleMsg = errorMessageForOperation("errors.job.cloudWorkerOffline", "upscale");
    const inpaintMsg = errorMessageForOperation("errors.job.cloudWorkerOffline", "inpaint");

    expect(removeBgMsg).toContain("BiRefNet");
    expect(upscaleMsg).toContain("Real-ESRGAN");
    expect(upscaleMsg).toContain("Local · WebGPU");
    expect(upscaleMsg).not.toContain("remoção de fundo");
    expect(inpaintMsg).toContain("LaMa");
    expect(inpaintMsg).toContain("Local · WebGPU");
    expect(inpaintMsg).not.toContain("remoção de fundo");
  });
});
