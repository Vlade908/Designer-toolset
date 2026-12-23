import { afterEach, describe, expect, it } from "vitest";
import {
  clampSplitPosition,
  clampUnit,
  computeFitTransform,
  normalizedRoiToPixels,
  screenToNormalized,
} from "./CanvasEngine";
import {
  type AssetUploadResponse,
  estimateUpscaleOutput,
  getAssetDownloadUrl,
  getAssetProxyUrl,
  getTransparentExportUrl,
  type JobResult,
  loadActiveAsset,
  loadActiveResult,
  saveActiveAsset,
  saveActiveResult,
} from "../api/client";
import { ptBR } from "../i18n/pt-BR";

afterEach(() => {
  window.sessionStorage.clear();
});

describe("CanvasEngine normalized coordinate helpers", () => {
  it("clamps coordinates strictly to [0, 1]", () => {
    expect(clampUnit(-0.5)).toBe(0);
    expect(clampUnit(0.42)).toBe(0.42);
    expect(clampUnit(1.9)).toBe(1);
    expect(clampUnit(Number.NaN)).toBe(0);
  });

  it("maps screen coordinates to normalized space independent of proxy scale", () => {
    const pt = screenToNormalized(150, 200, { scale: 0.5, offsetX: 50, offsetY: 100 }, 400, 400);
    expect(pt.x).toBeCloseTo(0.5, 4);
    expect(pt.y).toBeCloseTo(0.5, 4);
  });

  it("projects normalized ROI onto original full resolution pixels", () => {
    const box = normalizedRoiToPixels({ x: 0.25, y: 0.5, width: 0.5, height: 0.25 }, 4000, 2000);
    expect(box).toEqual({ x: 1000, y: 1000, width: 2000, height: 500 });
  });

  it("fits landscape and portrait images cleanly in desktop and mobile viewports", () => {
    const cases = [
      { vw: 960, vh: 540, iw: 1920, ih: 1080 },
      { vw: 960, vh: 540, iw: 1080, ih: 1920 },
      { vw: 360, vh: 320, iw: 1920, ih: 1080 },
      { vw: 360, vh: 320, iw: 1080, ih: 1920 },
    ];
    for (const c of cases) {
      const t = computeFitTransform(c.vw, c.vh, c.iw, c.ih, 16);
      const drawnW = c.iw * t.scale;
      const drawnH = c.ih * t.scale;
      expect(drawnW / drawnH).toBeCloseTo(c.iw / c.ih, 5);
      expect(t.offsetX).toBeGreaterThanOrEqual(0);
      expect(t.offsetY).toBeGreaterThanOrEqual(0);
      expect(t.offsetX + drawnW).toBeLessThanOrEqual(c.vw + 0.001);
      expect(t.offsetY + drawnH).toBeLessThanOrEqual(c.vh + 0.001);
    }
  });
});

describe("sessionStorage active asset persistence", () => {
  const sampleAsset = (expiresAt: string): AssetUploadResponse => ({
    assetId: "ast-123",
    mimeType: "image/png",
    width: 1200,
    height: 800,
    sha256: "a".repeat(64),
    proxyUrl: "/api/v1/assets/proxy-123",
    proxyWidth: 1200,
    proxyHeight: 800,
    metadataStripped: true,
    expiresAt,
  });

  it("persists and restores a non-expired asset", () => {
    const future = new Date(Date.now() + 10 * 60 * 1000).toISOString();
    const asset = sampleAsset(future);
    saveActiveAsset(asset);
    expect(loadActiveAsset()).toEqual(asset);

    saveActiveAsset(null);
    expect(loadActiveAsset()).toBeNull();
  });

  it("drops expired assets automatically on load", () => {
    const past = new Date(Date.now() - 1000).toISOString();
    saveActiveAsset(sampleAsset(past));
    expect(loadActiveAsset()).toBeNull();
  });

  it("clamps split comparison position and builds transparent export url", () => {
    expect(clampSplitPosition(-0.2)).toBe(0);
    expect(clampSplitPosition(0.5)).toBe(0.5);
    expect(clampSplitPosition(1.8)).toBe(1);

    const url = getTransparentExportUrl("src-1", "mask-2");
    expect(url).toBe("/api/v1/assets/src-1/export?maskAssetId=mask-2");
    expect(getAssetProxyUrl("up-1", 1600)).toBe("/api/v1/assets/up-1/proxy?maxEdge=1600");
    expect(getAssetDownloadUrl("up-1")).toBe("/api/v1/assets/up-1?download=1");

    const okEst = estimateUpscaleOutput(1920, 1080, 2, 16);
    expect(okEst.outWidth).toBe(3840);
    expect(okEst.outHeight).toBe(2160);
    expect(okEst.exceedsTier).toBe(false);

    const badEst = estimateUpscaleOutput(1920, 1080, 4, 16);
    expect(badEst.exceedsTier).toBe(true);

    const sampleResult: JobResult = {
      layerType: "mask",
      assetId: "mask-2",
      offset: { x: 0, y: 0 },
      boundingBox: { width: 1200, height: 800 },
      provenance: { model: "birefnet-fp16", modelVersion: "1.0", executionMode: "server" },
    };
    saveActiveResult(sampleResult);
    expect(loadActiveResult()).toEqual(sampleResult);
    saveActiveResult(null);
    expect(loadActiveResult()).toBeNull();
  });
});

describe("i18n catalog integrity", () => {
  it("contains non-empty strings across top-level message namespaces", () => {
    expect(ptBR.operations.inpaint).toContain("Remoção de Objetos");
    expect(ptBR.errors["errors.job.ownershipAttestationRequired"].length).toBeGreaterThan(0);
    expect(ptBR.job.ledgerStates.refunded.length).toBeGreaterThan(0);
  });
});
