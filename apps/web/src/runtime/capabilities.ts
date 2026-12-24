import type { Operation } from "../api/client";

export const MIN_WEBGPU_BUFFER_BYTES = 256 * 1024 * 1024;
export const MIN_WEBGPU_STORAGE_BUFFERS = 8;
export const MIN_DEVICE_MEMORY_GB = 4;

export type WebGpuDisableReason =
  | "ok"
  | "feature_flag_off"
  | "mobile_device"
  | "low_memory"
  | "no_webgpu"
  | "no_adapter"
  | "low_buffer_limit"
  | "low_storage_buffers"
  | "device_failed";

export interface WebGpuCapability {
  supported: boolean;
  reason: WebGpuDisableReason;
  maxBufferSize?: number;
  maxStorageBuffersPerShaderStage?: number;
}

export interface WebGpuAdapterLike {
  limits?: {
    maxBufferSize?: number;
    maxStorageBuffersPerShaderStage?: number;
  };
  requestDevice: (descriptor?: {
    requiredLimits?: { maxStorageBuffersPerShaderStage?: number };
  }) => Promise<{ destroy?: () => void }>;
}

export interface WebGpuNavigatorLike {
  requestAdapter: () => Promise<WebGpuAdapterLike | null>;
}

export interface CapabilityProbeEnv {
  flagEnabled: boolean;
  isCoarsePointer: boolean;
  userAgent: string;
  deviceMemory?: number;
  gpu?: WebGpuNavigatorLike | null;
}

function defaultProbeEnv(): CapabilityProbeEnv {
  const nav =
    typeof navigator !== "undefined"
      ? (navigator as Navigator & { deviceMemory?: number; gpu?: WebGpuNavigatorLike })
      : undefined;
  const isCoarsePointer =
    typeof window !== "undefined" && typeof window.matchMedia === "function"
      ? window.matchMedia("(pointer: coarse)").matches
      : false;
  return {
    flagEnabled: true,
    isCoarsePointer,
    userAgent: nav?.userAgent ?? "",
    deviceMemory: nav?.deviceMemory,
    gpu: nav?.gpu ?? null,
  };
}

function isMobileUserAgent(ua: string): boolean {
  return /android|iphone|ipad|ipod|mobile/i.test(ua);
}

/**
 * Heurística leve e segura (ADR-0007) para decidir se o dispositivo pode rodar
 * inferência local WebGPU sem travar aba nem acionar crashes em mobile/baixa RAM.
 */
export async function detectWebGpuCapability(
  partialProbe?: Partial<CapabilityProbeEnv>,
): Promise<WebGpuCapability> {
  const env: CapabilityProbeEnv = { ...defaultProbeEnv(), ...partialProbe };

  if (!env.flagEnabled) {
    return { supported: false, reason: "feature_flag_off" };
  }
  if (env.isCoarsePointer || isMobileUserAgent(env.userAgent)) {
    return { supported: false, reason: "mobile_device" };
  }
  if (typeof env.deviceMemory === "number" && env.deviceMemory < MIN_DEVICE_MEMORY_GB) {
    return { supported: false, reason: "low_memory" };
  }
  if (!env.gpu || typeof env.gpu.requestAdapter !== "function") {
    return { supported: false, reason: "no_webgpu" };
  }

  let adapter: WebGpuAdapterLike | null = null;
  try {
    adapter = await env.gpu.requestAdapter();
  } catch {
    return { supported: false, reason: "no_adapter" };
  }
  if (!adapter) {
    return { supported: false, reason: "no_adapter" };
  }

  const maxBufferSize = adapter.limits?.maxBufferSize;
  if (typeof maxBufferSize === "number" && maxBufferSize < MIN_WEBGPU_BUFFER_BYTES) {
    return { supported: false, reason: "low_buffer_limit", maxBufferSize };
  }

  const maxStorageBuffersPerShaderStage = adapter.limits?.maxStorageBuffersPerShaderStage;
  if (
    typeof maxStorageBuffersPerShaderStage === "number" &&
    maxStorageBuffersPerShaderStage < MIN_WEBGPU_STORAGE_BUFFERS
  ) {
    return {
      supported: false,
      reason: "low_storage_buffers",
      maxBufferSize,
      maxStorageBuffersPerShaderStage,
    };
  }

  try {
    const descriptor =
      typeof maxStorageBuffersPerShaderStage === "number"
        ? {
            requiredLimits: {
              maxStorageBuffersPerShaderStage,
            },
          }
        : undefined;
    const device = await adapter.requestDevice(descriptor);
    device.destroy?.();
    return {
      supported: true,
      reason: "ok",
      maxBufferSize,
      maxStorageBuffersPerShaderStage,
    };
  } catch {
    return {
      supported: false,
      reason: "device_failed",
      maxBufferSize,
      maxStorageBuffersPerShaderStage,
    };
  }
}

export interface ExecutionModeInput {
  operation: Operation;
  preference: "local_webgpu" | "server";
  webgpuSupported: boolean;
  webgpuDegraded: boolean;
  entitlementAllowed: boolean;
}

/**
 * Resolve o modo de execução efetivo.
 * Na Fase 4.2, apenas `remove_bg` pode rodar localmente; `upscale` e `inpaint`
 * permanecem sempre em `"server"` (ADR-0002).
 */
export function resolveExecutionMode(input: ExecutionModeInput): "local_webgpu" | "server" {
  if (input.operation !== "remove_bg") {
    return "server";
  }
  if (
    input.preference === "local_webgpu" &&
    input.webgpuSupported &&
    !input.webgpuDegraded &&
    input.entitlementAllowed
  ) {
    return "local_webgpu";
  }
  return "server";
}
