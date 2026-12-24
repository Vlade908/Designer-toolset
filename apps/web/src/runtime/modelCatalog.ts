export interface LocalModelSpec {
  id: string;
  cacheKey: string;
  operation: "remove_bg";
  displayName: string;
  license: "MIT";
  version: string;
  url: string;
  sizeBytes: number;
  sha256: string;
  inputSize: number;
  mean: readonly [number, number, number];
  std: readonly [number, number, number];
}

const DEFAULT_BIREFNET_LITE_URL =
  "https://huggingface.co/onnx-community/BiRefNet_lite-ONNX/resolve/main/onnx/model_fp16.onnx";
const DEFAULT_BIREFNET_LITE_SHA256 =
  "d39b897ceb16ae654c1731f3dba0cf9b368d9cae74b5a57459b455cc8bfec402";
const DEFAULT_BIREFNET_LITE_SIZE_BYTES = 114_538_221;

function readEnv(key: string): string | undefined {
  const env = import.meta.env as Record<string, string | undefined>;
  const raw = env[key]?.trim();
  return raw ? raw : undefined;
}

/**
 * Catálogo oficial de modelos locais permitidos no navegador (ADR-0002 / ADR-0004).
 * Apenas licenças permissivas (MIT / Apache-2.0). BRIA RMBG é estritamente proibido.
 */
export const LOCAL_BIREFNET_LITE_MODEL: LocalModelSpec = {
  id: "birefnet-lite-fp16",
  cacheKey: "birefnet-lite-fp16-v1.onnx",
  operation: "remove_bg",
  displayName: "BiRefNet-lite FP16",
  license: "MIT",
  version: "1.0",
  url: readEnv("VITE_LOCAL_MODEL_URL") ?? DEFAULT_BIREFNET_LITE_URL,
  sizeBytes: DEFAULT_BIREFNET_LITE_SIZE_BYTES,
  sha256: (readEnv("VITE_LOCAL_MODEL_SHA256") ?? DEFAULT_BIREFNET_LITE_SHA256).toLowerCase(),
  inputSize: 1024,
  mean: [0.485, 0.456, 0.406],
  std: [0.229, 0.224, 0.225],
};

export function isLocalWebGpuFlagEnabled(): boolean {
  const raw = readEnv("VITE_ENABLE_LOCAL_WEBGPU_FLAG");
  if (!raw) return true;
  const normalized = raw.toLowerCase();
  return normalized !== "false" && normalized !== "0" && normalized !== "off";
}
