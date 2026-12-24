import type { LocalModelSpec } from "./modelCatalog";

export const DEFAULT_COLD_TIMEOUT_MS = 120_000;
export const DEFAULT_INFERENCE_TIMEOUT_MS = 60_000;

export type LocalInferenceErrorCode =
  | "WEBGPU_OOM"
  | "WEBGPU_DEVICE_LOST"
  | "WEBGPU_TIMEOUT"
  | "WEBGPU_INFERENCE_FAILED";

export type LocalInferenceStage = "createSession" | "run" | "deviceLost";

export class LocalInferenceError extends Error {
  public readonly code: LocalInferenceErrorCode;
  public readonly stage: LocalInferenceStage;
  public readonly causeName: string;

  constructor(
    code: LocalInferenceErrorCode,
    message: string,
    stage: LocalInferenceStage = "run",
    causeName = "Error",
  ) {
    super(message);
    this.name = "LocalInferenceError";
    this.code = code;
    this.stage = stage;
    this.causeName = causeName;
  }
}

export function logWebGpuDevDiagnostic(
  err: unknown,
  fallbackStage: LocalInferenceStage = "run",
): void {
  if (!import.meta.env.DEV) return;
  if (err instanceof LocalInferenceError) {
    console.warn("[gdet:webgpu] fallback to Nuvem · GPU", {
      stage: err.stage,
      code: err.code,
      name: err.causeName,
      message: err.message,
    });
    return;
  }
  console.warn("[gdet:webgpu] fallback to Nuvem · GPU", {
    stage: fallbackStage,
    code: "WEBGPU_INFERENCE_FAILED",
    name: err instanceof Error ? err.name : typeof err,
    message: err instanceof Error ? err.message : String(err),
  });
}

export function float32ToFloat16Bits(val: number): number {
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

export function float16BitsToFloat32(bits: number): number {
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

export function normalizeRgbToNchwFloat32(
  rgba: Uint8ClampedArray,
  size: number,
  mean: readonly [number, number, number] = [0.485, 0.456, 0.406],
  std: readonly [number, number, number] = [0.229, 0.224, 0.225],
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

export function logitsToAlphaRgba(values: ArrayLike<number>, hw: number): Uint8ClampedArray {
  let minVal = Number.POSITIVE_INFINITY;
  let maxVal = Number.NEGATIVE_INFINITY;
  for (let i = 0; i < hw; i += 1) {
    const v = values[i] ?? 0;
    if (Number.isFinite(v)) {
      if (v < minVal) minVal = v;
      if (v > maxVal) maxVal = v;
    }
  }
  const needsSigmoid = minVal < -0.01 || maxVal > 1.01;
  const rgba = new Uint8ClampedArray(hw * 4);
  for (let i = 0; i < hw; i += 1) {
    const v = values[i] ?? 0;
    const safe = Number.isFinite(v) ? v : 0;
    const prob = needsSigmoid ? 1 / (1 + Math.exp(-Math.max(-20, Math.min(20, safe)))) : safe;
    const clamped = Math.min(1, Math.max(0, prob));
    const off = i * 4;
    rgba[off] = 255;
    rgba[off + 1] = 255;
    rgba[off + 2] = 255;
    rgba[off + 3] = Math.round(clamped * 255);
  }
  return rgba;
}

export interface LocalProxyPreview {
  proxyUrl: string;
  width: number;
  height: number;
  proxyWidth: number;
  proxyHeight: number;
}

/**
 * Gera preview proxy local (`<= maxEdge`) sem enviar o arquivo ao servidor.
 */
export async function createLocalProxyPreview(
  file: File,
  maxEdge = 2048,
): Promise<LocalProxyPreview> {
  const bitmap = await createImageBitmap(file);
  try {
    const width = bitmap.width;
    const height = bitmap.height;
    const longest = Math.max(width, height);
    const scale = longest > maxEdge ? maxEdge / longest : 1;
    const proxyWidth = Math.max(1, Math.round(width * scale));
    const proxyHeight = Math.max(1, Math.round(height * scale));

    const canvas = document.createElement("canvas");
    canvas.width = proxyWidth;
    canvas.height = proxyHeight;
    const ctx = canvas.getContext("2d");
    if (!ctx) {
      throw new Error("Contexto 2D indisponível para gerar proxy local");
    }
    ctx.drawImage(bitmap, 0, 0, proxyWidth, proxyHeight);

    const blob = await new Promise<Blob | null>((resolve) => {
      canvas.toBlob((b) => resolve(b), "image/png");
    });
    if (!blob) {
      throw new Error("Falha ao serializar proxy local");
    }
    return {
      proxyUrl: URL.createObjectURL(blob),
      width,
      height,
      proxyWidth,
      proxyHeight,
    };
  } finally {
    bitmap.close();
  }
}

/**
 * Compõe a imagem original local com a máscara alpha gerada pelo WebGPU
 * e libera os ImageBitmaps imediatamente após gerar o PNG transparente.
 */
export async function composeLocalTransparentPng(file: File, maskBlob: Blob): Promise<Blob> {
  const srcBitmap = await createImageBitmap(file);
  const maskBitmap = await createImageBitmap(maskBlob);
  try {
    const canvas = document.createElement("canvas");
    canvas.width = srcBitmap.width;
    canvas.height = srcBitmap.height;
    const ctx = canvas.getContext("2d");
    if (!ctx) {
      throw new Error("Contexto 2D indisponível para exportar PNG transparente");
    }
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(srcBitmap, 0, 0);
    ctx.globalCompositeOperation = "destination-in";
    ctx.drawImage(maskBitmap, 0, 0, canvas.width, canvas.height);
    ctx.globalCompositeOperation = "source-over";

    const blob = await new Promise<Blob | null>((resolve) => {
      canvas.toBlob((b) => resolve(b), "image/png");
    });
    if (!blob) {
      throw new Error("Falha ao exportar PNG transparente local");
    }
    return blob;
  } finally {
    srcBitmap.close();
    maskBitmap.close();
  }
}

interface WorkerResponseOk {
  ok: true;
  requestId: number;
  alphaRgbaBuffer: ArrayBuffer;
  size: number;
}

interface WorkerResponseErr {
  ok: false;
  requestId: number;
  stage?: LocalInferenceStage;
  errorCode: LocalInferenceErrorCode;
  errorName?: string;
  message: string;
}

interface WorkerDeviceLostNotice {
  ok: false;
  type: "deviceLost";
  stage: "deviceLost";
  errorCode: "WEBGPU_DEVICE_LOST";
  errorName: string;
  message: string;
}

type WorkerResponse = WorkerResponseOk | WorkerResponseErr | WorkerDeviceLostNotice;

export interface LocalRemoveBgOutput {
  maskBlob: Blob;
  maskUrl: string;
  width: number;
  height: number;
}

export class LocalWebGpuRunner {
  private worker: Worker | null = null;
  private modelLoadedInWorker = false;
  private nextRequestId = 1;
  private readonly timeoutMs: number;
  private readonly coldTimeoutMs: number;

  constructor(
    timeoutMs = DEFAULT_INFERENCE_TIMEOUT_MS,
    coldTimeoutMs = DEFAULT_COLD_TIMEOUT_MS,
  ) {
    this.timeoutMs = timeoutMs;
    this.coldTimeoutMs = Math.max(timeoutMs, coldTimeoutMs);
  }

  private getWorker(): Worker {
    if (!this.worker) {
      this.worker = new Worker(new URL("./inference.worker.ts", import.meta.url), {
        type: "module",
      });
      this.modelLoadedInWorker = false;
    }
    return this.worker;
  }

  public async runRemoveBg(
    file: File,
    spec: LocalModelSpec,
    modelBytes: Uint8Array,
    onStage?: (stage: string, percent: number) => void,
  ): Promise<LocalRemoveBgOutput> {
    onStage?.("local_preprocess", 25);
    const bitmap = await createImageBitmap(file);
    const origW = bitmap.width;
    const origH = bitmap.height;

    const inputCanvas = document.createElement("canvas");
    inputCanvas.width = spec.inputSize;
    inputCanvas.height = spec.inputSize;
    const ictx = inputCanvas.getContext("2d", { willReadFrequently: true });
    if (!ictx) {
      bitmap.close();
      throw new LocalInferenceError("WEBGPU_INFERENCE_FAILED", "Contexto 2D indisponível");
    }
    ictx.drawImage(bitmap, 0, 0, spec.inputSize, spec.inputSize);
    bitmap.close();

    const imageData = ictx.getImageData(0, 0, spec.inputSize, spec.inputSize);
    const rgbaCopy = new Uint8ClampedArray(imageData.data);

    onStage?.("local_webgpu_inference", 55);
    const worker = this.getWorker();
    const requestId = this.nextRequestId++;

    const alphaBuffer = await new Promise<ArrayBuffer>((resolve, reject) => {
      const activeTimeoutMs = this.modelLoadedInWorker
        ? this.timeoutMs
        : this.coldTimeoutMs;
      const timer = window.setTimeout(() => {
        const timeoutStage: LocalInferenceStage = this.modelLoadedInWorker
          ? "run"
          : "createSession";
        cleanup();
        this.dispose();
        reject(
          new LocalInferenceError(
            "WEBGPU_TIMEOUT",
            `Inferência WebGPU excedeu o tempo limite (${activeTimeoutMs}ms)`,
            timeoutStage,
            "TimeoutError",
          ),
        );
      }, activeTimeoutMs);

      const handleMessage = (event: MessageEvent<WorkerResponse>) => {
        const data = event.data;
        if (!data) return;
        if ("type" in data) {
          cleanup();
          this.dispose();
          reject(
            new LocalInferenceError(
              data.errorCode,
              data.message,
              "deviceLost",
              data.errorName || "GPUDeviceLostInfo",
            ),
          );
          return;
        }
        if (data.requestId !== requestId) return;
        cleanup();
        if (data.ok) {
          this.modelLoadedInWorker = true;
          resolve(data.alphaRgbaBuffer);
        } else {
          reject(
            new LocalInferenceError(
              data.errorCode,
              data.message,
              data.stage ?? (this.modelLoadedInWorker ? "run" : "createSession"),
              data.errorName ?? "Error",
            ),
          );
        }
      };

      const handleError = (event: ErrorEvent) => {
        const errorStage: LocalInferenceStage = this.modelLoadedInWorker
          ? "run"
          : "createSession";
        cleanup();
        this.dispose();
        reject(
          new LocalInferenceError(
            "WEBGPU_INFERENCE_FAILED",
            event.message || "Erro inesperado no worker WebGPU",
            errorStage,
            "WorkerErrorEvent",
          ),
        );
      };

      const cleanup = () => {
        window.clearTimeout(timer);
        worker.removeEventListener("message", handleMessage);
        worker.removeEventListener("error", handleError);
      };

      worker.addEventListener("message", handleMessage);
      worker.addEventListener("error", handleError);

      const transfer: Transferable[] = [rgbaCopy.buffer];
      let modelCopyBuffer: ArrayBuffer | undefined;
      if (!this.modelLoadedInWorker) {
        const modelCopy = new Uint8Array(modelBytes.byteLength);
        modelCopy.set(modelBytes);
        modelCopyBuffer = modelCopy.buffer;
        transfer.push(modelCopyBuffer);
      }

      worker.postMessage(
        {
          type: "run",
          requestId,
          modelBytes: modelCopyBuffer,
          rgbaBuffer: rgbaCopy.buffer,
          size: spec.inputSize,
          mean: spec.mean,
          std: spec.std,
        },
        transfer,
      );
    });

    onStage?.("local_postprocess", 88);
    const smallCanvas = document.createElement("canvas");
    smallCanvas.width = spec.inputSize;
    smallCanvas.height = spec.inputSize;
    const sctx = smallCanvas.getContext("2d");
    if (!sctx) {
      throw new LocalInferenceError("WEBGPU_INFERENCE_FAILED", "Falha ao criar canvas de máscara");
    }
    const alphaData = new ImageData(
      new Uint8ClampedArray(alphaBuffer),
      spec.inputSize,
      spec.inputSize,
    );
    sctx.putImageData(alphaData, 0, 0);

    const outCanvas = document.createElement("canvas");
    outCanvas.width = origW;
    outCanvas.height = origH;
    const octx = outCanvas.getContext("2d");
    if (!octx) {
      throw new LocalInferenceError("WEBGPU_INFERENCE_FAILED", "Falha ao redimensionar máscara");
    }
    octx.drawImage(smallCanvas, 0, 0, origW, origH);

    const maskBlob = await new Promise<Blob | null>((resolve) => {
      outCanvas.toBlob((b) => resolve(b), "image/png");
    });
    if (!maskBlob) {
      throw new LocalInferenceError("WEBGPU_INFERENCE_FAILED", "Falha ao codificar máscara PNG");
    }

    return {
      maskBlob,
      maskUrl: URL.createObjectURL(maskBlob),
      width: origW,
      height: origH,
    };
  }

  public dispose(): void {
    if (this.worker) {
      this.worker.terminate();
      this.worker = null;
      this.modelLoadedInWorker = false;
    }
  }
}
