/// <reference lib="webworker" />

import { resolveOrtWasmPaths } from "./modelCatalog";

type OrtModule = typeof import("onnxruntime-web/webgpu");
type OrtSession = import("onnxruntime-web/webgpu").InferenceSession;

interface RunWorkerRequest {
  type: "run";
  requestId: number;
  modelBytes?: ArrayBuffer;
  rgbaBuffer: ArrayBuffer;
  size: number;
  mean: readonly [number, number, number];
  std: readonly [number, number, number];
}

interface ResetWorkerRequest {
  type: "reset";
}

type WorkerRequest = RunWorkerRequest | ResetWorkerRequest;

interface RunWorkerSuccess {
  ok: true;
  requestId: number;
  alphaRgbaBuffer: ArrayBuffer;
  size: number;
}

type FailureStage = "createSession" | "run" | "deviceLost";

interface RunWorkerFailure {
  ok: false;
  requestId: number;
  stage: FailureStage;
  errorCode: "WEBGPU_OOM" | "WEBGPU_DEVICE_LOST" | "WEBGPU_INFERENCE_FAILED";
  errorName: string;
  message: string;
}

interface DeviceLostWorkerNotice {
  ok: false;
  type: "deviceLost";
  stage: "deviceLost";
  errorCode: "WEBGPU_DEVICE_LOST";
  errorName: string;
  message: string;
}

let ortModule: OrtModule | null = null;
let session: OrtSession | null = null;
let cachedModelByteLength = 0;
let deviceLostHooked = false;

function logDevWorkerFailure(
  stage: FailureStage,
  errorCode: RunWorkerFailure["errorCode"],
  errorName: string,
  message: string,
): void {
  if (import.meta.env.DEV) {
    console.warn("[gdet:webgpu][worker]", { stage, code: errorCode, name: errorName, message });
  }
}

function hookWebGpuDeviceLost(ort: OrtModule): void {
  if (deviceLostHooked) return;
  deviceLostHooked = true;
  try {
    const devPromise = ort.env.webgpu?.device as
      | Promise<{ lost?: Promise<{ reason?: string; message?: string }> }>
      | undefined;
    if (!devPromise || typeof devPromise.then !== "function") return;
    void devPromise
      .then((device) => {
        if (!device?.lost || typeof device.lost.then !== "function") return;
        void device.lost.then((info) => {
          const reason = info?.reason ?? "unknown";
          const detail = info?.message ?? "";
          const message = `GPUDevice lost (${reason})${detail ? `: ${detail}` : ""}`;
          logDevWorkerFailure("deviceLost", "WEBGPU_DEVICE_LOST", "GPUDeviceLostInfo", message);
          const notice: DeviceLostWorkerNotice = {
            ok: false,
            type: "deviceLost",
            stage: "deviceLost",
            errorCode: "WEBGPU_DEVICE_LOST",
            errorName: "GPUDeviceLostInfo",
            message,
          };
          self.postMessage(notice);
        });
      })
      .catch(() => {
        // Ignora falha ao anexar observador diagnóstico de device.lost.
      });
  } catch {
    // Ignora se env.webgpu.device não estiver exposto no runtime atual.
  }
}

function float32ToFloat16Bits(val: number): number {
  const f32 = new Float32Array(1);
  const u32 = new Uint32Array(f32.buffer);
  f32[0] = val;
  const x = u32[0] ?? 0;

  const sign = (x >> 16) & 0x8000;
  let exp = ((x >> 23) & 0xff) - 127 + 15;
  let mant = x & 0x007fffff;

  if (exp <= 0) {
    if (exp < -10) return sign;
    mant = (mant | 0x00800000) >> (1 - exp);
    return sign | ((mant + 0x00001000) >> 13);
  }
  if (exp >= 31) {
    return sign | 0x7c00;
  }
  return sign | (exp << 10) | ((mant + 0x00001000) >> 13);
}

function float16BitsToFloat32(bits: number): number {
  const sign = (bits & 0x8000) !== 0 ? -1 : 1;
  const exp = (bits >> 10) & 0x1f;
  const mant = bits & 0x03ff;

  if (exp === 0) {
    return mant === 0 ? sign * 0 : sign * Math.pow(2, -14) * (mant / 1024);
  }
  if (exp === 31) {
    return mant === 0 ? sign * Infinity : Number.NaN;
  }
  return sign * Math.pow(2, exp - 15) * (1 + mant / 1024);
}

function classifyError(err: unknown): RunWorkerFailure["errorCode"] {
  const msg = err instanceof Error ? err.message.toLowerCase() : String(err).toLowerCase();
  if (msg.includes("oom") || msg.includes("out of memory") || msg.includes("allocation")) {
    return "WEBGPU_OOM";
  }
  if (msg.includes("device") && (msg.includes("lost") || msg.includes("destroyed"))) {
    return "WEBGPU_DEVICE_LOST";
  }
  return "WEBGPU_INFERENCE_FAILED";
}

async function ensureSession(modelBytes?: ArrayBuffer): Promise<{ ort: OrtModule; active: OrtSession }> {
  if (!ortModule) {
    // Import dinâmico mantém onnxruntime-web 100% fora do bundle principal (lazy chunk).
    ortModule = await import("onnxruntime-web/webgpu");
    ortModule.env.wasm.numThreads = 1;
    const externalWasmPaths = resolveOrtWasmPaths();
    if (externalWasmPaths) {
      ortModule.env.wasm.wasmPaths = externalWasmPaths;
    }
  }

  if (!session || (modelBytes && modelBytes.byteLength !== cachedModelByteLength)) {
    if (!modelBytes) {
      throw new Error("modelBytes ausente para inicialização da sessão WebGPU");
    }
    if (session) {
      await session.release();
      session = null;
    }
    // WebGPU apenas — em falha, o frontend faz fallback direto para Nuvem · GPU (sem WASM lento).
    // Grafo `wonfy/BiRefNet_lite-ONNX-webgpu` já é pré-folded (<= 7 storage buffers/shader);
    // `graphOptimizationLevel: "disabled"` evita overhead e re-folding no cold start.
    const tCreateStart = performance.now();
    session = await ortModule.InferenceSession.create(new Uint8Array(modelBytes), {
      executionProviders: [{ name: "webgpu", preferredLayout: "NCHW" }],
      graphOptimizationLevel: "disabled",
    });
    const createSessionMs = Math.round(performance.now() - tCreateStart);
    if (import.meta.env.DEV) {
      console.info("[gdet:webgpu][worker] timing", { stage: "createSession", createSessionMs });
    }
    cachedModelByteLength = modelBytes.byteLength;
    hookWebGpuDeviceLost(ortModule);
  }

  return { ort: ortModule, active: session };
}

function buildInputFloat32(
  rgba: Uint8ClampedArray,
  size: number,
  mean: readonly [number, number, number],
  std: readonly [number, number, number],
): Float32Array {
  const hw = size * size;
  const out = new Float32Array(3 * hw);
  for (let i = 0; i < hw; i += 1) {
    const base = i * 4;
    const r = (rgba[base] ?? 0) / 255;
    const g = (rgba[base + 1] ?? 0) / 255;
    const b = (rgba[base + 2] ?? 0) / 255;
    out[i] = (r - mean[0]) / std[0];
    out[hw + i] = (g - mean[1]) / std[1];
    out[2 * hw + i] = (b - mean[2]) / std[2];
  }
  return out;
}

function decodeOutputToAlphaRgba(data: Float32Array | Uint16Array, isFp16: boolean, hw: number): Uint8ClampedArray {
  const vals = new Float32Array(hw);
  let minVal = Number.POSITIVE_INFINITY;
  let maxVal = Number.NEGATIVE_INFINITY;

  for (let i = 0; i < hw; i += 1) {
    const v = isFp16 ? float16BitsToFloat32(data[i] ?? 0) : (data[i] ?? 0);
    const safe = Number.isFinite(v) ? v : 0;
    vals[i] = safe;
    if (safe < minVal) minVal = safe;
    if (safe > maxVal) maxVal = safe;
  }

  const needsSigmoid = minVal < -0.01 || maxVal > 1.01;
  const rgba = new Uint8ClampedArray(hw * 4);
  for (let i = 0; i < hw; i += 1) {
    const raw = vals[i] ?? 0;
    const prob = needsSigmoid ? 1 / (1 + Math.exp(-Math.max(-20, Math.min(20, raw)))) : raw;
    const clamped = Math.min(1, Math.max(0, prob));
    const byte = Math.round(clamped * 255);
    const off = i * 4;
    rgba[off] = 255;
    rgba[off + 1] = 255;
    rgba[off + 2] = 255;
    rgba[off + 3] = byte;
  }
  return rgba;
}

self.onmessage = async (event: MessageEvent<WorkerRequest>) => {
  const msg = event.data;
  if (msg.type === "reset") {
    if (session) {
      try {
        await session.release();
      } catch {
        // sessão já descartada
      }
      session = null;
      cachedModelByteLength = 0;
    }
    return;
  }

  let stage: FailureStage = "createSession";
  try {
    const { ort, active } = await ensureSession(msg.modelBytes);
    stage = "run";
    const inputName = active.inputNames[0];
    const outputName = active.outputNames[0];
    if (!inputName || !outputName) {
      throw new Error("assinatura de entrada/saída ONNX inválida");
    }

    const hw = msg.size * msg.size;
    const nchwF32 = buildInputFloat32(new Uint8ClampedArray(msg.rgbaBuffer), msg.size, msg.mean, msg.std);

    const inputMeta = active.inputMetadata[0];
    const inputType =
      inputMeta && "type" in inputMeta && typeof inputMeta.type === "string"
        ? inputMeta.type
        : "float32";

    const feeds: Record<string, import("onnxruntime-web/webgpu").Tensor> = {};
    if (inputType === "float16") {
      const f16 = new Uint16Array(nchwF32.length);
      for (let i = 0; i < nchwF32.length; i += 1) {
        f16[i] = float32ToFloat16Bits(nchwF32[i] ?? 0);
      }
      feeds[inputName] = new ort.Tensor("float16", f16 as unknown as Float32Array, [
        1,
        3,
        msg.size,
        msg.size,
      ]);
    } else {
      feeds[inputName] = new ort.Tensor("float32", nchwF32, [1, 3, msg.size, msg.size]);
    }

    const tRunStart = performance.now();
    const results = await active.run(feeds);
    const runMs = Math.round(performance.now() - tRunStart);
    if (import.meta.env.DEV) {
      console.info("[gdet:webgpu][worker] timing", { stage: "run", runMs });
    }
    const outputTensor = results[outputName];
    if (!outputTensor) {
      throw new Error("tensor de saída ausente");
    }

    const isFp16Out = outputTensor.type === "float16";
    const outData = outputTensor.data as Float32Array | Uint16Array;
    const alphaRgba = decodeOutputToAlphaRgba(outData, isFp16Out, hw);

    const response: RunWorkerSuccess = {
      ok: true,
      requestId: msg.requestId,
      alphaRgbaBuffer: alphaRgba.buffer as ArrayBuffer,
      size: msg.size,
    };
    self.postMessage(response, [response.alphaRgbaBuffer]);
  } catch (err) {
    const errorCode = classifyError(err);
    const effectiveStage: FailureStage =
      errorCode === "WEBGPU_DEVICE_LOST" ? "deviceLost" : stage;
    const errorName = err instanceof Error ? err.name : typeof err;
    const message = err instanceof Error ? err.message : String(err);
    logDevWorkerFailure(effectiveStage, errorCode, errorName, message);
    const failure: RunWorkerFailure = {
      ok: false,
      requestId: msg.requestId,
      stage: effectiveStage,
      errorCode,
      errorName,
      message,
    };
    self.postMessage(failure);
  }
};
