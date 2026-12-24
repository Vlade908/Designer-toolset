import type { NormalizedRoi } from "../document/types";
import { validateLocalUpscaleBounds } from "./localUpscale";
import {
  applyAlphaCurve,
  DEFAULT_MASK_REFINEMENT,
  decodeOutputToAlphaRgba,
  float16BitsToFloat32,
  float32ToFloat16Bits,
  type MaskRefinementOptions,
  refineAlphaProbabilities,
} from "./maskPostprocess";
import type { LocalModelSpec } from "./modelCatalog";
import {
  buildFeatheredMaskAlpha,
  computeInpaintRoiBox,
  computeWebGpuTileGrid,
  HannTiledAccumulator,
  makeHannFeatherWeight2d,
} from "./webgpuTiling";

export {
  applyAlphaCurve,
  DEFAULT_MASK_REFINEMENT,
  decodeOutputToAlphaRgba,
  float16BitsToFloat32,
  float32ToFloat16Bits,
  type MaskRefinementOptions,
  refineAlphaProbabilities,
};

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
  return decodeOutputToAlphaRgba(values, hw, 1, { refinement: false });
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
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = "high";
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

/**
 * Compõe um patch local de inpainting sobre a imagem fonte na resolução original.
 */
export async function composeLocalPatchPng(
  source: Blob,
  patchBlob: Blob,
  offsetX: number,
  offsetY: number,
): Promise<Blob> {
  const srcBitmap = await createImageBitmap(source);
  const patchBitmap = await createImageBitmap(patchBlob);
  try {
    const canvas = document.createElement("canvas");
    canvas.width = srcBitmap.width;
    canvas.height = srcBitmap.height;
    const ctx = canvas.getContext("2d");
    if (!ctx) {
      throw new Error("Contexto 2D indisponível para exportar PNG limpo");
    }
    ctx.drawImage(srcBitmap, 0, 0);
    ctx.drawImage(patchBitmap, offsetX, offsetY);

    const blob = await new Promise<Blob | null>((resolve) => {
      canvas.toBlob((b) => resolve(b), "image/png");
    });
    if (!blob) {
      throw new Error("Falha ao exportar PNG limpo local");
    }
    return blob;
  } finally {
    srcBitmap.close();
    patchBitmap.close();
  }
}

interface WorkerResponseRemoveBgOk {
  ok: true;
  kind: "remove_bg";
  requestId: number;
  alphaRgbaBuffer: ArrayBuffer;
  size: number;
}

interface WorkerResponseUpscaleTileOk {
  ok: true;
  kind: "upscale_tile";
  requestId: number;
  outRgbBuffer: ArrayBuffer;
  outWidth: number;
  outHeight: number;
}

interface WorkerResponseInpaintOk {
  ok: true;
  kind: "inpaint";
  requestId: number;
  rgbaBuffer: ArrayBuffer;
  size: number;
}

type WorkerResponseOk =
  | WorkerResponseRemoveBgOk
  | WorkerResponseUpscaleTileOk
  | WorkerResponseInpaintOk;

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

export interface LocalUpscaleWebGpuOutput {
  blob: Blob;
  url: string;
  proxyUrl: string;
  width: number;
  height: number;
}

export interface LocalInpaintOutput {
  patchBlob: Blob;
  patchUrl: string;
  offsetX: number;
  offsetY: number;
  width: number;
  height: number;
  originalWidth: number;
  originalHeight: number;
}

export class LocalWebGpuRunner {
  private worker: Worker | null = null;
  private loadedModelIdInWorker: string | null = null;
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
      this.loadedModelIdInWorker = null;
    }
    return this.worker;
  }

  private postWorkerRequest<T extends WorkerResponseOk>(
    modelId: string,
    modelBytes: Uint8Array,
    buildPayload: (
      requestId: number,
      modelCopyBuffer: ArrayBuffer | undefined,
    ) => { message: Record<string, unknown>; transfer: Transferable[] },
  ): Promise<T> {
    const worker = this.getWorker();
    const requestId = this.nextRequestId++;
    const isCold = this.loadedModelIdInWorker !== modelId;

    return new Promise<T>((resolve, reject) => {
      const activeTimeoutMs = isCold ? this.coldTimeoutMs : this.timeoutMs;
      const timer = window.setTimeout(() => {
        const timeoutStage: LocalInferenceStage = isCold ? "createSession" : "run";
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
          this.loadedModelIdInWorker = modelId;
          resolve(data as T);
        } else {
          reject(
            new LocalInferenceError(
              data.errorCode,
              data.message,
              data.stage ?? (isCold ? "createSession" : "run"),
              data.errorName ?? "Error",
            ),
          );
        }
      };

      const handleError = (event: ErrorEvent) => {
        const errorStage: LocalInferenceStage = isCold ? "createSession" : "run";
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

      let modelCopyBuffer: ArrayBuffer | undefined;
      if (isCold) {
        const modelCopy = new Uint8Array(modelBytes.byteLength);
        modelCopy.set(modelBytes);
        modelCopyBuffer = modelCopy.buffer;
      }

      const { message, transfer } = buildPayload(requestId, modelCopyBuffer);
      if (modelCopyBuffer) {
        transfer.push(modelCopyBuffer);
      }
      worker.postMessage(message, transfer);
    });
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
    ictx.imageSmoothingEnabled = true;
    ictx.imageSmoothingQuality = "high";
    ictx.drawImage(bitmap, 0, 0, spec.inputSize, spec.inputSize);
    bitmap.close();

    const imageData = ictx.getImageData(0, 0, spec.inputSize, spec.inputSize);
    const rgbaCopy = new Uint8ClampedArray(imageData.data);

    onStage?.("local_webgpu_inference", 55);
    const ok = await this.postWorkerRequest<WorkerResponseRemoveBgOk>(
      spec.id,
      modelBytes,
      (requestId, modelCopyBuffer) => ({
        message: {
          type: "run",
          requestId,
          modelId: spec.id,
          graphOptimizationLevel: spec.graphOptimizationLevel,
          modelBytes: modelCopyBuffer,
          rgbaBuffer: rgbaCopy.buffer,
          size: spec.inputSize,
          mean: spec.mean,
          std: spec.std,
        },
        transfer: [rgbaCopy.buffer],
      }),
    );

    onStage?.("local_postprocess", 88);
    const smallCanvas = document.createElement("canvas");
    smallCanvas.width = spec.inputSize;
    smallCanvas.height = spec.inputSize;
    const sctx = smallCanvas.getContext("2d");
    if (!sctx) {
      throw new LocalInferenceError("WEBGPU_INFERENCE_FAILED", "Falha ao criar canvas de máscara");
    }
    const alphaData = new ImageData(
      new Uint8ClampedArray(ok.alphaRgbaBuffer),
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
    octx.imageSmoothingEnabled = true;
    octx.imageSmoothingQuality = "high";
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

  public async runUpscale(
    source: Blob,
    spec: LocalModelSpec,
    modelBytes: Uint8Array,
    scaleFactor: 2 | 4,
    options?: {
      maxMegapixels?: number;
      proxyMaxEdge?: number;
      onStage?: (stage: string, percent: number) => void;
    },
  ): Promise<LocalUpscaleWebGpuOutput> {
    const onStage = options?.onStage;
    const nativeScale = spec.nativeScale ?? 4;
    const tileSize = spec.tileSize ?? 128;
    const tileOverlap = spec.tileOverlap ?? 16;
    const proxyMaxEdge = options?.proxyMaxEdge ?? 1600;

    onStage?.("local_preprocess", 10);
    const bitmap = await createImageBitmap(source);
    try {
      const bounds = validateLocalUpscaleBounds(
        bitmap.width,
        bitmap.height,
        scaleFactor,
        options?.maxMegapixels,
      );
      if (!bounds.ok) {
        throw new LocalInferenceError(
          "WEBGPU_OOM",
          "Dimensão de saída excede o limite seguro do navegador/plano",
          "createSession",
          "BoundsError",
        );
      }

      const origW = bitmap.width;
      const origH = bitmap.height;
      const outW4x = origW * nativeScale;
      const outH4x = origH * nativeScale;

      const srcCanvas = document.createElement("canvas");
      srcCanvas.width = origW;
      srcCanvas.height = origH;
      const sctx = srcCanvas.getContext("2d", { willReadFrequently: true });
      if (!sctx) {
        throw new LocalInferenceError("WEBGPU_INFERENCE_FAILED", "Contexto 2D indisponível");
      }
      sctx.drawImage(bitmap, 0, 0);

      const tiles = computeWebGpuTileGrid(origW, origH, tileSize, tileOverlap);
      const accumulator = new HannTiledAccumulator(outW4x, outH4x);

      for (let i = 0; i < tiles.length; i += 1) {
        const tile = tiles[i];
        if (!tile) continue;
        const pct = Math.min(88, 15 + Math.round(((i + 1) / tiles.length) * 73));
        onStage?.("local_webgpu_upscale", pct);

        const tileData = sctx.getImageData(tile.x0, tile.y0, tile.width, tile.height);
        const rgbaCopy = new Uint8ClampedArray(tileData.data);

        const ok = await this.postWorkerRequest<WorkerResponseUpscaleTileOk>(
          spec.id,
          modelBytes,
          (requestId, modelCopyBuffer) => ({
            message: {
              type: "run_upscale_tile",
              requestId,
              modelId: spec.id,
              graphOptimizationLevel: spec.graphOptimizationLevel,
              modelBytes: modelCopyBuffer,
              rgbaBuffer: rgbaCopy.buffer,
              width: tile.width,
              height: tile.height,
            },
            transfer: [rgbaCopy.buffer],
          }),
        );

        const weight = makeHannFeatherWeight2d(
          ok.outWidth,
          ok.outHeight,
          tileOverlap * nativeScale,
          {
            hasLeft: tile.x0 > 0,
            hasTop: tile.y0 > 0,
            hasRight: tile.x1 < origW,
            hasBottom: tile.y1 < origH,
          },
        );
        accumulator.addTileRgbFloat(
          new Float32Array(ok.outRgbBuffer),
          ok.outWidth,
          ok.outHeight,
          tile.x0 * nativeScale,
          tile.y0 * nativeScale,
          weight,
        );
      }

      onStage?.("local_postprocess", 92);
      const out4xCanvas = document.createElement("canvas");
      out4xCanvas.width = outW4x;
      out4xCanvas.height = outH4x;
      const o4ctx = out4xCanvas.getContext("2d");
      if (!o4ctx) {
        throw new LocalInferenceError("WEBGPU_INFERENCE_FAILED", "Contexto 2D indisponível");
      }
      const rgba4x = accumulator.finalizeRgba();
      const img4x = o4ctx.createImageData(outW4x, outH4x);
      img4x.data.set(rgba4x);
      o4ctx.putImageData(img4x, 0, 0);

      // Preserva alpha original se existir transparência.
      const srcImg = sctx.getImageData(0, 0, origW, origH);
      let hasTransparency = false;
      for (let i = 3; i < srcImg.data.length; i += 4) {
        if ((srcImg.data[i] ?? 255) < 255) {
          hasTransparency = true;
          break;
        }
      }
      if (hasTransparency) {
        o4ctx.globalCompositeOperation = "destination-in";
        o4ctx.imageSmoothingEnabled = true;
        o4ctx.imageSmoothingQuality = "high";
        o4ctx.drawImage(srcCanvas, 0, 0, outW4x, outH4x);
        o4ctx.globalCompositeOperation = "source-over";
      }

      const finalW = bounds.outWidth;
      const finalH = bounds.outHeight;
      let finalCanvas = out4xCanvas;
      if (finalW !== outW4x || finalH !== outH4x) {
        finalCanvas = document.createElement("canvas");
        finalCanvas.width = finalW;
        finalCanvas.height = finalH;
        const fctx = finalCanvas.getContext("2d");
        if (!fctx) {
          throw new LocalInferenceError("WEBGPU_INFERENCE_FAILED", "Contexto 2D indisponível");
        }
        fctx.imageSmoothingEnabled = true;
        fctx.imageSmoothingQuality = "high";
        fctx.drawImage(out4xCanvas, 0, 0, finalW, finalH);
      }

      const fullBlob = await new Promise<Blob | null>((resolve) => {
        finalCanvas.toBlob((b) => resolve(b), "image/png");
      });
      if (!fullBlob) {
        throw new LocalInferenceError("WEBGPU_INFERENCE_FAILED", "Falha ao codificar upscale PNG");
      }

      let proxyBlob = fullBlob;
      const longest = Math.max(finalW, finalH);
      if (longest > proxyMaxEdge) {
        const scale = proxyMaxEdge / longest;
        const pw = Math.max(1, Math.round(finalW * scale));
        const ph = Math.max(1, Math.round(finalH * scale));
        const pCanvas = document.createElement("canvas");
        pCanvas.width = pw;
        pCanvas.height = ph;
        const pctx = pCanvas.getContext("2d");
        if (pctx) {
          pctx.imageSmoothingEnabled = true;
          pctx.imageSmoothingQuality = "high";
          pctx.drawImage(finalCanvas, 0, 0, pw, ph);
          const encoded = await new Promise<Blob | null>((resolve) => {
            pCanvas.toBlob((b) => resolve(b), "image/png");
          });
          if (encoded) proxyBlob = encoded;
        }
      }

      const url = URL.createObjectURL(fullBlob);
      const proxyUrl = proxyBlob === fullBlob ? url : URL.createObjectURL(proxyBlob);
      return {
        blob: fullBlob,
        url,
        proxyUrl,
        width: finalW,
        height: finalH,
      };
    } finally {
      bitmap.close();
    }
  }

  public async runInpaint(
    source: Blob,
    maskBlob: Blob,
    normalizedRoi: NormalizedRoi,
    spec: LocalModelSpec,
    modelBytes: Uint8Array,
    onStage?: (stage: string, percent: number) => void,
  ): Promise<LocalInpaintOutput> {
    const modelSize = spec.inputSize || 512;
    onStage?.("local_preprocess", 20);

    const srcBitmap = await createImageBitmap(source);
    const maskBitmap = await createImageBitmap(maskBlob);
    try {
      const origW = srcBitmap.width;
      const origH = srcBitmap.height;
      const roi = computeInpaintRoiBox(origW, origH, normalizedRoi, spec.paddingPx ?? 128);

      const roiImgCanvas = document.createElement("canvas");
      roiImgCanvas.width = modelSize;
      roiImgCanvas.height = modelSize;
      const rictx = roiImgCanvas.getContext("2d", { willReadFrequently: true });
      if (!rictx) {
        throw new LocalInferenceError("WEBGPU_INFERENCE_FAILED", "Contexto 2D indisponível");
      }
      rictx.imageSmoothingEnabled = true;
      rictx.imageSmoothingQuality = "high";
      rictx.drawImage(srcBitmap, roi.left, roi.top, roi.width, roi.height, 0, 0, modelSize, modelSize);
      const roiRgbaCopy = new Uint8ClampedArray(
        rictx.getImageData(0, 0, modelSize, modelSize).data,
      );

      const roiMaskCanvas = document.createElement("canvas");
      roiMaskCanvas.width = modelSize;
      roiMaskCanvas.height = modelSize;
      const rmctx = roiMaskCanvas.getContext("2d", { willReadFrequently: true });
      if (!rmctx) {
        throw new LocalInferenceError("WEBGPU_INFERENCE_FAILED", "Contexto 2D indisponível");
      }
      rmctx.imageSmoothingEnabled = false;
      const maskScaleX = maskBitmap.width / origW;
      const maskScaleY = maskBitmap.height / origH;
      rmctx.drawImage(
        maskBitmap,
        roi.left * maskScaleX,
        roi.top * maskScaleY,
        roi.width * maskScaleX,
        roi.height * maskScaleY,
        0,
        0,
        modelSize,
        modelSize,
      );
      const maskRgba = rmctx.getImageData(0, 0, modelSize, modelSize).data;
      const maskBinary = new Uint8Array(modelSize * modelSize);
      for (let i = 0; i < maskBinary.length; i += 1) {
        const off = i * 4;
        const a = maskRgba[off + 3] ?? 0;
        const gray =
          ((maskRgba[off] ?? 0) + (maskRgba[off + 1] ?? 0) + (maskRgba[off + 2] ?? 0)) / 3;
        maskBinary[i] = a >= 128 && gray >= 32 ? 255 : 0;
      }

      onStage?.("local_webgpu_inpaint", 55);
      const ok = await this.postWorkerRequest<WorkerResponseInpaintOk>(
        spec.id,
        modelBytes,
        (requestId, modelCopyBuffer) => ({
          message: {
            type: "run_inpaint",
            requestId,
            modelId: spec.id,
            graphOptimizationLevel: spec.graphOptimizationLevel,
            modelBytes: modelCopyBuffer,
            rgbaBuffer: roiRgbaCopy.buffer,
            maskBinaryBuffer: maskBinary.buffer,
            size: modelSize,
          },
          transfer: [roiRgbaCopy.buffer, maskBinary.buffer],
        }),
      );

      onStage?.("local_postprocess", 88);
      const modelOutCanvas = document.createElement("canvas");
      modelOutCanvas.width = modelSize;
      modelOutCanvas.height = modelSize;
      const moctx = modelOutCanvas.getContext("2d");
      if (!moctx) {
        throw new LocalInferenceError("WEBGPU_INFERENCE_FAILED", "Contexto 2D indisponível");
      }
      moctx.putImageData(
        new ImageData(new Uint8ClampedArray(ok.rgbaBuffer), modelSize, modelSize),
        0,
        0,
      );

      const patchCanvas = document.createElement("canvas");
      patchCanvas.width = roi.width;
      patchCanvas.height = roi.height;
      const pctx = patchCanvas.getContext("2d", { willReadFrequently: true });
      if (!pctx) {
        throw new LocalInferenceError("WEBGPU_INFERENCE_FAILED", "Contexto 2D indisponível");
      }
      pctx.imageSmoothingEnabled = true;
      pctx.imageSmoothingQuality = "high";
      pctx.drawImage(modelOutCanvas, 0, 0, roi.width, roi.height);

      // Aplica máscara ROI featherizada no canal alpha do patch para recomposição sem emendas.
      const nativeMaskCanvas = document.createElement("canvas");
      nativeMaskCanvas.width = roi.width;
      nativeMaskCanvas.height = roi.height;
      const nmctx = nativeMaskCanvas.getContext("2d", { willReadFrequently: true });
      if (!nmctx) {
        throw new LocalInferenceError("WEBGPU_INFERENCE_FAILED", "Contexto 2D indisponível");
      }
      nmctx.imageSmoothingEnabled = false;
      nmctx.drawImage(
        maskBitmap,
        roi.left * maskScaleX,
        roi.top * maskScaleY,
        roi.width * maskScaleX,
        roi.height * maskScaleY,
        0,
        0,
        roi.width,
        roi.height,
      );
      const nmData = nmctx.getImageData(0, 0, roi.width, roi.height).data;
      const roiMaskU8 = new Uint8Array(roi.width * roi.height);
      for (let i = 0; i < roiMaskU8.length; i += 1) {
        const off = i * 4;
        const a = nmData[off + 3] ?? 0;
        const gray = ((nmData[off] ?? 0) + (nmData[off + 1] ?? 0) + (nmData[off + 2] ?? 0)) / 3;
        roiMaskU8[i] = a >= 128 && gray >= 32 ? 255 : 0;
      }
      const feathered = buildFeatheredMaskAlpha(
        roiMaskU8,
        roi.width,
        roi.height,
        spec.featherPx ?? 8,
      );

      const patchImg = pctx.getImageData(0, 0, roi.width, roi.height);
      for (let i = 0; i < feathered.length; i += 1) {
        patchImg.data[i * 4 + 3] = feathered[i] ?? 0;
      }
      pctx.putImageData(patchImg, 0, 0);

      const patchBlob = await new Promise<Blob | null>((resolve) => {
        patchCanvas.toBlob((b) => resolve(b), "image/png");
      });
      if (!patchBlob) {
        throw new LocalInferenceError("WEBGPU_INFERENCE_FAILED", "Falha ao codificar patch PNG");
      }

      return {
        patchBlob,
        patchUrl: URL.createObjectURL(patchBlob),
        offsetX: roi.left,
        offsetY: roi.top,
        width: roi.width,
        height: roi.height,
        originalWidth: origW,
        originalHeight: origH,
      };
    } finally {
      srcBitmap.close();
      maskBitmap.close();
    }
  }

  public dispose(): void {
    if (this.worker) {
      this.worker.terminate();
      this.worker = null;
      this.loadedModelIdInWorker = null;
    }
  }
}
