import { describe, expect, it, vi } from "vitest";
import {
  detectWebGpuCapability,
  MIN_WEBGPU_BUFFER_BYTES,
  MIN_WEBGPU_STORAGE_BUFFERS,
  resolveExecutionMode,
} from "./capabilities";
import {
  decodeOutputToAlphaRgba,
  DEFAULT_COLD_TIMEOUT_MS,
  DEFAULT_INFERENCE_TIMEOUT_MS,
  float16BitsToFloat32,
  float32ToFloat16Bits,
  LocalInferenceError,
  logitsToAlphaRgba,
  logWebGpuDevDiagnostic,
  normalizeRgbToNchwFloat32,
  refineAlphaProbabilities,
} from "./localInference";
import {
  clearModelCache,
  computeSha256Hex,
  downloadAndCacheModel,
  formatBytesMb,
  getCachedModelInfo,
  type ModelCacheStorage,
  ModelIntegrityError,
  readCachedModel,
  verifyModelSha256,
} from "./modelCache";
import {
  getLocalModelForOperation,
  LOCAL_BIREFNET_LITE_MODEL,
  LOCAL_LAMA_INPAINT_MODEL,
  LOCAL_MODEL_CATALOG,
  LOCAL_REALESRGAN_X4_MODEL,
  type LocalModelSpec,
  resolveOrtWasmPaths,
} from "./modelCatalog";
import { ptBR } from "../i18n/pt-BR";

function createMemoryStorage(): ModelCacheStorage {
  const store = new Map<string, Uint8Array>();
  return {
    async getInfo(key) {
      const found = store.get(key);
      return found ? { cached: true, sizeBytes: found.byteLength } : { cached: false, sizeBytes: 0 };
    },
    async read(key) {
      return store.get(key) ?? null;
    },
    async write(key, bytes) {
      store.set(key, bytes.slice());
    },
    async remove(key) {
      store.delete(key);
    },
  };
}

describe("WebGPU capability detection and fallback routing", () => {
  it("rejects disabled flag, mobile devices, low memory, missing gpu and adapter failures", async () => {
    expect(
      (await detectWebGpuCapability({ flagEnabled: false })).reason,
    ).toBe("feature_flag_off");

    expect(
      (
        await detectWebGpuCapability({
          flagEnabled: true,
          isCoarsePointer: true,
          userAgent: "Mozilla/5.0",
        })
      ).reason,
    ).toBe("mobile_device");

    expect(
      (
        await detectWebGpuCapability({
          flagEnabled: true,
          isCoarsePointer: false,
          userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0)",
        })
      ).reason,
    ).toBe("mobile_device");

    expect(
      (
        await detectWebGpuCapability({
          flagEnabled: true,
          isCoarsePointer: false,
          userAgent: "Desktop",
          deviceMemory: 2,
        })
      ).reason,
    ).toBe("low_memory");

    expect(
      (
        await detectWebGpuCapability({
          flagEnabled: true,
          isCoarsePointer: false,
          userAgent: "Desktop",
          deviceMemory: 8,
          gpu: null,
        })
      ).reason,
    ).toBe("no_webgpu");

    expect(
      (
        await detectWebGpuCapability({
          flagEnabled: true,
          isCoarsePointer: false,
          userAgent: "Desktop",
          deviceMemory: 8,
          gpu: { requestAdapter: async () => null },
        })
      ).reason,
    ).toBe("no_adapter");

    expect(
      (
        await detectWebGpuCapability({
          flagEnabled: true,
          isCoarsePointer: false,
          userAgent: "Desktop",
          deviceMemory: 8,
          gpu: {
            requestAdapter: async () => ({
              limits: { maxBufferSize: MIN_WEBGPU_BUFFER_BYTES - 1 },
              requestDevice: async () => ({}),
            }),
          },
        })
      ).reason,
    ).toBe("low_buffer_limit");

    expect(
      (
        await detectWebGpuCapability({
          flagEnabled: true,
          isCoarsePointer: false,
          userAgent: "Desktop",
          deviceMemory: 8,
          gpu: {
            requestAdapter: async () => ({
              limits: {
                maxBufferSize: MIN_WEBGPU_BUFFER_BYTES,
                maxStorageBuffersPerShaderStage: MIN_WEBGPU_STORAGE_BUFFERS - 1,
              },
              requestDevice: async () => ({}),
            }),
          },
        })
      ).reason,
    ).toBe("low_storage_buffers");

    expect(
      (
        await detectWebGpuCapability({
          flagEnabled: true,
          isCoarsePointer: false,
          userAgent: "Desktop",
          deviceMemory: 8,
          gpu: {
            requestAdapter: async () => ({
              limits: { maxBufferSize: MIN_WEBGPU_BUFFER_BYTES },
              requestDevice: async () => {
                throw new Error("device lost");
              },
            }),
          },
        })
      ).reason,
    ).toBe("device_failed");
  });

  it("enables WebGPU on capable desktop and destroys probe device", async () => {
    const destroy = vi.fn();
    const res = await detectWebGpuCapability({
      flagEnabled: true,
      isCoarsePointer: false,
      userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64)",
      deviceMemory: 16,
      gpu: {
        requestAdapter: async () => ({
          limits: { maxBufferSize: MIN_WEBGPU_BUFFER_BYTES * 2 },
          requestDevice: async () => ({ destroy }),
        }),
      },
    });
    expect(res.supported).toBe(true);
    expect(res.reason).toBe("ok");
    expect(destroy).toHaveBeenCalledTimes(1);
  });

  it("resolves execution mode for remove_bg, upscale and inpaint with safe server fallback", () => {
    expect(
      resolveExecutionMode({
        operation: "remove_bg",
        preference: "local_webgpu",
        webgpuSupported: true,
        webgpuDegraded: false,
        entitlementAllowed: true,
      }),
    ).toBe("local_webgpu");

    expect(
      resolveExecutionMode({
        operation: "upscale",
        preference: "local_webgpu",
        webgpuSupported: true,
        webgpuDegraded: false,
        entitlementAllowed: true,
      }),
    ).toBe("local_webgpu");

    expect(
      resolveExecutionMode({
        operation: "inpaint",
        preference: "local_webgpu",
        webgpuSupported: true,
        webgpuDegraded: false,
        entitlementAllowed: true,
      }),
    ).toBe("local_webgpu");

    expect(
      resolveExecutionMode({
        operation: "upscale",
        preference: "local_webgpu",
        webgpuSupported: true,
        webgpuDegraded: true,
        entitlementAllowed: true,
      }),
    ).toBe("server");

    expect(
      resolveExecutionMode({
        operation: "inpaint",
        preference: "local_webgpu",
        webgpuSupported: true,
        webgpuDegraded: false,
        entitlementAllowed: false,
      }),
    ).toBe("server");
  });
});

describe("Model cache and SHA-256 integrity", () => {
  it("verifies SHA-256 before writing to storage and rejects tampered payloads", async () => {
    const payload = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);
    const validHash = await computeSha256Hex(payload);
    await expect(verifyModelSha256(payload, validHash)).resolves.toBeUndefined();

    const spec: LocalModelSpec = {
      ...LOCAL_BIREFNET_LITE_MODEL,
      cacheKey: "test-model.onnx",
      url: "https://example.test/model.onnx",
      sizeBytes: payload.byteLength,
      sha256: validHash,
    };

    const storage = createMemoryStorage();
    const tampered = new Uint8Array([9, 9, 9, 9]);
    const tamperedFetch = vi.fn().mockResolvedValue(new Response(tampered, { status: 200 }));

    await expect(
      downloadAndCacheModel(spec, { storage, fetchImpl: tamperedFetch }),
    ).rejects.toBeInstanceOf(ModelIntegrityError);
    expect((await getCachedModelInfo(spec, storage)).cached).toBe(false);

    const progressEvents: number[] = [];
    const okFetch = vi.fn().mockResolvedValue(
      new Response(payload, {
        status: 200,
        headers: { "content-length": String(payload.byteLength) },
      }),
    );

    const downloaded = await downloadAndCacheModel(spec, {
      storage,
      fetchImpl: okFetch,
      onProgress: (p) => progressEvents.push(p.percent),
    });
    expect(downloaded).toEqual(payload);
    expect(progressEvents.at(-1)).toBe(100);
    expect((await getCachedModelInfo(spec, storage)).cached).toBe(true);
    expect(await readCachedModel(spec, storage)).toEqual(payload);

    await clearModelCache(spec, storage);
    expect((await getCachedModelInfo(spec, storage)).cached).toBe(false);
    expect(formatBytesMb(LOCAL_BIREFNET_LITE_MODEL.sizeBytes)).toBe("118 MB");
  });
});

describe("Local inference pure tensor math and catalog", () => {
  it("normalizes RGB pixels to NCHW float32 and converts FP16 roundtrip", () => {
    const rgba = new Uint8ClampedArray([255, 0, 128, 255]);
    const nchw = normalizeRgbToNchwFloat32(rgba, 1);
    expect(nchw.length).toBe(3);
    expect(nchw[0]).toBeCloseTo((1 - 0.485) / 0.229, 3);
    expect(nchw[1]).toBeCloseTo((0 - 0.456) / 0.224, 3);

    const bits = float32ToFloat16Bits(0.5);
    expect(float16BitsToFloat32(bits)).toBeCloseTo(0.5, 3);
    const negBits = float32ToFloat16Bits(-1.25);
    expect(float16BitsToFloat32(negBits)).toBeCloseTo(-1.25, 3);
  });

  it("maps raw logits and [0, 1] probabilities into alpha RGBA masks", () => {
    const rawLogits = [-10, 0, 10, 0];
    const fromLogits = logitsToAlphaRgba(rawLogits, 4);
    expect(fromLogits[3]).toBeLessThan(5);
    expect(fromLogits[7]).toBeGreaterThan(120);
    expect(fromLogits[7]).toBeLessThan(135);
    expect(fromLogits[11]).toBeGreaterThan(250);

    const probs = [0, 0.5, 1, 0.25];
    const fromProbs = logitsToAlphaRgba(probs, 4);
    expect(fromProbs[3]).toBe(0);
    expect(fromProbs[7]).toBe(128);
    expect(fromProbs[11]).toBe(255);
  });

  it("pins permissive MIT BiRefNet-lite WebGPU-patched catalog and i18n strings", () => {
    expect(LOCAL_BIREFNET_LITE_MODEL.license).toBe("MIT");
    expect(LOCAL_BIREFNET_LITE_MODEL.cacheKey).toContain("webgpu");
    expect(LOCAL_BIREFNET_LITE_MODEL.sha256).toBe(
      "2290313b335cfdb867eefac47b46aa2b225793fc3deb4da8dbc86e71e9cff2d7",
    );
    expect(DEFAULT_COLD_TIMEOUT_MS).toBe(120_000);
    expect(DEFAULT_INFERENCE_TIMEOUT_MS).toBe(60_000);
    expect(ptBR.webgpu.localMode.length).toBeGreaterThan(0);
    expect(ptBR.webgpu.coldStartHint.length).toBeGreaterThan(0);
    expect(ptBR.webgpu.fallbackNotice.length).toBeGreaterThan(0);
    expect(ptBR.errors["errors.webgpu.integrityMismatch"].length).toBeGreaterThan(0);

    // Catálogo completo com licenças permissivas, R2 keys distintas e SHA-256 de 64 hex chars.
    expect(getLocalModelForOperation("remove_bg")).toBe(LOCAL_BIREFNET_LITE_MODEL);
    expect(getLocalModelForOperation("upscale")).toBe(LOCAL_REALESRGAN_X4_MODEL);
    expect(getLocalModelForOperation("inpaint")).toBe(LOCAL_LAMA_INPAINT_MODEL);
    expect(LOCAL_REALESRGAN_X4_MODEL.license).toBe("BSD-3-Clause");
    expect(LOCAL_LAMA_INPAINT_MODEL.license).toBe("Apache-2.0");

    const specs = Object.values(LOCAL_MODEL_CATALOG);
    const cacheKeys = new Set(specs.map((s) => s.cacheKey));
    const r2Keys = new Set(specs.map((s) => s.r2Key));
    expect(cacheKeys.size).toBe(3);
    expect(r2Keys.size).toBe(3);
    for (const s of specs) {
      expect(s.sha256).toMatch(/^[0-9a-f]{64}$/);
      expect(s.r2Key.startsWith("models/")).toBe(true);
    }
  });

  it("exposes structured stage, name and message in DEV diagnostics", () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const err = new LocalInferenceError(
      "WEBGPU_INFERENCE_FAILED",
      "no kernel found for Sub",
      "createSession",
      "Error",
    );
    expect(err.stage).toBe("createSession");
    expect(err.causeName).toBe("Error");

    logWebGpuDevDiagnostic(err);
    expect(warnSpy).toHaveBeenCalledWith("[gdet:webgpu] fallback to Nuvem · GPU", {
      stage: "createSession",
      code: "WEBGPU_INFERENCE_FAILED",
      name: "Error",
      message: "no kernel found for Sub",
    });
    warnSpy.mockRestore();
  });

  it("resolves external ORT wasmPaths with trailing slash and safe local fallback", () => {
    expect(resolveOrtWasmPaths("")).toBeUndefined();
    expect(resolveOrtWasmPaths("   ")).toBeUndefined();
    expect(resolveOrtWasmPaths(undefined)).toBeUndefined();
    expect(resolveOrtWasmPaths("relative/path")).toBeUndefined();
    expect(resolveOrtWasmPaths("https://cdn.example.com/ort/1.31.1")).toBe(
      "https://cdn.example.com/ort/1.31.1/",
    );
    expect(resolveOrtWasmPaths("https://cdn.example.com/ort/1.31.1/")).toBe(
      "https://cdn.example.com/ort/1.31.1/",
    );
    expect(resolveOrtWasmPaths("/static/ort")).toBe("/static/ort/");
  });

  it("propagates FP16 rounding carry without collapsing near-2.0 normalized values to 1.0", () => {
    expect(float16BitsToFloat32(float32ToFloat16Bits(0))).toBe(0);
    expect(float16BitsToFloat32(float32ToFloat16Bits(-1.25))).toBeCloseTo(-1.25, 3);
    expect(float16BitsToFloat32(float32ToFloat16Bits(1.9999))).toBeCloseTo(2.0, 3);
    expect(float16BitsToFloat32(float32ToFloat16Bits(2.64))).toBeCloseTo(2.64, 2);
  });

  it("recovers low-contrast foreground pixels via hysteresis while keeping background halo-free", () => {
    const w = 16;
    const h = 16;
    const probs = new Float32Array(w * h);
    // Fundo com ruído fraco (deve zerar completamente sem halo).
    probs.fill(0.03);
    // Ruído isolado no canto do fundo (deve permanecer 0).
    probs[1 * w + 1] = 0.04;

    // Sujeito confiante (bloco central 6x6).
    for (let y = 5; y <= 10; y += 1) {
      for (let x = 5; x <= 10; x += 1) {
        probs[y * w + x] = 0.9;
      }
    }
    // Região clara/baixo contraste (ex.: camiseta branca) cercada pelo sujeito.
    probs[7 * w + 7] = 0.28;
    probs[7 * w + 8] = 0.28;

    const refined = refineAlphaProbabilities(probs, w, h);
    expect(refined[0]).toBe(0);
    expect(refined[1 * w + 1]).toBe(0);
    expect(refined[7 * w + 7]).toBeGreaterThan(0.65);
    expect(refined[5 * w + 5]).toBe(1);

    const rgba = decodeOutputToAlphaRgba(probs, w, h);
    expect(rgba[3]).toBe(0);
    expect(rgba[(7 * w + 7) * 4 + 3]).toBeGreaterThan(165);
    expect(rgba[(5 * w + 5) * 4 + 3]).toBe(255);
    expect(ptBR.errors["errors.job.cloudWorkerOffline"].length).toBeGreaterThan(0);
  });
});
