import { describe, expect, it } from "vitest";
import { MaskPatchHistory } from "./maskBrush";
import {
  applySmartSelectCommitToBuffer,
  computeSmartSelectRegion,
  computeSobelGradientMap,
  SmartSelectSession,
} from "./smartSelect";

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

  it("caches Sobel map and matches direct computation on enclosed contours", () => {
    const w = 64;
    const h = 64;
    const img = new Uint8ClampedArray(w * h * 4);
    fillRectRgba(img, w, 0, 0, w - 1, h - 1, 248, 248, 248);
    fillRectRgba(img, w, 18, 18, 46, 46, 30, 30, 35);
    fillRectRgba(img, w, 20, 20, 44, 44, 248, 248, 248);

    const sobelMap = computeSobelGradientMap(img, w, h);
    expect(sobelMap.length).toBe(w * h);
    const direct = computeSmartSelectRegion(img, w, h, 32, 32, {
      tolerance: 24,
      edgeThreshold: 40,
      maxAreaRatio: 0.45,
    });
    const cached = computeSmartSelectRegion(img, w, h, 32, 32, {
      tolerance: 24,
      edgeThreshold: 40,
      maxAreaRatio: 0.45,
      sobelMap,
    });
    expect(cached.applied).toBe(true);
    expect(cached.pixelCount).toBe(direct.pixelCount);
    expect(cached.rect).toEqual(direct.rect);
  });

  it("unions multi-seed drag into distinct previews, commits 1 undo patch and supports cancel", () => {
    const w = 64;
    const h = 64;
    const img = new Uint8ClampedArray(w * h * 4);
    fillRectRgba(img, w, 0, 0, w - 1, h - 1, 245, 245, 245);
    // Duas regiões fechadas separadas.
    fillRectRgba(img, w, 6, 6, 24, 24, 25, 25, 30);
    fillRectRgba(img, w, 8, 8, 22, 22, 245, 245, 245);
    fillRectRgba(img, w, 36, 36, 54, 54, 25, 25, 30);
    fillRectRgba(img, w, 38, 38, 52, 52, 245, 245, 245);

    const sobelMap = computeSobelGradientMap(img, w, h);
    const restoreSession = new SmartSelectSession(img, w, h, "smart_restore", {
      tolerance: 24,
      edgeThreshold: 40,
      maxAreaRatio: 0.6,
      sobelMap,
    });
    expect(restoreSession.addSeed(15, 15, true).changed).toBe(true);
    expect(restoreSession.addSeed(45, 45, false).changed).toBe(true);

    const previewRestore = restoreSession.buildPreviewOverlayRgba();
    expect(previewRestore).not.toBeNull();
    // Deve cobrir ambas as regiões na union rect.
    expect(previewRestore?.rect.x).toBeLessThanOrEqual(8);
    expect(
      (previewRestore?.rect.x ?? 0) + (previewRestore?.rect.width ?? 0),
    ).toBeGreaterThanOrEqual(52);

    const eraseSession = new SmartSelectSession(img, w, h, "smart_erase", {
      tolerance: 24,
      edgeThreshold: 40,
      maxAreaRatio: 0.6,
      sobelMap,
    });
    eraseSession.addSeed(15, 15, true);
    const previewErase = eraseSession.buildPreviewOverlayRgba();
    expect(previewErase).not.toBeNull();
    // Cores de preview distintas entre restaurar e apagar.
    const findColoredPixel = (data: Uint8ClampedArray) => {
      for (let i = 0; i < data.length; i += 4) {
        if ((data[i + 3] ?? 0) > 0 && (data[i] ?? 0) !== (data[i + 1] ?? 0)) {
          return [data[i], data[i + 1], data[i + 2]];
        }
      }
      return null;
    };
    expect(findColoredPixel(previewRestore!.data)).not.toEqual(
      findColoredPixel(previewErase!.data),
    );

    // Commit consolida tudo em 1 único patch de Undo.
    const maskRgba = new Uint8ClampedArray(w * h * 4);
    for (let i = 0; i < maskRgba.length; i += 4) {
      maskRgba[i] = 255;
      maskRgba[i + 1] = 255;
      maskRgba[i + 2] = 255;
      maskRgba[i + 3] = 0;
    }
    const history = new MaskPatchHistory(10);
    const commit = restoreSession.buildCommitPatch();
    expect(commit).not.toBeNull();
    expect(
      applySmartSelectCommitToBuffer(maskRgba, w, h, commit!, "smart_restore", history),
    ).toBe(true);
    expect(history.length).toBe(1);
    expect(maskRgba[(15 * w + 15) * 4 + 3]).toBe(255);
    expect(maskRgba[(45 * w + 45) * 4 + 3]).toBe(255);

    // Arraste até fundo aberto dispara hitLimit sem corromper seleção prévia.
    const guardSession = new SmartSelectSession(img, w, h, "smart_restore", {
      tolerance: 24,
      edgeThreshold: 40,
      maxAreaRatio: 0.25,
      sobelMap,
    });
    expect(guardSession.addSeed(15, 15, true).changed).toBe(true);
    const prevCount = guardSession.pixelCount;
    expect(guardSession.addSeed(2, 2, false).hitLimit).toBe(true);
    expect(guardSession.pixelCount).toBe(prevCount);

    // Cancelamento não deixa commit pendente.
    guardSession.cancel();
    expect(guardSession.buildCommitPatch()).toBeNull();
    expect(guardSession.buildPreviewOverlayRgba()).toBeNull();
  });
});
