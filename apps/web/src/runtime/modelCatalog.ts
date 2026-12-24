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
  "https://huggingface.co/wonfy/BiRefNet_lite-ONNX-webgpu/resolve/main/onnx/model_fp16.onnx";
const DEFAULT_BIREFNET_LITE_SHA256 =
  "2290313b335cfdb867eefac47b46aa2b225793fc3deb4da8dbc86e71e9cff2d7";
const DEFAULT_BIREFNET_LITE_SIZE_BYTES = 123_210_389;

function readEnv(key: string): string | undefined {
  const env = import.meta.env as Record<string, string | undefined>;
  const raw = env[key]?.trim();
  return raw ? raw : undefined;
}

/**
 * Catálogo oficial de modelos locais permitidos no navegador (ADR-0002 / ADR-0004).
 * Apenas licenças permissivas (MIT / Apache-2.0). BRIA RMBG é estritamente proibido.
 * Usa grafo reescrito para WebGPU (<= 7 storage buffers por shader, sem nós Sum/int64).
 */
export const LOCAL_BIREFNET_LITE_MODEL: LocalModelSpec = {
  id: "birefnet-lite-webgpu-fp16",
  cacheKey: "birefnet-lite-webgpu-fp16-v2.onnx",
  operation: "remove_bg",
  displayName: "BiRefNet-lite WebGPU FP16",
  license: "MIT",
  version: "2.0",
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
