import { describe, expect, it } from "vitest";
import {
  buildBrushStampRgba,
  clampRect,
  composeRgbaWithAlphaMask,
  computeBrushAlpha,
  computeStrokeBounds,
  interpolateStrokePoints,
  MaskPatchHistory,
  unionRect,
} from "./maskBrush";

describe("maskBrush pure geometry and radial falloff", () => {
  it("computes smoothstep alpha falloff controlled by hardness", () => {
    expect(computeBrushAlpha(0, 0.75)).toBe(1);
    expect(computeBrushAlpha(0.75, 0.75)).toBe(1);
    expect(computeBrushAlpha(0.875, 0.75)).toBeCloseTo(0.5, 3);
    expect(computeBrushAlpha(1, 0.75)).toBe(0);
    expect(computeBrushAlpha(1.2, 0.75)).toBe(0);

    // Dureza 0% (macio) cai continuamente entre o centro e a borda.
    expect(computeBrushAlpha(0.5, 0)).toBeCloseTo(0.5, 3);
    // Dureza 100% (duro) mantém alpha máximo até a borda.
    expect(computeBrushAlpha(0.99, 1)).toBe(1);
  });

  it("builds restore stamp with pure white RGB to prevent dark color bleed", () => {
    const restore = buildBrushStampRgba(16, 0.75, "restore");
    expect(restore.size).toBe(16);
    const centerOff = (8 * 16 + 8) * 4;
    expect(restore.data[centerOff]).toBe(255);
    expect(restore.data[centerOff + 1]).toBe(255);
    expect(restore.data[centerOff + 2]).toBe(255);
    expect(restore.data[centerOff + 3]).toBe(255);
    // Pixel no canto externo deve ter alpha 0.
    expect(restore.data[3]).toBe(0);

    const erase = buildBrushStampRgba(12, 0.5, "erase");
    const eraseCenter = (6 * 12 + 6) * 4;
    expect(erase.data[eraseCenter]).toBe(0);
    expect(erase.data[eraseCenter + 3]).toBe(255);
  });

  it("interpolates stroke points continuously and clamps dirty rects", () => {
    const single = interpolateStrokePoints(10, 10, 10, 10, 4);
    expect(single).toEqual([{ x: 10, y: 10 }]);

    const pts = interpolateStrokePoints(0, 0, 20, 0, 5);
    expect(pts.length).toBe(4);
    expect(pts.at(-1)).toEqual({ x: 20, y: 0 });

    const clamped = clampRect({ x: -10, y: 5, width: 50, height: 100 }, 30, 60);
    expect(clamped).toEqual({ x: 0, y: 5, width: 30, height: 55 });

    const merged = unionRect({ x: 10, y: 10, width: 20, height: 20 }, { x: 25, y: 5, width: 15, height: 15 });
    expect(merged).toEqual({ x: 10, y: 5, width: 30, height: 25 });

    const bounds = computeStrokeBounds(5, 5, 15, 15, 4, 100, 100);
    expect(bounds).toEqual({ x: 0, y: 0, width: 21, height: 21 });
  });
});

describe("MaskPatchHistory dirty-rect undo/redo and reset", () => {
  const makeEntry = (val: number, isReset = false) => ({
    rect: { x: 2, y: 3, width: 4, height: 4 },
    before: { width: 4, height: 4, data: new Uint8ClampedArray(64).fill(0) },
    after: { width: 4, height: 4, data: new Uint8ClampedArray(64).fill(val) },
    isReset,
  });

  it("supports undo/redo, truncates redo branch and keeps reset reversible", () => {
    const history = new MaskPatchHistory(3);
    expect(history.isDirty).toBe(false);
    expect(history.canUndo).toBe(false);

    history.push(makeEntry(10));
    history.push(makeEntry(20));
    expect(history.isDirty).toBe(true);
    expect(history.canUndo).toBe(true);
    expect(history.canRedo).toBe(false);

    const u1 = history.undo();
    expect(u1?.after.data[0]).toBe(20);
    expect(history.canRedo).toBe(true);

    // Nova edição trunca o ramo de redo.
    history.push(makeEntry(30));
    expect(history.canRedo).toBe(false);

    // Resetar marca isDirty=false, mas permanece reversível via Ctrl+Z.
    history.push(makeEntry(0, true));
    expect(history.isDirty).toBe(false);
    expect(history.canUndo).toBe(true);

    history.undo();
    expect(history.isDirty).toBe(true);

    // Capacidade máxima remove entradas mais antigas.
    history.push(makeEntry(40));
    history.push(makeEntry(50));
    expect(history.length).toBe(3);
  });
});

describe("composeRgbaWithAlphaMask color-bleed prevention", () => {
  it("preserves exact original RGB on light restored areas with zero dark bleed", () => {
    // Camiseta branca pura (255, 255, 255, 255) restaurada em alpha parcial e total.
    const src = new Uint8ClampedArray([
      255, 255, 255, 255,
      250, 248, 245, 255,
      255, 255, 255, 255,
    ]);
    const mask = new Uint8ClampedArray([
      255, 255, 255, 0,
      255, 255, 255, 128,
      255, 255, 255, 255,
    ]);
    const composed = composeRgbaWithAlphaMask(src, mask);
    expect(Array.from(composed)).toEqual([
      255, 255, 255, 0,
      250, 248, 245, 128,
      255, 255, 255, 255,
    ]);
  });
});
