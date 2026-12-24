import { describe, expect, it } from "vitest";
import { computeSmartSelectRegion } from "./smartSelect";

function fillRectRgba(
  buf: Uint8ClampedArray,
  width: number,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  r: number,
  g: number,
  b: number,
): void {
  for (let y = y0; y <= y1; y += 1) {
    for (let x = x0; x <= x1; x += 1) {
      const off = (y * width + x) * 4;
      buf[off] = r;
      buf[off + 1] = g;
      buf[off + 2] = b;
      buf[off + 3] = 255;
    }
  }
}

describe("smartSelect client-side region growing", () => {
  it("selects an enclosed light shirt without leaking into identical white background", () => {
    const w = 64;
    const h = 64;
    const img = new Uint8ClampedArray(w * h * 4);
    // Fundo branco (idêntico à camiseta).
    fillRectRgba(img, w, 0, 0, w - 1, h - 1, 248, 248, 248);
    // Contorno escuro fechado da camiseta (2px de espessura).
    fillRectRgba(img, w, 18, 18, 46, 46, 30, 30, 35);
    // Interior branco da camiseta.
    fillRectRgba(img, w, 20, 20, 44, 44, 248, 248, 248);

    const res = computeSmartSelectRegion(img, w, h, 32, 32, {
      tolerance: 24,
      edgeThreshold: 40,
      maxAreaRatio: 0.45,
    });

    expect(res.applied).toBe(true);
    expect(res.hitLimit).toBe(false);
    expect(res.rect).not.toBeNull();
    expect(res.alpha).not.toBeNull();

    // Deve permanecer estritamente confinado ao interior da camiseta (não vazar para 0,0).
    if (res.rect) {
      expect(res.rect.x).toBeGreaterThanOrEqual(16);
      expect(res.rect.y).toBeGreaterThanOrEqual(16);
      expect(res.rect.x + res.rect.width).toBeLessThanOrEqual(48);
      expect(res.rect.y + res.rect.height).toBeLessThanOrEqual(48);
    }
    // O gradiente Sobel 3x3 interrompe na borda interna junto ao contorno escuro (23x23 = 529 px),
    // evitando vazar para o fundo branco idêntico e sem selecionar o contorno preto.
    expect(res.pixelCount).toBeGreaterThanOrEqual(23 * 23);
    expect(res.pixelCount).toBeLessThanOrEqual(25 * 25);
  });

  it("respects color tolerance for shaded areas", () => {
    const w = 48;
    const h = 48;
    const img = new Uint8ClampedArray(w * h * 4);
    fillRectRgba(img, w, 0, 0, w - 1, h - 1, 20, 20, 20);
    fillRectRgba(img, w, 8, 8, 24, 38, 245, 245, 245);
    // Sombra suave da camiseta (diferença perceptual ~30).
    fillRectRgba(img, w, 25, 8, 38, 38, 215, 215, 215);

    const tight = computeSmartSelectRegion(img, w, h, 14, 20, {
      tolerance: 10,
      edgeThreshold: 99,
      maxAreaRatio: 0.8,
    });
    const wide = computeSmartSelectRegion(img, w, h, 14, 20, {
      tolerance: 35,
      edgeThreshold: 99,
      maxAreaRatio: 0.8,
    });

    expect(tight.applied).toBe(true);
    expect(wide.applied).toBe(true);
    expect(wide.pixelCount).toBeGreaterThan(tight.pixelCount);
  });

  it("aborts safely when clicking an unclosed region exceeding maxAreaRatio or maxIterations", () => {
    const w = 64;
    const h = 64;
    const img = new Uint8ClampedArray(w * h * 4);
    fillRectRgba(img, w, 0, 0, w - 1, h - 1, 240, 240, 240);

    const byArea = computeSmartSelectRegion(img, w, h, 32, 32, {
      tolerance: 24,
      maxAreaRatio: 0.2,
    });
    expect(byArea.applied).toBe(false);
    expect(byArea.hitLimit).toBe(true);
    expect(byArea.rect).toBeNull();
    expect(byArea.alpha).toBeNull();

    const byIter = computeSmartSelectRegion(img, w, h, 32, 32, {
      tolerance: 24,
      maxAreaRatio: 0.99,
      maxIterations: 80,
    });
    expect(byIter.applied).toBe(false);
    expect(byIter.hitLimit).toBe(true);
  });
});
