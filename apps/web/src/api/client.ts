import type { NormalizedRoi } from "../document/types";

export type Operation = "remove_bg" | "upscale" | "inpaint";
export type JobStatus = "queued" | "started" | "progress" | "completed" | "failed" | "cancelled";
export type LedgerState = "reserved" | "committed" | "refunded";
export type TierName = "free" | "pro" | "studio";

export interface ApiErrorBody {
  error: {
    code: string;
    messageKey: string;
    requestId: string;
  };
}

export class ApiError extends Error {
  public readonly status: number;
  public readonly code: string;
  public readonly messageKey: string;

  constructor(status: number, code: string, messageKey: string) {
    super(messageKey);
    this.status = status;
    this.code = code;
    this.messageKey = messageKey;
  }
}

export interface TierLimits {
  maxUploadBytes: number;
  maxInputMegapixels: number;
  maxUpscaleOutputMegapixels: number;
  maxInpaintMaskCoveragePercent: number;
  allowedUpscaleFactors: number[];
  allowedExecutionModes: string[];
}

export interface EntitlementsResponse {
  subjectType: string;
  tier: TierName;
  quota: {
    period: "daily" | "monthly";
    limit: number;
    used: number;
    reserved: number;
    remaining: number;
    resetAt: string;
  };
  limits: TierLimits;
  queueLane: "priority" | "standard";
  features: {
    localWebGpuEnabled: boolean;
    batchJobsEnabled: boolean;
    ownershipAttestationRequiredForInpaint: boolean;
    freeTierPaused: boolean;
  };
}

export interface PlanSummary {
  tier: TierName;
  quotaPeriod: "daily" | "monthly";
  quotaLimit: number;
  maxConcurrentJobs: number;
  queueLane: "priority" | "standard";
  monthlyPriceCents: number;
  currency: string;
  limits: TierLimits;
  batchJobsEnabled: boolean;
}

export interface PlansListResponse {
  provider: string;
  plans: PlanSummary[];
}

export interface CreateCheckoutPayload {
  tier: "pro" | "studio";
  email?: string;
  idempotencyKey?: string;
}

export interface CreateCheckoutResponse {
  provider: string;
  sessionId: string;
  checkoutUrl: string;
  tier: TierName;
}

export interface CreatePortalResponse {
  provider: string;
  portalUrl: string;
}

export interface UsageHistoryItem {
  entryId: string;
  jobId: string;
  operation: string;
  queueLane: "priority" | "standard";
  state: LedgerState;
  periodKey: string;
  refundReason: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface UsageHistoryResponse {
  items: UsageHistoryItem[];
  limit: number;
  offset: number;
}

export interface CreateSessionPayload {
  email?: string;
  displayName?: string;
}

export interface SessionResponse {
  subject: string;
  subjectType: string;
  tier: TierName;
  expiresAt: string;
}

export interface AssetUploadResponse {
  assetId: string;
  mimeType: string;
  width: number;
  height: number;
  sha256: string;
  proxyUrl: string;
  proxyWidth: number;
  proxyHeight: number;
  metadataStripped: boolean;
  expiresAt: string;
}

export interface CreateJobPayload {
  operation: Operation;
  executionMode?: "server" | "local_webgpu" | "auto";
  sourceAssetId: string;
  maskAssetId?: string;
  normalizedRoi?: NormalizedRoi;
  params?: Record<string, unknown>;
  ownershipAttestation?: boolean;
}

export interface CreateJobResponse {
  jobId: string;
  status: JobStatus;
  queueLane: "priority" | "standard";
  effectiveExecutionMode: "server" | "local_webgpu";
  ledgerEntryId: string;
  eventsUrl: string;
  expiresAt: string;
}

export interface JobResult {
  layerType: "raster" | "mask" | "patch";
  assetId: string;
  offset: { x: number; y: number };
  boundingBox: { width: number; height: number };
  provenance: {
    model: string;
    modelVersion: string;
    executionMode: "server" | "local_webgpu";
  };
}

export interface JobStatusResponse {
  jobId: string;
  operation: Operation;
  status: JobStatus;
  stage: string;
  percent: number;
  queueLane: "priority" | "standard";
  ledgerEntryId: string;
  ledgerState: LedgerState;
  errorCode: string | null;
  result: JobResult | null;
  expiresAt: string;
}

export interface JobEventMessage {
  jobId: string;
  event:
    | "job.queued"
    | "job.started"
    | "job.progress"
    | "job.completed"
    | "job.failed"
    | "job.cancelled";
  stage: string;
  percent: number;
  ledgerState?: LedgerState;
  errorCode?: string;
  result?: JobResult;
  timestamp: string;
}

const API_BASE = (import.meta.env.VITE_API_BASE_URL as string | undefined) ?? "";
const ACTIVE_JOB_STORAGE_KEY = "gdet:activeJobId";
const ACTIVE_ASSET_STORAGE_KEY = "gdet:activeAsset";
const ACTIVE_RESULT_STORAGE_KEY = "gdet:activeResult";

export function generateIdempotencyKey(): string {
  return typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
    ? crypto.randomUUID()
    : `${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

export function formatPlanPrice(
  monthlyPriceCents: number,
  currency: string,
  freeLabel: string,
  locale = "pt-BR",
): string {
  if (!Number.isFinite(monthlyPriceCents) || monthlyPriceCents <= 0) {
    return freeLabel;
  }
  try {
    return new Intl.NumberFormat(locale, {
      style: "currency",
      currency: currency || "USD",
    }).format(monthlyPriceCents / 100);
  } catch {
    return `${currency || "USD"} ${(monthlyPriceCents / 100).toFixed(2)}`;
  }
}

export function formatUploadLimitMb(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 MB";
  const mb = Math.round(bytes / (1024 * 1024));
  return `${mb} MB`;
}

export function buildUsageHistoryUrl(limit = 20, offset = 0): string {
  const safeLimit = Math.min(100, Math.max(1, Math.round(limit)));
  const safeOffset = Math.max(0, Math.round(offset));
  const params = new URLSearchParams({
    limit: String(safeLimit),
    offset: String(safeOffset),
  });
  return `${API_BASE}/api/v1/usage/history?${params.toString()}`;
}

export function canManageSubscription(tier: TierName): boolean {
  return tier !== "free";
}

export function resolveAssetUrl(
  url: string | null | undefined,
  apiBase = API_BASE,
): string | null {
  if (!url) return null;
  if (
    url.startsWith("blob:") ||
    url.startsWith("data:") ||
    /^https?:\/\//i.test(url)
  ) {
    return url;
  }
  const trimmedBase = apiBase.replace(/\/+$/, "");
  if (!trimmedBase) return url;
  const normalizedPath = url.startsWith("/") ? url : `/${url}`;
  return `${trimmedBase}${normalizedPath}`;
}

export function getAssetUrl(assetId: string): string {
  return `${API_BASE}/api/v1/assets/${encodeURIComponent(assetId)}`;
}

export function getAssetDownloadUrl(assetId: string): string {
  return `${API_BASE}/api/v1/assets/${encodeURIComponent(assetId)}?download=1`;
}

export function getAssetProxyUrl(assetId: string, maxEdge = 1600): string {
  const safeEdge = Math.min(2048, Math.max(128, Math.round(maxEdge)));
  return `${API_BASE}/api/v1/assets/${encodeURIComponent(assetId)}/proxy?maxEdge=${safeEdge}`;
}

export function getTransparentExportUrl(sourceAssetId: string, maskAssetId: string): string {
  const params = new URLSearchParams({ maskAssetId });
  return `${API_BASE}/api/v1/assets/${encodeURIComponent(sourceAssetId)}/export?${params.toString()}`;
}

export function getPatchCompositeExportUrl(
  sourceAssetId: string,
  patchAssetId: string,
  offsetX: number,
  offsetY: number,
): string {
  const params = new URLSearchParams({
    patchAssetId,
    offsetX: String(Math.max(0, Math.round(offsetX))),
    offsetY: String(Math.max(0, Math.round(offsetY))),
  });
  return `${API_BASE}/api/v1/assets/${encodeURIComponent(sourceAssetId)}/composite?${params.toString()}`;
}

export async function uploadMaskBlob(blob: Blob): Promise<AssetUploadResponse> {
  const file = new File([blob], "mask.png", { type: "image/png" });
  const form = new FormData();
  form.append("file", file);
  form.append("purpose", "mask");
  const res = await fetch(`${API_BASE}/api/v1/assets/upload`, {
    method: "POST",
    credentials: "include",
    body: form,
  });
  const data = await parseOrThrow<AssetUploadResponse>(res);
  return {
    ...data,
    proxyUrl: resolveAssetUrl(data.proxyUrl) ?? data.proxyUrl,
  };
}

export function estimateUpscaleOutput(
  width: number,
  height: number,
  factor: number,
  maxMegapixels: number,
): { outWidth: number; outHeight: number; megapixels: number; exceedsTier: boolean } {
  const outWidth = Math.max(0, Math.round(width * factor));
  const outHeight = Math.max(0, Math.round(height * factor));
  const totalPixels = outWidth * outHeight;
  const megapixels = totalPixels / 1_000_000;
  return {
    outWidth,
    outHeight,
    megapixels,
    exceedsTier: totalPixels > maxMegapixels * 1_000_000,
  };
}

export function saveActiveResult(result: JobResult | null): void {
  try {
    if (result) {
      window.sessionStorage.setItem(ACTIVE_RESULT_STORAGE_KEY, JSON.stringify(result));
    } else {
      window.sessionStorage.removeItem(ACTIVE_RESULT_STORAGE_KEY);
    }
  } catch {
    // sessionStorage pode estar indisponível em navegação privada restrita.
  }
}

export function loadActiveResult(): JobResult | null {
  try {
    const raw = window.sessionStorage.getItem(ACTIVE_RESULT_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<JobResult>;
    if (!parsed || typeof parsed.assetId !== "string" || typeof parsed.layerType !== "string") {
      window.sessionStorage.removeItem(ACTIVE_RESULT_STORAGE_KEY);
      return null;
    }
    return parsed as JobResult;
  } catch {
    return null;
  }
}

export function saveActiveJobId(jobId: string | null): void {
  try {
    if (jobId) {
      window.sessionStorage.setItem(ACTIVE_JOB_STORAGE_KEY, jobId);
    } else {
      window.sessionStorage.removeItem(ACTIVE_JOB_STORAGE_KEY);
    }
  } catch {
    // sessionStorage pode estar indisponível em navegação privada restrita.
  }
}

export function loadActiveJobId(): string | null {
  try {
    return window.sessionStorage.getItem(ACTIVE_JOB_STORAGE_KEY);
  } catch {
    return null;
  }
}

export function saveActiveAsset(asset: AssetUploadResponse | null): void {
  try {
    if (asset) {
      window.sessionStorage.setItem(ACTIVE_ASSET_STORAGE_KEY, JSON.stringify(asset));
    } else {
      window.sessionStorage.removeItem(ACTIVE_ASSET_STORAGE_KEY);
    }
  } catch {
    // sessionStorage pode estar indisponível em navegação privada restrita.
  }
}

export function loadActiveAsset(): AssetUploadResponse | null {
  try {
    const raw = window.sessionStorage.getItem(ACTIVE_ASSET_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<AssetUploadResponse>;
    if (
      !parsed ||
      typeof parsed.assetId !== "string" ||
      typeof parsed.proxyUrl !== "string" ||
      typeof parsed.expiresAt !== "string"
    ) {
      window.sessionStorage.removeItem(ACTIVE_ASSET_STORAGE_KEY);
      return null;
    }
    const expiresMs = Date.parse(parsed.expiresAt);
    if (!Number.isFinite(expiresMs) || expiresMs <= Date.now()) {
      window.sessionStorage.removeItem(ACTIVE_ASSET_STORAGE_KEY);
      return null;
    }
    return parsed as AssetUploadResponse;
  } catch {
    return null;
  }
}

async function parseOrThrow<T>(response: Response): Promise<T> {
  if (response.ok) {
    return (await response.json()) as T;
  }
  try {
    const body = (await response.json()) as ApiErrorBody;
    throw new ApiError(response.status, body.error.code, body.error.messageKey);
  } catch (err) {
    if (err instanceof ApiError) throw err;
    throw new ApiError(response.status, "HTTP_ERROR", "errors.generic");
  }
}

export async function createSession(
  payload: CreateSessionPayload = {},
): Promise<SessionResponse> {
  const res = await fetch(`${API_BASE}/api/v1/auth/session`, {
    method: "POST",
    credentials: "include",
    headers: {
      "Content-Type": "application/json",
    },
    body: JSON.stringify(payload),
  });
  return parseOrThrow<SessionResponse>(res);
}

export async function fetchEntitlements(): Promise<EntitlementsResponse> {
  const res = await fetch(`${API_BASE}/api/v1/entitlements/me`, {
    credentials: "include",
  });
  return parseOrThrow<EntitlementsResponse>(res);
}

export async function fetchBillingPlans(): Promise<PlansListResponse> {
  const res = await fetch(`${API_BASE}/api/v1/billing/plans`, {
    credentials: "include",
  });
  return parseOrThrow<PlansListResponse>(res);
}

export async function createBillingCheckout(
  payload: CreateCheckoutPayload,
): Promise<CreateCheckoutResponse> {
  const idempotencyKey = payload.idempotencyKey ?? generateIdempotencyKey();
  const body: { tier: "pro" | "studio"; email?: string } = { tier: payload.tier };
  if (payload.email) {
    body.email = payload.email;
  }
  const res = await fetch(`${API_BASE}/api/v1/billing/checkout`, {
    method: "POST",
    credentials: "include",
    headers: {
      "Content-Type": "application/json",
      "Idempotency-Key": idempotencyKey,
    },
    body: JSON.stringify(body),
  });
  return parseOrThrow<CreateCheckoutResponse>(res);
}

export async function createBillingPortal(): Promise<CreatePortalResponse> {
  const res = await fetch(`${API_BASE}/api/v1/billing/portal`, {
    method: "POST",
    credentials: "include",
  });
  return parseOrThrow<CreatePortalResponse>(res);
}

export async function fetchUsageHistory(
  limit = 20,
  offset = 0,
): Promise<UsageHistoryResponse> {
  const res = await fetch(buildUsageHistoryUrl(limit, offset), {
    credentials: "include",
  });
  return parseOrThrow<UsageHistoryResponse>(res);
}

export async function uploadAsset(file: File): Promise<AssetUploadResponse> {
  const form = new FormData();
  form.append("file", file);
  form.append("purpose", "source");
  const res = await fetch(`${API_BASE}/api/v1/assets/upload`, {
    method: "POST",
    credentials: "include",
    body: form,
  });
  const data = await parseOrThrow<AssetUploadResponse>(res);
  return {
    ...data,
    proxyUrl: resolveAssetUrl(data.proxyUrl) ?? data.proxyUrl,
  };
}

export async function deleteAsset(assetId: string): Promise<void> {
  const res = await fetch(`${API_BASE}/api/v1/assets/${encodeURIComponent(assetId)}`, {
    method: "DELETE",
    credentials: "include",
  });
  if (!res.ok && res.status !== 404) {
    await parseOrThrow<never>(res);
  }
}

export async function createJob(payload: CreateJobPayload): Promise<CreateJobResponse> {
  const idempotencyKey = generateIdempotencyKey();

  const res = await fetch(`${API_BASE}/api/v1/jobs`, {
    method: "POST",
    credentials: "include",
    headers: {
      "Content-Type": "application/json",
      "Idempotency-Key": idempotencyKey,
    },
    body: JSON.stringify(payload),
  });
  return parseOrThrow<CreateJobResponse>(res);
}

export async function getJob(jobId: string): Promise<JobStatusResponse> {
  const res = await fetch(`${API_BASE}/api/v1/jobs/${encodeURIComponent(jobId)}`, {
    credentials: "include",
  });
  return parseOrThrow<JobStatusResponse>(res);
}

export async function cancelJob(jobId: string): Promise<JobStatusResponse> {
  const res = await fetch(`${API_BASE}/api/v1/jobs/${encodeURIComponent(jobId)}`, {
    method: "DELETE",
    credentials: "include",
  });
  return parseOrThrow<JobStatusResponse>(res);
}

/**
 * Stream SSE via `fetch` (permite `credentials: "include"` com cookie HttpOnly
 * e reconexão usando `Last-Event-ID`, contornando a limitação do `EventSource` nativo).
 */
export function subscribeJobEvents(
  jobId: string,
  callbacks: {
    onEvent: (event: JobEventMessage) => void;
    onReconnecting?: () => void;
  },
): () => void {
  const controller = new AbortController();
  let lastEventId: string | null = null;
  let closed = false;

  const isTerminal = (ev: JobEventMessage["event"]): boolean =>
    ev === "job.completed" || ev === "job.failed" || ev === "job.cancelled";

  async function connect(): Promise<void> {
    let attempt = 0;
    while (!closed && !controller.signal.aborted) {
      try {
        const headers: Record<string, string> = { Accept: "text/event-stream" };
        if (lastEventId) {
          headers["Last-Event-ID"] = lastEventId;
        }
        const res = await fetch(`${API_BASE}/api/v1/jobs/${encodeURIComponent(jobId)}/events`, {
          headers,
          credentials: "include",
          signal: controller.signal,
        });
        if (!res.ok || !res.body) {
          throw new Error(`SSE HTTP ${res.status}`);
        }
        attempt = 0;
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer = "";

        while (!closed) {
          const { value, done } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const frames = buffer.split("\n\n");
          buffer = frames.pop() ?? "";

          for (const frame of frames) {
            let id: string | null = null;
            let dataLine = "";
            for (const line of frame.split("\n")) {
              if (line.startsWith("id:")) id = line.slice(3).trim();
              else if (line.startsWith("data:")) dataLine += line.slice(5).trim();
            }
            if (id) lastEventId = id;
            if (!dataLine) continue;
            const parsed = JSON.parse(dataLine) as JobEventMessage;
            callbacks.onEvent(parsed);
            if (isTerminal(parsed.event)) {
              closed = true;
              return;
            }
          }
        }
      } catch {
        if (closed || controller.signal.aborted) return;
        callbacks.onReconnecting?.();
        attempt += 1;
        const delayMs = Math.min(5000, 300 * 2 ** Math.min(attempt, 4));
        await new Promise((resolve) => window.setTimeout(resolve, delayMs));
      }
    }
  }

  void connect();

  return () => {
    closed = true;
    controller.abort();
  };
}
