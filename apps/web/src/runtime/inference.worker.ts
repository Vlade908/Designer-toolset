/// <reference lib="webworker" />

import { decodeOutputToAlphaRgba, float32ToFloat16Bits } from "./maskPostprocess";
import { resolveOrtWasmPaths } from "./modelCatalog";
import { decodeNchwRgbFloat, normalizeRgb01ToNchwFloat32 } from "./webgpuTiling";

type OrtModule = typeof import("onnxruntime-web/webgpu");
type OrtSession = import("onnxruntime-web/webgpu").InferenceSession;
type GraphOptLevel = "disabled" | "basic";

interface RunRemoveBgWorkerRequest {
  type: "run";
  requestId: number;
  modelId: string;
  graphOptimizationLevel?: GraphOptLevel;
  modelBytes?: ArrayBuffer;
  rgbaBuffer: ArrayBuffer;
  size: number;
  mean: readonly [number, number, number];
  std: readonly [number, number, number];
}

interface RunUpscaleTileWorkerRequest {
  type: "run_upscale_tile";
  requestId: number;
  modelId: string;
  graphOptimizationLevel?: GraphOptLevel;
  modelBytes?: ArrayBuffer;
  rgbaBuffer: ArrayBuffer;
  width: number;
  height: number;
}

interface RunInpaintWorkerRequest {
  type: "run_inpaint";
  requestId: number;
  modelId: string;
  graphOptimizationLevel?: GraphOptLevel;
  modelBytes?: ArrayBuffer;
  rgbaBuffer: ArrayBuffer;
  maskBinaryBuffer: ArrayBuffer;
  size: number;
}

interface ResetWorkerRequest {
  type: "reset";
}

type WorkerRequest =
  | RunRemoveBgWorkerRequest
  | RunUpscaleTileWorkerRequest
  | RunInpaintWorkerRequest
  | ResetWorkerRequest;

interface RunRemoveBgSuccess {
  ok: true;
  kind: "remove_bg";
  requestId: number;
  alphaRgbaBuffer: ArrayBuffer;
  size: number;
}

interface RunUpscaleTileSuccess {
  ok: true;
  kind: "upscale_tile";
  requestId: number;
  outRgbBuffer: ArrayBuffer;
  outWidth: number;
  outHeight: number;
}

interface RunInpaintSuccess {
  ok: true;
  kind: "inpaint";
  requestId: number;
  rgbaBuffer: ArrayBuffer;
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
let activeModelId: string | null = null;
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

function createTensorFromFloat32(
  ort: OrtModule,
  data: Float32Array,
  dims: number[],
  inputType: string,
): import("onnxruntime-web/webgpu").Tensor {
  if (inputType === "float16") {
    const f16 = new Uint16Array(data.length);
    for (let i = 0; i < data.length; i += 1) {
      f16[i] = float32ToFloat16Bits(data[i] ?? 0);
    }
    return new ort.Tensor("float16", f16 as unknown as Float32Array, dims);
  }
  return new ort.Tensor("float32", data, dims);
}

/**
 * Gerenciamento estrito LRU-1 de sessões WebGPU:
 * ao trocar de modelo/operação, libera explicitamente a sessão anterior antes de criar a nova.
 */
async function ensureSession(
  modelId: string,
  modelBytes?: ArrayBuffer,
  graphOptimizationLevel: GraphOptLevel = "disabled",
): Promise<{ ort: OrtModule; active: OrtSession }> {
  if (!ortModule) {
    // Import dinâmico mantém onnxruntime-web 100% fora do bundle principal (lazy chunk).
    ortModule = await import("onnxruntime-web/webgpu");
    ortModule.env.wasm.numThreads = 1;
    const externalWasmPaths = resolveOrtWasmPaths();
    if (externalWasmPaths) {
      ortModule.env.wasm.wasmPaths = externalWasmPaths;
    }
  }

  const needsReload =
    !session ||
    activeModelId !== modelId ||
    (modelBytes && modelBytes.byteLength !== cachedModelByteLength);

  if (needsReload) {
    if (!modelBytes) {
      throw new Error(`modelBytes ausente para inicialização da sessão WebGPU (${modelId})`);
    }
    if (session) {
      try {
        await session.release();
      } catch {
        // sessão já descartada
      }
      session = null;
      activeModelId = null;
      cachedModelByteLength = 0;
    }
    const tCreateStart = performance.now();
    session = await ortModule.InferenceSession.create(new Uint8Array(modelBytes), {
      executionProviders: [{ name: "webgpu", preferredLayout: "NCHW" }],
      graphOptimizationLevel,
    });
    const createSessionMs = Math.round(performance.now() - tCreateStart);
    if (import.meta.env.DEV) {
      console.info("[gdet:webgpu][worker] timing", {
        stage: "createSession",
        modelId,
        createSessionMs,
      });
    }
    activeModelId = modelId;
    cachedModelByteLength = modelBytes.byteLength;
    hookWebGpuDeviceLost(ortModule);
  }

  return { ort: ortModule, active: session! };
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

function inputTypeAt(active: OrtSession, index: number): string {
  const meta = active.inputMetadata[index];
  return meta && "type" in meta && typeof meta.type === "string" ? meta.type : "float32";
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
      activeModelId = null;
      cachedModelByteLength = 0;
    }
    return;
  }

  let stage: FailureStage = "createSession";
  try {
    const { ort, active } = await ensureSession(
      msg.modelId,
      msg.modelBytes,
      msg.graphOptimizationLevel ?? "disabled",
    );
    stage = "run";

    if (msg.type === "run") {
      const inputName = active.inputNames[0];
      const outputName = active.outputNames[0];
      if (!inputName || !outputName) {
        throw new Error("assinatura de entrada/saída ONNX inválida");
      }

      const nchwF32 = buildInputFloat32(
        new Uint8ClampedArray(msg.rgbaBuffer),
        msg.size,
        msg.mean,
        msg.std,
      );
      const feeds: Record<string, import("onnxruntime-web/webgpu").Tensor> = {
        [inputName]: createTensorFromFloat32(
          ort,
          nchwF32,
          [1, 3, msg.size, msg.size],
          inputTypeAt(active, 0),
        ),
      };

      const tRunStart = performance.now();
      const results = await active.run(feeds);
      const runMs = Math.round(performance.now() - tRunStart);
      if (import.meta.env.DEV) {
        console.info("[gdet:webgpu][worker] timing", { stage: "run", modelId: msg.modelId, runMs });
      }
      const outputTensor = results[outputName];
      if (!outputTensor) {
        throw new Error("tensor de saída ausente");
      }

      const isFp16Out = outputTensor.type === "float16";
      const outData = outputTensor.data as Float32Array | Uint16Array;
      const alphaRgba = decodeOutputToAlphaRgba(outData, msg.size, msg.size, {
        isFp16: isFp16Out,
      });

      const response: RunRemoveBgSuccess = {
        ok: true,
        kind: "remove_bg",
        requestId: msg.requestId,
        alphaRgbaBuffer: alphaRgba.buffer as ArrayBuffer,
        size: msg.size,
      };
      self.postMessage(response, [response.alphaRgbaBuffer]);
      return;
    }

    if (msg.type === "run_upscale_tile") {
      const inputName = active.inputNames[0];
      const outputName = active.outputNames[0];
      if (!inputName || !outputName) {
        throw new Error("assinatura de entrada/saída ONNX inválida (upscale)");
      }

      const nchwF32 = normalizeRgb01ToNchwFloat32(
        new Uint8ClampedArray(msg.rgbaBuffer),
        msg.width,
        msg.height,
      );
      const feeds: Record<string, import("onnxruntime-web/webgpu").Tensor> = {
        [inputName]: createTensorFromFloat32(
          ort,
          nchwF32,
          [1, 3, msg.height, msg.width],
          inputTypeAt(active, 0),
        ),
      };

      const tRunStart = performance.now();
      const results = await active.run(feeds);
      const runMs = Math.round(performance.now() - tRunStart);
      if (import.meta.env.DEV) {
        console.info("[gdet:webgpu][worker] timing", {
          stage: "run_upscale_tile",
          modelId: msg.modelId,
          runMs,
        });
      }
      const outputTensor = results[outputName];
      if (!outputTensor) {
        throw new Error("tensor de saída ausente (upscale)");
      }

      const dims = outputTensor.dims;
      const outHeight = Number(dims[dims.length - 2] ?? msg.height * 4);
      const outWidth = Number(dims[dims.length - 1] ?? msg.width * 4);
      const isFp16Out = outputTensor.type === "float16";
      const hwc = decodeNchwRgbFloat(
        outputTensor.data as Float32Array | Uint16Array,
        outWidth,
        outHeight,
        isFp16Out,
      );

      const response: RunUpscaleTileSuccess = {
        ok: true,
        kind: "upscale_tile",
        requestId: msg.requestId,
        outRgbBuffer: hwc.buffer as ArrayBuffer,
        outWidth,
        outHeight,
      };
      self.postMessage(response, [response.outRgbBuffer]);
      return;
    }

    // run_inpaint (LaMa: inputs `image` [1,3,512,512] e `mask` [1,1,512,512])
    const imageIdx = active.inputNames.findIndex((n) => n.toLowerCase().includes("image"));
    const maskIdx = active.inputNames.findIndex((n) => n.toLowerCase().includes("mask"));
    const safeImageIdx = imageIdx >= 0 ? imageIdx : 0;
    const safeMaskIdx = maskIdx >= 0 ? maskIdx : 1;
    const imageName = active.inputNames[safeImageIdx];
    const maskName = active.inputNames[safeMaskIdx];
    const outputName = active.outputNames[0];
    if (!imageName || !maskName || !outputName) {
      throw new Error("assinatura de entrada/saída ONNX inválida (inpaint)");
    }

    const imgNchw = normalizeRgb01ToNchwFloat32(
      new Uint8ClampedArray(msg.rgbaBuffer),
      msg.size,
      msg.size,
    );
    const maskBytes = new Uint8Array(msg.maskBinaryBuffer);
    const maskNchw = new Float32Array(msg.size * msg.size);
    for (let i = 0; i < maskNchw.length; i += 1) {
      maskNchw[i] = (maskBytes[i] ?? 0) >= 128 ? 1 : 0;
    }

    const feeds: Record<string, import("onnxruntime-web/webgpu").Tensor> = {
      [imageName]: createTensorFromFloat32(
        ort,
        imgNchw,
        [1, 3, msg.size, msg.size],
        inputTypeAt(active, safeImageIdx),
      ),
      [maskName]: createTensorFromFloat32(
        ort,
        maskNchw,
        [1, 1, msg.size, msg.size],
        inputTypeAt(active, safeMaskIdx),
      ),
    };

    const tRunStart = performance.now();
    const results = await active.run(feeds);
    const runMs = Math.round(performance.now() - tRunStart);
    if (import.meta.env.DEV) {
      console.info("[gdet:webgpu][worker] timing", {
        stage: "run_inpaint",
        modelId: msg.modelId,
        runMs,
      });
    }
    const outputTensor = results[outputName];
    if (!outputTensor) {
      throw new Error("tensor de saída ausente (inpaint)");
    }

    const isFp16Out = outputTensor.type === "float16";
    const hwc = decodeNchwRgbFloat(
      outputTensor.data as Float32Array | Uint16Array,
      msg.size,
      msg.size,
      isFp16Out,
    );
    const outRgba = new Uint8ClampedArray(msg.size * msg.size * 4);
    for (let i = 0; i < msg.size * msg.size; i += 1) {
      const sOff = i * 3;
      const dOff = i * 4;
      outRgba[dOff] = Math.round((hwc[sOff] ?? 0) * 255);
      outRgba[dOff + 1] = Math.round((hwc[sOff + 1] ?? 0) * 255);
      outRgba[dOff + 2] = Math.round((hwc[sOff + 2] ?? 0) * 255);
      outRgba[dOff + 3] = 255;
    }

    const response: RunInpaintSuccess = {
      ok: true,
      kind: "inpaint",
      requestId: msg.requestId,
      rgbaBuffer: outRgba.buffer as ArrayBuffer,
      size: msg.size,
    };
    self.postMessage(response, [response.rgbaBuffer]);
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
