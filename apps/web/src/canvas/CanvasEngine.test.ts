import { describe, expect, it } from "vitest";
import { clampUnit, normalizedRoiToPixels, screenToNormalized } from "./CanvasEngine";
import { ptBR } from "../i18n/pt-BR";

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
});

describe("i18n catalog integrity", () => {
  it("contains non-empty strings across top-level message namespaces", () => {
    expect(ptBR.operations.inpaint).toContain("Remoção de Objetos");
    expect(ptBR.errors["errors.job.ownershipAttestationRequired"].length).toBeGreaterThan(0);
    expect(ptBR.job.ledgerStates.refunded.length).toBeGreaterThan(0);
  });
});
