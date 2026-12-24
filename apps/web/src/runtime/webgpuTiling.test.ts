import { describe, expect, it } from "vitest";
import {
  buildFeatheredMaskAlpha,
  computeInpaintRoiBox,
  computeWebGpuTileGrid,
  decodeNchwRgbFloat,
  HannTiledAccumulator,
  makeHannFeatherWeight2d,
  normalizeRgb01ToNchwFloat32,
} from "./webgpuTiling";

describe("webgpuTiling pure helpers", () => {
  it("computes deterministic overlapping tile grid covering 100% of image", () => {
    const small = computeWebGpuTileGrid(64, 48, 128, 16);
    expect(small).toEqual([{ x0: 0, y0: 0, x1: 64, y1: 48, width: 64, height: 48 }]);

    const large = computeWebGpuTileGrid(300, 260, 128, 16);
    expect(large.length).toBeGreaterThanOrEqual(6);
    const maxX = Math.max(...large.map((t) => t.x1));
    const maxY = Math.max(...large.map((t) => t.y1));
    expect(maxX).toBe(300);
    expect(maxY).toBe(260);
    for (const t of large) {
      expect(t.width).toBeLessThanOrEqual(128);
      expect(t.height).toBeLessThanOrEqual(128);
    }
  });

  it("blends overlapping uniform tiles seamlessly via 2D Hann accumulator", () => {
    const outW = 128;
    const outH = 64;
    const acc = new HannTiledAccumulator(outW, outH);
    const makeSolidTile = (w: number, h: number) => {
      const rgb = new Float32Array(w * h * 3);
      for (let i = 0; i < w * h; i += 1) {
        rgb[i * 3] = 0.8;
        rgb[i * 3 + 1] = 0.4;
        rgb[i * 3 + 2] = 0.2;
      }
      return rgb;
    };

    const t0 = makeSolidTile(80, 64);
    const w0 = makeHannFeatherWeight2d(80, 64, 32, {
      hasLeft: false,
      hasTop: false,
      hasRight: true,
      hasBottom: false,
    });
    const t1 = makeSolidTile(80, 64);
    const w1 = makeHannFeatherWeight2d(80, 64, 32, {
      hasLeft: true,
      hasTop: false,
      hasRight: false,
      hasBottom: false,
    });

    acc.addTileRgbFloat(t0, 80, 64, 0, 0, w0);
    acc.addTileRgbFloat(t1, 80, 64, 48, 0, w1);
    const rgba = acc.finalizeRgba();

    for (let x = 0; x < outW; x += 1) {
      const off = (32 * outW + x) * 4;
      expect(Math.abs((rgba[off] ?? 0) - 204)).toBeLessThanOrEqual(1);
      expect(Math.abs((rgba[off + 1] ?? 0) - 102)).toBeLessThanOrEqual(1);
      expect(Math.abs((rgba[off + 2] ?? 0) - 51)).toBeLessThanOrEqual(1);
      expect(rgba[off + 3]).toBe(255);
    }
  });

  it("computes aligned inpaint ROI box and feathers mask borders", () => {
    const roi = computeInpaintRoiBox(
      1000,
      800,
      { x: 0.4, y: 0.4, width: 0.1, height: 0.1 },
      64,
    );
    expect(roi.width % 8).toBe(0);
    expect(roi.height % 8).toBe(0);
    expect(roi.left).toBeGreaterThanOrEqual(0);
    expect(roi.top).toBeGreaterThanOrEqual(0);
    expect(roi.left + roi.width).toBeLessThanOrEqual(1000);
    expect(roi.top + roi.height).toBeLessThanOrEqual(800);

    const w = 32;
    const h = 32;
    const mask = new Uint8Array(w * h);
    for (let y = 12; y <= 20; y += 1) {
      for (let x = 12; x <= 20; x += 1) {
        mask[y * w + x] = 255;
      }
    }
    const feathered = buildFeatheredMaskAlpha(mask, w, h, 4);
    expect(feathered[16 * w + 16]).toBe(255);
    expect(feathered[0]).toBe(0);
    expect(feathered[16 * w + 9]).toBeGreaterThan(0);
    expect(feathered[16 * w + 9]).toBeLessThan(255);
  });

  it("normalizes RGB [0,1] to NCHW and decodes both [0,1] and [0,255] NCHW outputs", () => {
    const rgba = new Uint8ClampedArray([255, 128, 0, 255]);
    const nchw = normalizeRgb01ToNchwFloat32(rgba, 1, 1);
    expect(nchw[0]).toBeCloseTo(1, 3);
    expect(nchw[1]).toBeCloseTo(128 / 255, 3);
    expect(nchw[2]).toBeCloseTo(0, 3);

    const unitOut = decodeNchwRgbFloat([0.5, 0.25, 1.0], 1, 1, false);
    expect(unitOut[0]).toBeCloseTo(0.5, 3);
    expect(unitOut[1]).toBeCloseTo(0.25, 3);
    expect(unitOut[2]).toBeCloseTo(1, 3);

    const byteOut = decodeNchwRgbFloat([255, 127.5, 0], 1, 1, false);
    expect(byteOut[0]).toBeCloseTo(1, 3);
    expect(byteOut[1]).toBeCloseTo(0.5, 2);
    expect(byteOut[2]).toBeCloseTo(0, 3);
  });
});
