import type { Operation } from "../api/client";

export interface LocalModelSpec {
  id: string;
  cacheKey: string;
  r2Key: string;
  operation: Operation;
  displayName: string;
  license: "MIT" | "BSD-3-Clause" | "Apache-2.0";
  version: string;
  url: string;
  sizeBytes: number;
  sha256: string;
  inputSize: number;
  graphOptimizationLevel: "disabled" | "basic";
  mean: readonly [number, number, number];
  std: readonly [number, number, number];
  nativeScale?: number;
  tileSize?: number;
  tileOverlap?: number;
  paddingPx?: number;
  featherPx?: number;
}

const DEFAULT_BIREFNET_LITE_URL =
  "https://huggingface.co/wonfy/BiRefNet_lite-ONNX-webgpu/resolve/main/onnx/model_fp16.onnx";
const DEFAULT_BIREFNET_LITE_SHA256 =
  "2290313b335cfdb867eefac47b46aa2b225793fc3deb4da8dbc86e71e9cff2d7";
const DEFAULT_BIREFNET_LITE_SIZE_BYTES = 123_210_389;

const DEFAULT_REALESRGAN_X4_URL =
  "https://huggingface.co/othytenk/realesrgan-x4plus/resolve/main/realesrgan_x4plus_fp16.onnx";
const DEFAULT_REALESRGAN_X4_SHA256 =
  "9c2b0750c659982c3f98ee32900def52556f945b15dd1f3b81f26baf7390e94f";
const DEFAULT_REALESRGAN_X4_SIZE_BYTES = 33_754_434;

const DEFAULT_LAMA_INPAINT_URL =
  "https://huggingface.co/Carve/LaMa-ONNX/resolve/main/lama_fp32.onnx";
const DEFAULT_LAMA_INPAINT_SHA256 =
  "1faef5301d78db7dda502fe59966957ec4b79dd64e16f03ed96913c7a4eb68d6";
const DEFAULT_LAMA_INPAINT_SIZE_BYTES = 208_044_816;

function readEnv(key: string): string | undefined {
  const env = import.meta.env as Record<string, string | undefined>;
  const raw = env[key]?.trim();
  return raw ? raw : undefined;
}

/**
 * Catálogo oficial de modelos locais permitidos no navegador (ADR-0002 / ADR-0004).
 * Apenas licenças permissivas (MIT / BSD-3-Clause / Apache-2.0). BRIA RMBG é estritamente proibido.
 */
export const LOCAL_BIREFNET_LITE_MODEL: LocalModelSpec = {
  id: "birefnet-lite-webgpu-fp16",
  cacheKey: "birefnet-lite-webgpu-fp16-v2.onnx",
  r2Key: "models/birefnet-lite/model_fp16.onnx",
  operation: "remove_bg",
  displayName: "BiRefNet-lite WebGPU FP16",
  license: "MIT",
  version: "2.0",
  url: readEnv("VITE_LOCAL_MODEL_URL") ?? DEFAULT_BIREFNET_LITE_URL,
  sizeBytes: DEFAULT_BIREFNET_LITE_SIZE_BYTES,
  sha256: (readEnv("VITE_LOCAL_MODEL_SHA256") ?? DEFAULT_BIREFNET_LITE_SHA256).toLowerCase(),
  inputSize: 1024,
  graphOptimizationLevel: "disabled",
  mean: [0.485, 0.456, 0.406],
  std: [0.229, 0.224, 0.225],
};

export const LOCAL_REALESRGAN_X4_MODEL: LocalModelSpec = {
  id: "realesrgan-x4plus-fp16",
  cacheKey: "realesrgan-x4plus-fp16-v1.onnx",
  r2Key: "models/realesrgan/realesrgan_x4plus_fp16.onnx",
  operation: "upscale",
  displayName: "Real-ESRGAN x4plus FP16",
  license: "BSD-3-Clause",
  version: "1.0",
  url: readEnv("VITE_LOCAL_UPSCALE_MODEL_URL") ?? DEFAULT_REALESRGAN_X4_URL,
  sizeBytes: DEFAULT_REALESRGAN_X4_SIZE_BYTES,
  sha256: (readEnv("VITE_LOCAL_UPSCALE_MODEL_SHA256") ?? DEFAULT_REALESRGAN_X4_SHA256).toLowerCase(),
  inputSize: 128,
  graphOptimizationLevel: "disabled",
  mean: [0, 0, 0],
  std: [1, 1, 1],
  nativeScale: 4,
  tileSize: 128,
  tileOverlap: 16,
};

export const LOCAL_LAMA_INPAINT_MODEL: LocalModelSpec = {
  id: "lama-fp32",
  cacheKey: "lama-fp32-v1.onnx",
  r2Key: "models/lama/lama_fp32.onnx",
  operation: "inpaint",
  displayName: "LaMa Inpainting FP32",
  license: "Apache-2.0",
  version: "1.0",
  url: readEnv("VITE_LOCAL_INPAINT_MODEL_URL") ?? DEFAULT_LAMA_INPAINT_URL,
  sizeBytes: DEFAULT_LAMA_INPAINT_SIZE_BYTES,
  sha256: (readEnv("VITE_LOCAL_INPAINT_MODEL_SHA256") ?? DEFAULT_LAMA_INPAINT_SHA256).toLowerCase(),
  inputSize: 512,
  graphOptimizationLevel: "disabled",
  mean: [0, 0, 0],
  std: [1, 1, 1],
  paddingPx: 128,
  featherPx: 8,
};

export const LOCAL_MODEL_CATALOG: Record<Operation, LocalModelSpec> = {
  remove_bg: LOCAL_BIREFNET_LITE_MODEL,
  upscale: LOCAL_REALESRGAN_X4_MODEL,
  inpaint: LOCAL_LAMA_INPAINT_MODEL,
};

export function getLocalModelForOperation(operation: Operation): LocalModelSpec {
  return LOCAL_MODEL_CATALOG[operation];
}

export function isLocalWebGpuFlagEnabled(): boolean {
  const raw = readEnv("VITE_ENABLE_LOCAL_WEBGPU_FLAG");
  if (!raw) return true;
  const normalized = raw.toLowerCase();
  return normalized !== "false" && normalized !== "0" && normalized !== "off";
}

/**
 * Resolve a base URL externa (CDN/R2) para os binários `.wasm` do `onnxruntime-web`.
 * Quando vazia/indefinida, retorna `undefined` para usar o fallback local empacotado pelo Vite.
 */
export function resolveOrtWasmPaths(
  rawOverride: string | undefined = readEnv("VITE_ORT_WASM_BASE_URL"),
): string | undefined {
  const trimmed = rawOverride?.trim();
  if (!trimmed) return undefined;
  if (!/^https?:\/\//i.test(trimmed) && !trimmed.startsWith("/")) {
    return undefined;
  }
  return trimmed.endsWith("/") ? trimmed : `${trimmed}/`;
}
