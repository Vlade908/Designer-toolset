import { useCallback, useEffect, useRef, useState } from "react";
import {
  ApiError,
  type AssetUploadResponse,
  cancelJob,
  createJob,
  deleteAsset,
  type EntitlementsResponse,
  estimateUpscaleOutput,
  fetchEntitlements,
  getAssetDownloadUrl,
  getAssetProxyUrl,
  getAssetUrl,
  getJob,
  getPatchCompositeExportUrl,
  getTransparentExportUrl,
  type JobEventMessage,
  type JobResult,
  type JobStatus,
  type LedgerState,
  loadActiveAsset,
  loadActiveJobId,
  loadActiveResult,
  type Operation,
  saveActiveAsset,
  saveActiveJobId,
  saveActiveResult,
  resolveAssetUrl,
  subscribeJobEvents,
  uploadAsset,
  uploadMaskBlob,
} from "./api/client";
import type { MaskHistoryState, MaskRefineState } from "./canvas/CanvasEngine";
import { BillingModal } from "./components/BillingModal";
import { CanvasStage, type CanvasStageHandle } from "./components/CanvasStage";
import { errorMessageForOperation, errorMessageFromKey, messages } from "./i18n";
import {
  detectWebGpuCapability,
  resolveExecutionMode,
  type WebGpuCapability,
} from "./runtime/capabilities";
import {
  composeLocalPatchPng,
  composeLocalTransparentPng,
  createLocalProxyPreview,
  LocalInferenceError,
  LocalWebGpuRunner,
  logWebGpuDevDiagnostic,
} from "./runtime/localInference";
import {
  LOCAL_UPSCALE_MODEL_ID,
  LOCAL_UPSCALE_MODEL_VERSION,
  LocalUpscaleLimitError,
  runLocalTiledUpscale,
} from "./runtime/localUpscale";
import {
  type CachedModelInfo,
  clearModelCache,
  downloadAndCacheModel,
  formatBytesMb,
  getCachedModelInfo,
  ModelIntegrityError,
} from "./runtime/modelCache";
import {
  getLocalModelForOperation,
  isLocalWebGpuFlagEnabled,
  LOCAL_BIREFNET_LITE_MODEL,
  LOCAL_LAMA_INPAINT_MODEL,
  LOCAL_REALESRGAN_X4_MODEL,
  type LocalModelSpec,
} from "./runtime/modelCatalog";

type Theme = "dark" | "light";

interface ActiveJobView {
  jobId: string;
  status: JobStatus;
  stage: string;
  percent: number;
  ledgerState: LedgerState;
  result: JobResult | null;
  errorKey: string | null;
  reconnecting: boolean;
  resumed: boolean;
}

function isTerminal(status: JobStatus): boolean {
  return status === "completed" || status === "failed" || status === "cancelled";
}

function isLocalAsset(asset: AssetUploadResponse | null): boolean {
  return Boolean(asset && asset.assetId.startsWith("local:"));
}

export function App() {
  const [theme, setTheme] = useState<Theme>("dark");
  const [billingOpen, setBillingOpen] = useState(false);
  const [entitlements, setEntitlements] = useState<EntitlementsResponse | null>(null);
  const [asset, setAsset] = useState<AssetUploadResponse | null>(null);
  const [localFile, setLocalFile] = useState<File | null>(null);
  const [localMaskBlob, setLocalMaskBlob] = useState<Blob | null>(null);
  const [localMaskUrl, setLocalMaskUrl] = useState<string | null>(null);
  const [localRasterBlob, setLocalRasterBlob] = useState<Blob | null>(null);
  const [localRasterUrl, setLocalRasterUrl] = useState<string | null>(null);
  const [localRasterProxyUrl, setLocalRasterProxyUrl] = useState<string | null>(null);
  const [localPatchBlob, setLocalPatchBlob] = useState<Blob | null>(null);
  const [localPatchUrl, setLocalPatchUrl] = useState<string | null>(null);
  const [localExportBusy, setLocalExportBusy] = useState(false);

  const [uploading, setUploading] = useState(false);
  const [discarding, setDiscarding] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [errorText, setErrorText] = useState<string | null>(null);

  const [operation, setOperation] = useState<Operation>("remove_bg");
  const [scaleFactor, setScaleFactor] = useState<2 | 4>(2);
  const [upscaleMode, setUpscaleMode] = useState<"server" | "local_webgpu" | "local_fallback">(
    "server",
  );
  const [upscaleSharpen, setUpscaleSharpen] = useState(true);
  const [cloudWorkerOfflineDetected, setCloudWorkerOfflineDetected] = useState(false);
  const [ownershipAttestation, setOwnershipAttestation] = useState(false);
  const [simulateFailure, setSimulateFailure] = useState(false);

  // Inferência local WebGPU (opt-in por operação antes de baixar pesos)
  const [webgpuCap, setWebgpuCap] = useState<WebGpuCapability | null>(null);
  const [webgpuDegradedByOp, setWebgpuDegradedByOp] = useState<Record<Operation, boolean>>({
    remove_bg: false,
    upscale: false,
    inpaint: false,
  });
  const [executionPref, setExecutionPref] = useState<"local_webgpu" | "server">("server");
  const [modelCacheByOp, setModelCacheByOp] = useState<Record<Operation, CachedModelInfo>>({
    remove_bg: { cached: false, sizeBytes: 0 },
    upscale: { cached: false, sizeBytes: 0 },
    inpaint: { cached: false, sizeBytes: 0 },
  });
  const [modelDownloading, setModelDownloading] = useState(false);
  const [modelDownloadPercent, setModelDownloadPercent] = useState(0);
  const [clearingCache, setClearingCache] = useState(false);
  const [warmedModelId, setWarmedModelId] = useState<string | null>(null);

  const [job, setJob] = useState<ActiveJobView | null>(null);
  const [activeResult, setActiveResult] = useState<JobResult | null>(null);
  const [refineMode, setRefineMode] = useState(false);
  const [refineState, setRefineState] = useState<MaskRefineState>({
    isDirty: false,
    canUndo: false,
    canRedo: false,
    revision: 0,
  });
  const [maskState, setMaskState] = useState<MaskHistoryState>({
    hasMask: false,
    canUndo: false,
    canRedo: false,
  });

  const stageRef = useRef<CanvasStageHandle | null>(null);
  const unsubscribeRef = useRef<(() => void) | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const runnerRef = useRef<LocalWebGpuRunner | null>(null);
  const localProxyUrlRef = useRef<string | null>(null);
  const localMaskUrlRef = useRef<string | null>(null);
  const localRasterUrlRef = useRef<string | null>(null);
  const localRasterProxyUrlRef = useRef<string | null>(null);
  const localPatchUrlRef = useRef<string | null>(null);

  const revokeLocalProxy = useCallback(() => {
    if (localProxyUrlRef.current) {
      URL.revokeObjectURL(localProxyUrlRef.current);
      localProxyUrlRef.current = null;
    }
  }, []);

  const revokeLocalMask = useCallback(() => {
    if (localMaskUrlRef.current) {
      URL.revokeObjectURL(localMaskUrlRef.current);
      localMaskUrlRef.current = null;
    }
    setLocalMaskUrl(null);
    setLocalMaskBlob(null);
  }, []);

  const revokeLocalRaster = useCallback(() => {
    if (localRasterUrlRef.current) {
      URL.revokeObjectURL(localRasterUrlRef.current);
      localRasterUrlRef.current = null;
    }
    if (localRasterProxyUrlRef.current) {
      URL.revokeObjectURL(localRasterProxyUrlRef.current);
      localRasterProxyUrlRef.current = null;
    }
    setLocalRasterBlob(null);
    setLocalRasterUrl(null);
    setLocalRasterProxyUrl(null);
  }, []);

  const revokeLocalPatch = useCallback(() => {
    if (localPatchUrlRef.current) {
      URL.revokeObjectURL(localPatchUrlRef.current);
      localPatchUrlRef.current = null;
    }
    setLocalPatchBlob(null);
    setLocalPatchUrl(null);
  }, []);

  useEffect(() => {
    document.documentElement.setAttribute("data-theme", theme);
  }, [theme]);

  const refreshEntitlements = useCallback(async () => {
    try {
      const data = await fetchEntitlements();
      setEntitlements(data);
    } catch {
      setEntitlements(null);
    }
  }, []);

  const refreshModelCacheInfo = useCallback(async () => {
    const [rmBg, up, inp] = await Promise.all([
      getCachedModelInfo(LOCAL_BIREFNET_LITE_MODEL),
      getCachedModelInfo(LOCAL_REALESRGAN_X4_MODEL),
      getCachedModelInfo(LOCAL_LAMA_INPAINT_MODEL),
    ]);
    const next: Record<Operation, CachedModelInfo> = {
      remove_bg: rmBg,
      upscale: up,
      inpaint: inp,
    };
    setModelCacheByOp(next);
    return next;
  }, []);

  useEffect(() => {
    let active = true;
    const flagEnabled = isLocalWebGpuFlagEnabled();
    void (async () => {
      const [cap] = await Promise.all([
        detectWebGpuCapability({ flagEnabled }),
        refreshModelCacheInfo(),
      ]);
      if (!active) return;
      setWebgpuCap(cap);
    })();
    return () => {
      active = false;
    };
  }, [refreshModelCacheInfo]);

  const attachSse = useCallback(
    (jobId: string) => {
      unsubscribeRef.current?.();
      unsubscribeRef.current = subscribeJobEvents(jobId, {
        onEvent: (ev: JobEventMessage) => {
          const statusMap: Record<JobEventMessage["event"], JobStatus> = {
            "job.queued": "queued",
            "job.started": "started",
            "job.progress": "progress",
            "job.completed": "completed",
            "job.failed": "failed",
            "job.cancelled": "cancelled",
          };
          const nextStatus = statusMap[ev.event];
          setJob((prev) => ({
            jobId: ev.jobId,
            status: nextStatus,
            stage: ev.stage,
            percent: ev.percent,
            ledgerState: ev.ledgerState ?? prev?.ledgerState ?? "reserved",
            result: ev.result ?? prev?.result ?? null,
            errorKey: ev.errorCode ?? null,
            reconnecting: false,
            resumed: prev?.resumed ?? false,
          }));
          if (
            ev.event === "job.completed" &&
            ev.result &&
            (ev.result.layerType === "mask" ||
              ev.result.layerType === "raster" ||
              ev.result.layerType === "patch")
          ) {
            setActiveResult(ev.result);
            saveActiveResult(ev.result);
          }
          if (isTerminal(nextStatus)) {
            saveActiveJobId(null);
            void refreshEntitlements();
          }
        },
        onReconnecting: () => {
          setJob((prev) => (prev ? { ...prev, reconnecting: true } : prev));
        },
      });
    },
    [refreshEntitlements],
  );

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const billingStatus = params.get("billing");
    if (billingStatus === "success" || billingStatus === "cancelled") {
      setNotice(
        billingStatus === "success"
          ? messages.billing.checkoutSuccessNotice
          : messages.billing.checkoutCancelledNotice,
      );
      params.delete("billing");
      params.delete("session_id");
      params.delete("tier");
      params.delete("provider");
      const nextSearch = params.toString();
      const nextUrl = `${window.location.pathname}${nextSearch ? `?${nextSearch}` : ""}${window.location.hash}`;
      window.history.replaceState({}, "", nextUrl);
    }

    void refreshEntitlements();
    const persistedAsset = loadActiveAsset();
    if (persistedAsset) {
      setAsset(persistedAsset);
    }
    const persistedResult = loadActiveResult();
    if (
      persistedResult &&
      (persistedResult.layerType === "mask" ||
        persistedResult.layerType === "raster" ||
        persistedResult.layerType === "patch")
    ) {
      setActiveResult(persistedResult);
    }
    const persistedJobId = loadActiveJobId();
    if (persistedJobId) {
      void getJob(persistedJobId)
        .then((data) => {
          setJob({
            jobId: data.jobId,
            status: data.status,
            stage: data.stage,
            percent: data.percent,
            ledgerState: data.ledgerState,
            result: data.result,
            errorKey: data.errorCode,
            reconnecting: false,
            resumed: true,
          });
          if (
            data.result &&
            (data.result.layerType === "mask" ||
              data.result.layerType === "raster" ||
              data.result.layerType === "patch")
          ) {
            setActiveResult(data.result);
            saveActiveResult(data.result);
          }
          if (!isTerminal(data.status)) {
            attachSse(data.jobId);
          } else {
            saveActiveJobId(null);
          }
        })
        .catch(() => {
          saveActiveJobId(null);
        });
    }
    return () => {
      unsubscribeRef.current?.();
      runnerRef.current?.dispose();
      revokeLocalProxy();
      revokeLocalMask();
      revokeLocalRaster();
      revokeLocalPatch();
    };
  }, [
    attachSse,
    refreshEntitlements,
    revokeLocalProxy,
    revokeLocalMask,
    revokeLocalRaster,
    revokeLocalPatch,
  ]);

  const activeLocalModel: LocalModelSpec = getLocalModelForOperation(operation);
  const activeModelCacheInfo = modelCacheByOp[operation];
  const activeOpDegraded = webgpuDegradedByOp[operation];
  const activeOpPref =
    operation === "upscale"
      ? upscaleMode === "local_webgpu"
        ? "local_webgpu"
        : "server"
      : executionPref;

  const entitlementAllowsWebGpu = entitlements ? entitlements.features.localWebGpuEnabled : true;
  const canUseLocalWebGpu = Boolean(
    webgpuCap?.supported && !activeOpDegraded && entitlementAllowsWebGpu,
  );
  const effectiveExecutionMode = resolveExecutionMode({
    operation,
    preference: activeOpPref,
    webgpuSupported: Boolean(webgpuCap?.supported),
    webgpuDegraded: activeOpDegraded,
    entitlementAllowed: entitlementAllowsWebGpu,
  });
  const isFreeTierPaused = Boolean(
    entitlements?.features.freeTierPaused && entitlements.tier === "free",
  );

  const ensureRemoteAsset = async (): Promise<AssetUploadResponse> => {
    if (asset && !isLocalAsset(asset)) {
      return asset;
    }
    if (!localFile) {
      throw new ApiError(400, "MISSING_FILE", "errors.upload.missingFile");
    }
    setUploading(true);
    try {
      const uploaded = await uploadAsset(localFile);
      saveActiveAsset(uploaded);
      revokeLocalProxy();
      setAsset(uploaded);
      return uploaded;
    } finally {
      setUploading(false);
    }
  };

  const handleFileSelected = async (file: File | undefined) => {
    if (!file) return;
    setErrorText(null);
    setNotice(null);
    revokeLocalMask();
    revokeLocalRaster();
    revokeLocalPatch();
    revokeLocalProxy();
    saveActiveResult(null);
    setActiveResult(null);
    setRefineMode(false);
    setRefineState({ isDirty: false, canUndo: false, canRedo: false, revision: 0 });
    setJob(null);
    setLocalFile(file);

    // No modo Local · WebGPU ou fallback local de upscale, mantém a imagem 100% local.
    if (
      effectiveExecutionMode === "local_webgpu" ||
      (operation === "upscale" && upscaleMode !== "server")
    ) {
      try {
        const preview = await createLocalProxyPreview(file, 2048);
        localProxyUrlRef.current = preview.proxyUrl;
        saveActiveAsset(null);
        setAsset({
          assetId: `local:${crypto.randomUUID()}`,
          mimeType: file.type || "image/png",
          width: preview.width,
          height: preview.height,
          sha256: "",
          proxyUrl: preview.proxyUrl,
          proxyWidth: preview.proxyWidth,
          proxyHeight: preview.proxyHeight,
          metadataStripped: false,
          expiresAt: new Date(Date.now() + 30 * 60 * 1000).toISOString(),
        });
      } catch {
        setErrorText(messages.errors.generic);
      }
      return;
    }

    setUploading(true);
    try {
      const uploaded = await uploadAsset(file);
      saveActiveAsset(uploaded);
      setAsset(uploaded);
    } catch (err) {
      setErrorText(
        err instanceof ApiError ? errorMessageFromKey(err.messageKey) : messages.errors.network,
      );
    } finally {
      setUploading(false);
    }
  };

  const handleDiscard = async () => {
    if (!asset) return;
    setDiscarding(true);
    setErrorText(null);
    try {
      if (!isLocalAsset(asset)) {
        await deleteAsset(asset.assetId);
      }
      unsubscribeRef.current?.();
      revokeLocalProxy();
      revokeLocalMask();
      revokeLocalRaster();
      revokeLocalPatch();
      saveActiveAsset(null);
      saveActiveResult(null);
      saveActiveJobId(null);
      setLocalFile(null);
      setAsset(null);
      setActiveResult(null);
      setRefineMode(false);
      setRefineState({ isDirty: false, canUndo: false, canRedo: false, revision: 0 });
      setJob(null);
      setNotice(messages.upload.discarded);
    } catch (err) {
      setErrorText(
        err instanceof ApiError ? errorMessageFromKey(err.messageKey) : messages.errors.network,
      );
    } finally {
      setDiscarding(false);
    }
  };

  const handleProxyError = useCallback(() => {
    revokeLocalProxy();
    revokeLocalMask();
    revokeLocalRaster();
    revokeLocalPatch();
    saveActiveAsset(null);
    saveActiveResult(null);
    setActiveResult(null);
    setRefineMode(false);
    setRefineState({ isDirty: false, canUndo: false, canRedo: false, revision: 0 });
    setLocalFile(null);
    setAsset(null);
  }, [revokeLocalMask, revokeLocalPatch, revokeLocalProxy, revokeLocalRaster]);

  const handleDownloadLocalModel = async (
    spec: LocalModelSpec = activeLocalModel,
  ): Promise<Uint8Array | null> => {
    setErrorText(null);
    setNotice(null);
    setModelDownloading(true);
    setModelDownloadPercent(0);
    try {
      const bytes = await downloadAndCacheModel(spec, {
        onProgress: (p) => setModelDownloadPercent(p.percent),
      });
      await refreshModelCacheInfo();
      return bytes;
    } catch (err) {
      if (err instanceof ModelIntegrityError) {
        setErrorText(messages.errors["errors.webgpu.integrityMismatch"]);
      } else {
        setErrorText(messages.errors["errors.webgpu.downloadFailed"]);
      }
      return null;
    } finally {
      setModelDownloading(false);
    }
  };

  const handleClearModelCache = async (spec: LocalModelSpec = activeLocalModel) => {
    setClearingCache(true);
    setErrorText(null);
    try {
      await clearModelCache(spec);
      if (warmedModelId === spec.id) {
        runnerRef.current?.dispose();
        setWarmedModelId(null);
      }
      await refreshModelCacheInfo();
      setNotice(messages.webgpu.cacheCleared);
    } finally {
      setClearingCache(false);
    }
  };

  const handleLocalPatchDownload = async () => {
    if (!localPatchBlob || !activeResult) return;
    setLocalExportBusy(true);
    setErrorText(null);
    try {
      let sourceBlob: Blob | null = localFile;
      if (!sourceBlob && asset && !isLocalAsset(asset)) {
        const res = await fetch(getAssetUrl(asset.assetId), { credentials: "include" });
        if (res.ok) sourceBlob = await res.blob();
      }
      if (!sourceBlob) {
        setErrorText(messages.errors["errors.upload.missingFile"]);
        return;
      }
      const cleaned = await composeLocalPatchPng(
        sourceBlob,
        localPatchBlob,
        activeResult.offset.x,
        activeResult.offset.y,
      );
      triggerBlobDownload(cleaned, "gdet-cleaned.png");
    } catch {
      setErrorText(messages.errors.generic);
    } finally {
      setLocalExportBusy(false);
    }
  };

  const triggerBlobDownload = (blob: Blob, filename: string) => {
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = filename;
    document.body.appendChild(link);
    link.click();
    link.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  };

  const handleLocalCutoutDownload = async () => {
    if (!localFile) return;
    setLocalExportBusy(true);
    setErrorText(null);
    try {
      const maskBlob = refineState.isDirty
        ? await stageRef.current?.exportRefinedMask()
        : localMaskBlob;
      if (!maskBlob) return;
      const cutout = await composeLocalTransparentPng(localFile, maskBlob);
      triggerBlobDownload(cutout, "gdet-cutout.png");
    } catch {
      setErrorText(messages.errors.generic);
    } finally {
      setLocalExportBusy(false);
    }
  };

  const handleRefinedMaskDownload = async () => {
    setLocalExportBusy(true);
    setErrorText(null);
    try {
      const maskBlob = refineState.isDirty
        ? await stageRef.current?.exportRefinedMask()
        : localMaskBlob;
      if (!maskBlob) return;
      triggerBlobDownload(maskBlob, "gdet-alpha-mask.png");
    } catch {
      setErrorText(messages.errors.generic);
    } finally {
      setLocalExportBusy(false);
    }
  };

  const runServerJob = async (remoteAssetOverride?: AssetUploadResponse) => {
    const remoteAsset = remoteAssetOverride ?? (await ensureRemoteAsset());
    let maskAssetId: string | undefined;
    let normalizedRoi: { x: number; y: number; width: number; height: number } | undefined;

    if (operation === "inpaint") {
      const exported = await stageRef.current?.exportMask();
      if (!exported) {
        setErrorText(messages.errors["errors.job.emptyInpaintMask"]);
        return;
      }
      const uploadedMask = await uploadMaskBlob(exported.blob);
      maskAssetId = uploadedMask.assetId;
      normalizedRoi = exported.roi;
    }

    const created = await createJob({
      operation,
      executionMode: "server",
      sourceAssetId: remoteAsset.assetId,
      maskAssetId,
      normalizedRoi,
      params: {
        scaleFactor: operation === "upscale" ? scaleFactor : undefined,
        simulateFailure,
      },
      ownershipAttestation: operation === "inpaint" ? ownershipAttestation : undefined,
    });
    saveActiveJobId(created.jobId);
    setJob({
      jobId: created.jobId,
      status: created.status,
      stage: created.status,
      percent: 0,
      ledgerState: "reserved",
      result: null,
      errorKey: null,
      reconnecting: false,
      resumed: false,
    });
    attachSse(created.jobId);
    void refreshEntitlements();
  };

  const handleRunJob = async () => {
    if (!asset) return;
    setErrorText(null);
    setNotice(null);
    setRefineMode(false);
    setRefineState({ isDirty: false, canUndo: false, canRedo: false, revision: 0 });

    const runNonAiUpscale = async (noticeMessage?: string) => {
      revokeLocalRaster();
      const localJobId = `local-upscale-${crypto.randomUUID()}`;
      setJob({
        jobId: localJobId,
        status: "started",
        stage: messages.upscaleLocal.stageProcessing,
        percent: 5,
        ledgerState: "committed",
        result: null,
        errorKey: null,
        reconnecting: false,
        resumed: false,
      });

      try {
        let sourceBlob: Blob | null = localFile;
        if (!sourceBlob && !isLocalAsset(asset)) {
          const res = await fetch(getAssetUrl(asset.assetId), { credentials: "include" });
          if (res.ok) {
            sourceBlob = await res.blob();
          }
        }
        if (!sourceBlob) {
          setJob(null);
          setErrorText(messages.errors["errors.upload.missingFile"]);
          return;
        }
        const output = await runLocalTiledUpscale(sourceBlob, scaleFactor, {
          sharpen: upscaleSharpen,
          maxMegapixels: maxUpscaleMp,
          onProgress: (stage, percent) => {
            setJob((prev) =>
              prev ? { ...prev, status: "progress", stage, percent } : prev,
            );
          },
        });
        localRasterUrlRef.current = output.url;
        localRasterProxyUrlRef.current =
          output.proxyUrl === output.url ? null : output.proxyUrl;
        setLocalRasterBlob(output.blob);
        setLocalRasterUrl(output.url);
        setLocalRasterProxyUrl(output.proxyUrl);

        const localResult: JobResult = {
          layerType: "raster",
          assetId: "local:raster",
          offset: { x: 0, y: 0 },
          boundingBox: { width: output.width, height: output.height },
          provenance: {
            model: LOCAL_UPSCALE_MODEL_ID,
            modelVersion: LOCAL_UPSCALE_MODEL_VERSION,
            executionMode: "local_webgpu",
          },
        };
        setActiveResult(localResult);
        saveActiveResult(null);
        if (noticeMessage) {
          setNotice(noticeMessage);
          setErrorText(null);
        }
        setJob({
          jobId: localJobId,
          status: "completed",
          stage: messages.upscaleLocal.stageDone,
          percent: 100,
          ledgerState: "committed",
          result: localResult,
          errorKey: null,
          reconnecting: false,
          resumed: false,
        });
      } catch (err) {
        setJob(null);
        if (err instanceof LocalUpscaleLimitError) {
          setErrorText(errorMessageFromKey(err.messageKey));
        } else {
          setErrorText(messages.errors.generic);
        }
      }
    };

    if (operation === "upscale" && upscaleMode === "local_fallback") {
      await runNonAiUpscale();
      return;
    }

    if (operation === "upscale" && effectiveExecutionMode === "local_webgpu") {
      revokeLocalRaster();
      const spec = LOCAL_REALESRGAN_X4_MODEL;
      const localJobId = `local-esrgan-${crypto.randomUUID()}`;
      setJob({
        jobId: localJobId,
        status: "started",
        stage: modelCacheByOp.upscale.cached
          ? "local_preprocess"
          : messages.webgpu.stageDownloading,
        percent: 5,
        ledgerState: "committed",
        result: null,
        errorKey: null,
        reconnecting: false,
        resumed: false,
      });

      const modelBytes = await handleDownloadLocalModel(spec);
      if (!modelBytes) {
        setWebgpuDegradedByOp((prev) => ({ ...prev, upscale: true }));
        setUpscaleMode("local_fallback");
        await runNonAiUpscale(messages.webgpu.upscaleFallbackToNonAiNotice);
        return;
      }

      if (!runnerRef.current) {
        runnerRef.current = new LocalWebGpuRunner();
      }
      try {
        let sourceBlob: Blob | null = localFile;
        if (!sourceBlob && !isLocalAsset(asset)) {
          const res = await fetch(getAssetUrl(asset.assetId), { credentials: "include" });
          if (res.ok) sourceBlob = await res.blob();
        }
        if (!sourceBlob) {
          setJob(null);
          setErrorText(messages.errors["errors.upload.missingFile"]);
          return;
        }
        const output = await runnerRef.current.runUpscale(sourceBlob, spec, modelBytes, scaleFactor, {
          maxMegapixels: maxUpscaleMp,
          onStage: (stage, percent) => {
            setJob((prev) => (prev ? { ...prev, status: "progress", stage, percent } : prev));
          },
        });
        setWarmedModelId(spec.id);
        localRasterUrlRef.current = output.url;
        localRasterProxyUrlRef.current =
          output.proxyUrl === output.url ? null : output.proxyUrl;
        setLocalRasterBlob(output.blob);
        setLocalRasterUrl(output.url);
        setLocalRasterProxyUrl(output.proxyUrl);

        const localResult: JobResult = {
          layerType: "raster",
          assetId: "local:raster",
          offset: { x: 0, y: 0 },
          boundingBox: { width: output.width, height: output.height },
          provenance: {
            model: spec.id,
            modelVersion: spec.version,
            executionMode: "local_webgpu",
          },
        };
        setActiveResult(localResult);
        saveActiveResult(null);
        setJob({
          jobId: localJobId,
          status: "completed",
          stage: messages.webgpu.upscaleStageDone,
          percent: 100,
          ledgerState: "committed",
          result: localResult,
          errorKey: null,
          reconnecting: false,
          resumed: false,
        });
      } catch (err) {
        logWebGpuDevDiagnostic(err);
        runnerRef.current?.dispose();
        setWarmedModelId(null);
        setWebgpuDegradedByOp((prev) => ({ ...prev, upscale: true }));
        setUpscaleMode("local_fallback");
        await runNonAiUpscale(messages.webgpu.upscaleFallbackToNonAiNotice);
      }
      return;
    }

    if (operation === "inpaint" && effectiveExecutionMode === "local_webgpu") {
      revokeLocalPatch();
      const exported = await stageRef.current?.exportMask();
      if (!exported) {
        setErrorText(messages.errors["errors.job.emptyInpaintMask"]);
        return;
      }
      const spec = LOCAL_LAMA_INPAINT_MODEL;
      const localJobId = `local-inpaint-${crypto.randomUUID()}`;
      setJob({
        jobId: localJobId,
        status: "started",
        stage: modelCacheByOp.inpaint.cached
          ? "local_preprocess"
          : messages.webgpu.stageDownloading,
        percent: 5,
        ledgerState: "committed",
        result: null,
        errorKey: null,
        reconnecting: false,
        resumed: false,
      });

      const modelBytes = await handleDownloadLocalModel(spec);
      if (!modelBytes) {
        setWebgpuDegradedByOp((prev) => ({ ...prev, inpaint: true }));
        setExecutionPref("server");
        if (isFreeTierPaused) {
          setJob(null);
          setErrorText(messages.webgpu.fallbackBlockedByPause);
          return;
        }
        setNotice(messages.webgpu.inpaintFallbackNotice);
        try {
          await runServerJob();
        } catch (serverErr) {
          setJob(null);
          if (serverErr instanceof ApiError && serverErr.code === "CLOUD_WORKER_OFFLINE") {
            setCloudWorkerOfflineDetected(true);
          }
          setErrorText(
            serverErr instanceof ApiError
              ? errorMessageForOperation(serverErr.messageKey, operation)
              : messages.errors.network,
          );
        }
        return;
      }

      if (!runnerRef.current) {
        runnerRef.current = new LocalWebGpuRunner();
      }
      try {
        let sourceBlob: Blob | null = localFile;
        if (!sourceBlob && !isLocalAsset(asset)) {
          const res = await fetch(getAssetUrl(asset.assetId), { credentials: "include" });
          if (res.ok) sourceBlob = await res.blob();
        }
        if (!sourceBlob) {
          setJob(null);
          setErrorText(messages.errors["errors.upload.missingFile"]);
          return;
        }
        const output = await runnerRef.current.runInpaint(
          sourceBlob,
          exported.blob,
          exported.roi,
          spec,
          modelBytes,
          (stage, percent) => {
            setJob((prev) => (prev ? { ...prev, status: "progress", stage, percent } : prev));
          },
        );
        setWarmedModelId(spec.id);
        localPatchUrlRef.current = output.patchUrl;
        setLocalPatchBlob(output.patchBlob);
        setLocalPatchUrl(output.patchUrl);

        const localResult: JobResult = {
          layerType: "patch",
          assetId: "local:patch",
          offset: { x: output.offsetX, y: output.offsetY },
          boundingBox: { width: output.width, height: output.height },
          provenance: {
            model: spec.id,
            modelVersion: spec.version,
            executionMode: "local_webgpu",
          },
        };
        setActiveResult(localResult);
        saveActiveResult(null);
        setJob({
          jobId: localJobId,
          status: "completed",
          stage: messages.webgpu.inpaintStageDone,
          percent: 100,
          ledgerState: "committed",
          result: localResult,
          errorKey: null,
          reconnecting: false,
          resumed: false,
        });
      } catch (err) {
        logWebGpuDevDiagnostic(err);
        runnerRef.current?.dispose();
        setWarmedModelId(null);
        setWebgpuDegradedByOp((prev) => ({ ...prev, inpaint: true }));
        setExecutionPref("server");
        if (isFreeTierPaused) {
          setJob(null);
          setErrorText(messages.webgpu.fallbackBlockedByPause);
          return;
        }
        setNotice(messages.webgpu.inpaintFallbackNotice);
        try {
          await runServerJob();
        } catch (serverErr) {
          setJob(null);
          if (serverErr instanceof ApiError && serverErr.code === "CLOUD_WORKER_OFFLINE") {
            setCloudWorkerOfflineDetected(true);
          }
          setErrorText(
            serverErr instanceof ApiError
              ? errorMessageForOperation(serverErr.messageKey, operation)
              : err instanceof LocalInferenceError
                ? messages.errors["errors.webgpu.inferenceFailed"]
                : messages.errors.network,
          );
        }
      }
      return;
    }

    if (effectiveExecutionMode === "local_webgpu" && localFile) {
      revokeLocalMask();
      const localJobId = `local-${crypto.randomUUID()}`;
      setJob({
        jobId: localJobId,
        status: "started",
        stage: modelCacheByOp.remove_bg.cached
          ? "local_preprocess"
          : messages.webgpu.stageDownloading,
        percent: 5,
        ledgerState: "committed",
        result: null,
        errorKey: null,
        reconnecting: false,
        resumed: false,
      });

      const modelBytes = await handleDownloadLocalModel(LOCAL_BIREFNET_LITE_MODEL);
      if (!modelBytes) {
        setJob(null);
        return;
      }

      if (!runnerRef.current) {
        runnerRef.current = new LocalWebGpuRunner();
      }
      try {
        const output = await runnerRef.current.runRemoveBg(
          localFile,
          LOCAL_BIREFNET_LITE_MODEL,
          modelBytes,
          (stage, percent) => {
            setJob((prev) =>
              prev ? { ...prev, status: "progress", stage, percent } : prev,
            );
          },
        );
        setWarmedModelId(LOCAL_BIREFNET_LITE_MODEL.id);
        localMaskUrlRef.current = output.maskUrl;
        setLocalMaskBlob(output.maskBlob);
        setLocalMaskUrl(output.maskUrl);

        const localResult: JobResult = {
          layerType: "mask",
          assetId: "local:mask",
          offset: { x: 0, y: 0 },
          boundingBox: { width: output.width, height: output.height },
          provenance: {
            model: LOCAL_BIREFNET_LITE_MODEL.id,
            modelVersion: LOCAL_BIREFNET_LITE_MODEL.version,
            executionMode: "local_webgpu",
          },
        };
        setActiveResult(localResult);
        saveActiveResult(null);
        setJob({
          jobId: localJobId,
          status: "completed",
          stage: messages.webgpu.stageLocalDone,
          percent: 100,
          ledgerState: "committed",
          result: localResult,
          errorKey: null,
          reconnecting: false,
          resumed: false,
        });
        return;
      } catch (err) {
        logWebGpuDevDiagnostic(err);
        // Fallback direto para Nuvem · GPU (sem cair para WASM CPU lento).
        runnerRef.current?.dispose();
        setWarmedModelId(null);
        setWebgpuDegradedByOp((prev) => ({ ...prev, remove_bg: true }));
        setExecutionPref("server");

        if (isFreeTierPaused) {
          setJob(null);
          setErrorText(messages.webgpu.fallbackBlockedByPause);
          return;
        }
        setNotice(messages.webgpu.fallbackNotice);
        try {
          await runServerJob();
        } catch (serverErr) {
          setJob(null);
          if (serverErr instanceof ApiError && serverErr.code === "CLOUD_WORKER_OFFLINE") {
            setCloudWorkerOfflineDetected(true);
          }
          setErrorText(
            serverErr instanceof ApiError
              ? errorMessageForOperation(serverErr.messageKey, operation)
              : err instanceof LocalInferenceError
                ? messages.errors["errors.webgpu.inferenceFailed"]
                : messages.errors.network,
          );
        }
        return;
      }
    }

    try {
      await runServerJob();
    } catch (err) {
      if (err instanceof ApiError && err.code === "CLOUD_WORKER_OFFLINE") {
        setCloudWorkerOfflineDetected(true);
      }
      setErrorText(
        err instanceof ApiError
          ? errorMessageForOperation(err.messageKey, operation)
          : messages.errors.network,
      );
    }
  };

  const handleCancelJob = async () => {
    if (!job || isTerminal(job.status) || job.jobId.startsWith("local-")) return;
    try {
      const updated = await cancelJob(job.jobId);
      unsubscribeRef.current?.();
      saveActiveJobId(null);
      setJob({
        jobId: updated.jobId,
        status: updated.status,
        stage: updated.stage,
        percent: updated.percent,
        ledgerState: updated.ledgerState,
        result: updated.result,
        errorKey: updated.errorCode,
        reconnecting: false,
        resumed: false,
      });
      void refreshEntitlements();
    } catch (err) {
      setErrorText(
        err instanceof ApiError ? errorMessageFromKey(err.messageKey) : messages.errors.network,
      );
    }
  };

  const allowedScaleFactors = entitlements?.limits.allowedUpscaleFactors ?? [2, 4];
  const maxUpscaleMp = entitlements?.limits.maxUpscaleOutputMegapixels ?? 16;
  const upscaleEstimate =
    asset && operation === "upscale"
      ? estimateUpscaleOutput(asset.width, asset.height, scaleFactor, maxUpscaleMp)
      : null;

  const isLocalUpscaleSelected = operation === "upscale" && upscaleMode === "local_fallback";
  const canRun =
    Boolean(asset) &&
    !uploading &&
    !modelDownloading &&
    (effectiveExecutionMode === "local_webgpu" || isLocalUpscaleSelected || !isFreeTierPaused) &&
    (operation !== "inpaint" || (ownershipAttestation && maskState.hasMask)) &&
    (operation !== "upscale" || !upscaleEstimate?.exceedsTier) &&
    (!job || isTerminal(job.status));

  const stageResultUrl = activeResult
    ? activeResult.assetId === "local:mask"
      ? localMaskUrl
      : activeResult.assetId === "local:raster"
        ? localRasterProxyUrl ?? localRasterUrl
        : activeResult.assetId === "local:patch"
          ? localPatchUrl
          : activeResult.layerType === "mask" || activeResult.layerType === "patch"
            ? getAssetUrl(activeResult.assetId)
            : activeResult.layerType === "raster"
              ? getAssetProxyUrl(activeResult.assetId, 1600)
              : null
    : null;
  const stageResultKind =
    activeResult &&
    (activeResult.layerType === "mask" ||
      activeResult.layerType === "raster" ||
      activeResult.layerType === "patch")
      ? activeResult.layerType
      : null;
  const stagePatchPlacement =
    asset && activeResult && activeResult.layerType === "patch"
      ? {
          offsetX: activeResult.offset.x,
          offsetY: activeResult.offset.y,
          width: activeResult.boundingBox.width,
          height: activeResult.boundingBox.height,
          originalWidth: asset.width,
          originalHeight: asset.height,
        }
      : null;
  const isLocalResult = activeResult?.provenance.executionMode === "local_webgpu";

  return (
    <div className="min-h-screen flex flex-col">
      <header
        className="flex flex-wrap items-center justify-between gap-3 border-b px-4 py-3"
        style={{
          backgroundColor: "var(--bg-surface)",
          borderColor: "var(--border-subtle)",
        }}
      >
        <div className="flex items-center gap-3">
          <span className="text-sm font-semibold tracking-tight">{messages.app.shortBrand}</span>
          <span
            className="rounded border px-2 py-0.5 font-mono text-[11px]"
            style={{
              borderColor: "var(--border-strong)",
              color: "var(--text-secondary)",
            }}
          >
            {messages.app.phaseBadge}
          </span>
        </div>

        <div className="flex flex-wrap items-center gap-3 text-xs">
          {entitlements ? (
            <div className="flex items-center gap-3 font-mono" style={{ color: "var(--text-secondary)" }}>
              <span>
                {messages.entitlements.tierLabel}:{" "}
                <strong style={{ color: "var(--text-primary)" }}>{entitlements.tier}</strong>
              </span>
              <span>
                {messages.entitlements.quotaLabel}:{" "}
                <strong style={{ color: "var(--text-primary)" }}>
                  {entitlements.quota.remaining}/{entitlements.quota.limit}
                </strong>
              </span>
              <span className="hidden sm:inline">
                {messages.entitlements.laneLabel}:{" "}
                <strong style={{ color: "var(--text-primary)" }}>{entitlements.queueLane}</strong>
              </span>
            </div>
          ) : (
            <span style={{ color: "var(--status-warn)" }}>{messages.entitlements.unavailable}</span>
          )}

          <button
            type="button"
            onClick={() => setBillingOpen(true)}
            className="rounded border px-2.5 py-1 text-xs font-medium"
            style={{
              borderColor: "var(--border-strong)",
              backgroundColor: "var(--bg-surface)",
              color: "var(--text-primary)",
            }}
          >
            {messages.billing.openButton}
          </button>

          <button
            type="button"
            onClick={() => setTheme((prev) => (prev === "dark" ? "light" : "dark"))}
            className="rounded border px-2.5 py-1 text-xs font-medium"
            style={{
              borderColor: "var(--border-strong)",
              backgroundColor: "var(--bg-elevated)",
              color: "var(--text-primary)",
            }}
          >
            {theme === "dark" ? messages.app.themeToLight : messages.app.themeToDark}
          </button>
        </div>
      </header>

      {isFreeTierPaused && (
        <div
          role="status"
          className="flex flex-wrap items-center justify-between gap-2 border-b px-4 py-2 text-xs"
          style={{
            borderColor: "var(--status-warn)",
            backgroundColor: "var(--bg-elevated)",
            color: "var(--status-warn)",
          }}
        >
          <span>
            {messages.billing.freeTierPausedBanner}{" "}
            {canUseLocalWebGpu ? messages.billing.freeTierPausedLocalHint : ""}
          </span>
          <button
            type="button"
            onClick={() => setBillingOpen(true)}
            className="rounded border px-2.5 py-1 text-xs font-semibold"
            style={{
              borderColor: "var(--status-warn)",
              color: "var(--status-warn)",
            }}
          >
            {messages.billing.freeTierPausedCta}
          </button>
        </div>
      )}

      <main className="mx-auto flex w-full max-w-7xl flex-1 flex-col gap-4 p-4 lg:flex-row">
        <aside className="flex w-full flex-col gap-4 lg:w-80 lg:shrink-0">
          <section
            className="rounded-md border p-4"
            style={{
              backgroundColor: "var(--bg-surface)",
              borderColor: "var(--border-subtle)",
            }}
          >
            <h2 className="text-xs font-semibold uppercase tracking-wider" style={{ color: "var(--text-secondary)" }}>
              {messages.upload.sectionTitle}
            </h2>
            <p className="mt-2 text-xs" style={{ color: "var(--text-secondary)" }}>
              {messages.upload.dropLabel}
            </p>
            <input
              ref={fileInputRef}
              type="file"
              accept="image/png,image/jpeg,image/webp"
              className="hidden"
              onChange={(e) => {
                const selected = e.target.files?.[0];
                e.currentTarget.value = "";
                void handleFileSelected(selected);
              }}
            />
            <div className="mt-3 flex gap-2">
              <button
                type="button"
                disabled={uploading}
                onClick={() => fileInputRef.current?.click()}
                className="flex-1 rounded px-3 py-2 text-xs font-semibold disabled:opacity-50"
                style={{
                  backgroundColor: "var(--accent-bg)",
                  color: "var(--accent-fg)",
                }}
              >
                {uploading ? messages.upload.uploading : messages.upload.selectButton}
              </button>
              {asset && (
                <button
                  type="button"
                  disabled={discarding}
                  onClick={() => void handleDiscard()}
                  className="rounded border px-3 py-2 text-xs font-medium disabled:opacity-50"
                  style={{
                    borderColor: "var(--border-strong)",
                    color: "var(--text-primary)",
                  }}
                >
                  {discarding ? messages.upload.discarding : messages.upload.discardButton}
                </button>
              )}
            </div>
            {asset && (
              <div className="mt-3 grid grid-cols-2 gap-2 font-mono text-[11px]" style={{ color: "var(--text-secondary)" }}>
                <span>
                  {messages.upload.dimensionsLabel}: {asset.width}×{asset.height}
                </span>
                <span>
                  {messages.upload.proxyLabel}: {asset.proxyWidth}×{asset.proxyHeight}
                </span>
              </div>
            )}
            <p className="mt-3 text-[11px]" style={{ color: isLocalAsset(asset) ? "var(--status-ok)" : "var(--text-secondary)" }}>
              {isLocalAsset(asset)
                ? messages.webgpu.privacyLocalBadge
                : messages.upload.privacyNote}
            </p>
          </section>

          <section
            className="rounded-md border p-4"
            style={{
              backgroundColor: "var(--bg-surface)",
              borderColor: "var(--border-subtle)",
            }}
          >
            <h2 className="text-xs font-semibold uppercase tracking-wider" style={{ color: "var(--text-secondary)" }}>
              {messages.operations.sectionTitle}
            </h2>

            <div className="mt-3 flex flex-col gap-2 text-xs">
              {(["remove_bg", "upscale", "inpaint"] as const).map((op) => {
                const label =
                  op === "remove_bg"
                    ? messages.operations.removeBg
                    : op === "upscale"
                      ? messages.operations.upscale
                      : messages.operations.inpaint;
                return (
                  <label
                    key={op}
                    className="flex cursor-pointer items-center gap-2 rounded border px-3 py-2"
                    style={{
                      borderColor: operation === op ? "var(--text-primary)" : "var(--border-subtle)",
                      backgroundColor: operation === op ? "var(--bg-elevated)" : "transparent",
                    }}
                  >
                    <input
                      type="radio"
                      name="operation"
                      checked={operation === op}
                      onChange={() => setOperation(op)}
                    />
                    <span>{label}</span>
                  </label>
                );
              })}
            </div>

            {(operation === "remove_bg" || operation === "inpaint") && canUseLocalWebGpu && (
              <div
                className="mt-3 flex flex-col gap-2 rounded border p-2.5 text-[11px]"
                style={{
                  borderColor: "var(--border-subtle)",
                  backgroundColor: "var(--bg-elevated)",
                }}
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="font-semibold uppercase tracking-wider" style={{ color: "var(--text-secondary)" }}>
                    {messages.webgpu.sectionTitle}
                  </span>
                  <span className="font-mono text-[10px]" style={{ color: "var(--text-secondary)" }}>
                    {activeLocalModel.displayName} ({activeLocalModel.license})
                  </span>
                </div>
                <div
                  className="grid grid-cols-2 overflow-hidden rounded border"
                  style={{ borderColor: "var(--border-strong)" }}
                >
                  {(["server", "local_webgpu"] as const).map((mode) => {
                    const active = executionPref === mode;
                    return (
                      <button
                        key={mode}
                        type="button"
                        onClick={() => {
                          setExecutionPref(mode);
                          setErrorText(null);
                        }}
                        className="px-2 py-1.5 text-[11px] font-medium"
                        style={{
                          backgroundColor: active ? "var(--accent-bg)" : "var(--bg-surface)",
                          color: active ? "var(--accent-fg)" : "var(--text-primary)",
                        }}
                      >
                        {mode === "local_webgpu"
                          ? messages.webgpu.localMode
                          : messages.webgpu.cloudMode}
                      </button>
                    );
                  })}
                </div>

                {executionPref === "local_webgpu" && (
                  <div className="flex flex-col gap-1.5">
                    {modelDownloading ? (
                      <>
                        <div className="flex justify-between font-mono">
                          <span>{messages.webgpu.cacheDownloading}</span>
                          <span>{modelDownloadPercent}%</span>
                        </div>
                        <div
                          className="h-1.5 w-full overflow-hidden rounded"
                          style={{ backgroundColor: "var(--bg-surface)" }}
                        >
                          <div
                            className="h-full transition-all"
                            style={{
                              width: `${modelDownloadPercent}%`,
                              backgroundColor: "var(--text-primary)",
                            }}
                          />
                        </div>
                      </>
                    ) : activeModelCacheInfo.cached ? (
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-mono" style={{ color: "var(--status-ok)" }}>
                          {messages.webgpu.cacheReady} ({formatBytesMb(activeModelCacheInfo.sizeBytes)})
                        </span>
                        <button
                          type="button"
                          disabled={clearingCache}
                          onClick={() => void handleClearModelCache(activeLocalModel)}
                          className="rounded border px-2 py-0.5 text-[10px] disabled:opacity-50"
                          style={{
                            borderColor: "var(--border-strong)",
                            color: "var(--text-primary)",
                          }}
                        >
                          {clearingCache
                            ? messages.webgpu.clearingCache
                            : messages.webgpu.clearCacheButton}
                        </button>
                      </div>
                    ) : (
                      <>
                        <p style={{ color: "var(--text-secondary)" }}>
                          {messages.webgpu.cacheNotDownloaded} (~
                          {formatBytesMb(activeLocalModel.sizeBytes)}).{" "}
                          {messages.webgpu.optInHint}
                        </p>
                        <button
                          type="button"
                          onClick={() => void handleDownloadLocalModel(activeLocalModel)}
                          className="rounded border px-2.5 py-1 text-[11px] font-medium"
                          style={{
                            borderColor: "var(--border-strong)",
                            backgroundColor: "var(--bg-surface)",
                            color: "var(--text-primary)",
                          }}
                        >
                          {messages.webgpu.downloadButton} (
                          {formatBytesMb(activeLocalModel.sizeBytes)})
                        </button>
                      </>
                    )}
                    {warmedModelId !== activeLocalModel.id && (
                      <p style={{ color: "var(--text-secondary)" }}>
                        {messages.webgpu.coldStartHint}
                      </p>
                    )}
                  </div>
                )}
              </div>
            )}

            {operation === "upscale" && (
              <div className="mt-3 flex flex-col gap-2 text-xs">
                <div
                  className="flex flex-col gap-2 rounded border p-2.5 text-[11px]"
                  style={{
                    borderColor: "var(--border-subtle)",
                    backgroundColor: "var(--bg-elevated)",
                  }}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span
                      className="font-semibold uppercase tracking-wider"
                      style={{ color: "var(--text-secondary)" }}
                    >
                      {messages.upscaleLocal.modeSectionTitle}
                    </span>
                    {upscaleMode === "local_webgpu" && (
                      <span className="font-mono text-[10px]" style={{ color: "var(--text-secondary)" }}>
                        {LOCAL_REALESRGAN_X4_MODEL.displayName} ({LOCAL_REALESRGAN_X4_MODEL.license})
                      </span>
                    )}
                  </div>
                  <div
                    className={`grid overflow-hidden rounded border ${canUseLocalWebGpu ? "grid-cols-3" : "grid-cols-2"}`}
                    style={{ borderColor: "var(--border-strong)" }}
                  >
                    {(
                      canUseLocalWebGpu
                        ? (["server", "local_webgpu", "local_fallback"] as const)
                        : (["server", "local_fallback"] as const)
                    ).map((mode) => {
                      const active = upscaleMode === mode;
                      const label =
                        mode === "local_webgpu"
                          ? messages.upscaleLocal.webgpuMode
                          : mode === "local_fallback"
                            ? messages.upscaleLocal.localMode
                            : messages.upscaleLocal.cloudMode;
                      return (
                        <button
                          key={mode}
                          type="button"
                          onClick={() => {
                            setUpscaleMode(mode);
                            setErrorText(null);
                          }}
                          className="px-2 py-1.5 text-[11px] font-medium"
                          style={{
                            backgroundColor: active ? "var(--accent-bg)" : "var(--bg-surface)",
                            color: active ? "var(--accent-fg)" : "var(--text-primary)",
                          }}
                        >
                          {label}
                        </button>
                      );
                    })}
                  </div>
                  {upscaleMode === "local_webgpu" && (
                    <div className="flex flex-col gap-1.5">
                      {modelDownloading ? (
                        <>
                          <div className="flex justify-between font-mono">
                            <span>{messages.webgpu.cacheDownloading}</span>
                            <span>{modelDownloadPercent}%</span>
                          </div>
                          <div
                            className="h-1.5 w-full overflow-hidden rounded"
                            style={{ backgroundColor: "var(--bg-surface)" }}
                          >
                            <div
                              className="h-full transition-all"
                              style={{
                                width: `${modelDownloadPercent}%`,
                                backgroundColor: "var(--text-primary)",
                              }}
                            />
                          </div>
                        </>
                      ) : modelCacheByOp.upscale.cached ? (
                        <div className="flex items-center justify-between gap-2">
                          <span className="font-mono" style={{ color: "var(--status-ok)" }}>
                            {messages.webgpu.cacheReady} (
                            {formatBytesMb(modelCacheByOp.upscale.sizeBytes)})
                          </span>
                          <button
                            type="button"
                            disabled={clearingCache}
                            onClick={() => void handleClearModelCache(LOCAL_REALESRGAN_X4_MODEL)}
                            className="rounded border px-2 py-0.5 text-[10px] disabled:opacity-50"
                            style={{
                              borderColor: "var(--border-strong)",
                              color: "var(--text-primary)",
                            }}
                          >
                            {clearingCache
                              ? messages.webgpu.clearingCache
                              : messages.webgpu.clearCacheButton}
                          </button>
                        </div>
                      ) : (
                        <>
                          <p style={{ color: "var(--text-secondary)" }}>
                            {messages.webgpu.cacheNotDownloaded} (~
                            {formatBytesMb(LOCAL_REALESRGAN_X4_MODEL.sizeBytes)}).{" "}
                            {messages.webgpu.optInHint}
                          </p>
                          <button
                            type="button"
                            onClick={() => void handleDownloadLocalModel(LOCAL_REALESRGAN_X4_MODEL)}
                            className="rounded border px-2.5 py-1 text-[11px] font-medium"
                            style={{
                              borderColor: "var(--border-strong)",
                              backgroundColor: "var(--bg-surface)",
                              color: "var(--text-primary)",
                            }}
                          >
                            {messages.webgpu.downloadButton} (
                            {formatBytesMb(LOCAL_REALESRGAN_X4_MODEL.sizeBytes)})
                          </button>
                        </>
                      )}
                      {warmedModelId !== LOCAL_REALESRGAN_X4_MODEL.id && (
                        <p style={{ color: "var(--text-secondary)" }}>
                          {messages.webgpu.coldStartHint}
                        </p>
                      )}
                    </div>
                  )}
                  {upscaleMode === "local_fallback" ? (
                    <>
                      <p style={{ color: "var(--text-secondary)" }}>
                        {messages.upscaleLocal.localHint}
                      </p>
                      <label className="flex items-center gap-2">
                        <input
                          type="checkbox"
                          checked={upscaleSharpen}
                          onChange={(e) => setUpscaleSharpen(e.target.checked)}
                        />
                        <span>{messages.upscaleLocal.sharpenLabel}</span>
                      </label>
                    </>
                  ) : (
                    upscaleMode === "server" &&
                    cloudWorkerOfflineDetected && (
                      <button
                        type="button"
                        onClick={() => {
                          setUpscaleMode("local_fallback");
                          setErrorText(null);
                        }}
                        className="rounded border px-2.5 py-1.5 text-[11px] font-semibold"
                        style={{
                          borderColor: "var(--status-warn)",
                          color: "var(--status-warn)",
                          backgroundColor: "var(--bg-surface)",
                        }}
                      >
                        {messages.upscaleLocal.switchToLocalButton}
                      </button>
                    )
                  )}
                </div>

                <div className="flex items-center justify-between">
                  <span style={{ color: "var(--text-secondary)" }}>{messages.operations.scaleLabel}</span>
                  <select
                    value={scaleFactor}
                    onChange={(e) => setScaleFactor(Number(e.target.value) === 4 ? 4 : 2)}
                    className="rounded border px-2 py-1 text-xs font-mono"
                    style={{
                      borderColor: "var(--border-strong)",
                      backgroundColor: "var(--bg-elevated)",
                      color: "var(--text-primary)",
                    }}
                  >
                    {allowedScaleFactors.map((f) => (
                      <option key={f} value={f}>
                        {f}x
                      </option>
                    ))}
                  </select>
                </div>
                {upscaleEstimate && (
                  <p
                    className="font-mono text-[11px]"
                    style={{
                      color: upscaleEstimate.exceedsTier
                        ? "var(--status-error)"
                        : "var(--text-secondary)",
                    }}
                  >
                    {messages.operations.upscaleEstimate}: {upscaleEstimate.outWidth}×
                    {upscaleEstimate.outHeight} ({upscaleEstimate.megapixels.toFixed(1)} MP /{" "}
                    {maxUpscaleMp} MP)
                    {upscaleEstimate.exceedsTier
                      ? ` — ${messages.operations.upscaleExceedsTierHint}`
                      : ""}
                  </p>
                )}
              </div>
            )}

            {operation === "inpaint" && (
              <div className="mt-3 flex flex-col gap-2">
                <p className="text-[11px]" style={{ color: "var(--text-secondary)" }}>
                  {messages.mask.hint}
                </p>
                <label className="flex items-start gap-2 rounded border p-2.5 text-[11px]" style={{ borderColor: "var(--border-strong)" }}>
                  <input
                    type="checkbox"
                    checked={ownershipAttestation}
                    onChange={(e) => setOwnershipAttestation(e.target.checked)}
                    className="mt-0.5"
                  />
                  <span>
                    {messages.operations.ownershipLabel}{" "}
                    <strong style={{ color: "var(--text-secondary)" }}>{messages.operations.ownershipHint}</strong>
                  </span>
                </label>
              </div>
            )}

            {effectiveExecutionMode === "server" && !isLocalUpscaleSelected && (
              <label className="mt-3 flex items-center gap-2 text-[11px]" style={{ color: "var(--text-secondary)" }}>
                <input
                  type="checkbox"
                  checked={simulateFailure}
                  onChange={(e) => setSimulateFailure(e.target.checked)}
                />
                <span>{messages.operations.simulateFailure}</span>
              </label>
            )}

            <div className="mt-4 flex flex-col gap-2">
              <button
                type="button"
                disabled={!canRun}
                onClick={() => void handleRunJob()}
                className="w-full rounded px-3 py-2 text-xs font-semibold disabled:opacity-40"
                style={{
                  backgroundColor: "var(--accent-bg)",
                  color: "var(--accent-fg)",
                }}
              >
                {messages.operations.runButton}
              </button>
              {job && !isTerminal(job.status) && !job.jobId.startsWith("local-") && (
                <button
                  type="button"
                  onClick={() => void handleCancelJob()}
                  className="w-full rounded border px-3 py-2 text-xs font-medium"
                  style={{
                    borderColor: "var(--status-warn)",
                    color: "var(--status-warn)",
                  }}
                >
                  {messages.operations.cancelButton}
                </button>
              )}
            </div>
          </section>

          <section
            className="rounded-md border p-4 text-xs"
            style={{
              backgroundColor: "var(--bg-surface)",
              borderColor: "var(--border-subtle)",
            }}
          >
            <h2 className="text-xs font-semibold uppercase tracking-wider" style={{ color: "var(--text-secondary)" }}>
              {messages.job.sectionTitle}
            </h2>
            {!job ? (
              <p className="mt-2" style={{ color: "var(--text-secondary)" }}>
                {messages.job.idle}
              </p>
            ) : (
              <div className="mt-2 flex flex-col gap-2">
                {job.resumed && (
                  <p className="text-[11px]" style={{ color: "var(--status-ok)" }}>
                    {messages.job.resumedFromStorage}
                  </p>
                )}
                {job.reconnecting && (
                  <p className="text-[11px]" style={{ color: "var(--status-warn)" }}>
                    {messages.job.reconnecting}
                  </p>
                )}
                <div className="flex justify-between font-mono text-[11px]">
                  <span style={{ color: "var(--text-secondary)" }}>{messages.job.statusLabel}</span>
                  <span>{messages.job.states[job.status]}</span>
                </div>
                <div className="flex justify-between font-mono text-[11px]">
                  <span style={{ color: "var(--text-secondary)" }}>{messages.job.stageLabel}</span>
                  <span>{job.stage}</span>
                </div>
                <div className="flex justify-between font-mono text-[11px]">
                  <span style={{ color: "var(--text-secondary)" }}>{messages.job.ledgerLabel}</span>
                  <span>
                    {job.jobId.startsWith("local-")
                      ? messages.webgpu.localMode
                      : messages.job.ledgerStates[job.ledgerState]}
                  </span>
                </div>
                <div className="h-2 w-full overflow-hidden rounded" style={{ backgroundColor: "var(--bg-elevated)" }}>
                  <div
                    className="h-full transition-all"
                    style={{
                      width: `${job.percent}%`,
                      backgroundColor:
                        job.status === "failed"
                          ? "var(--status-error)"
                          : job.status === "completed"
                            ? "var(--status-ok)"
                            : "var(--text-primary)",
                    }}
                  />
                </div>
                {job.result && (
                  <div className="mt-1 flex flex-col gap-2 rounded border p-2 font-mono text-[11px]" style={{ borderColor: "var(--border-subtle)" }}>
                    <p>{messages.job.resultSummary}: {job.result.layerType}</p>
                    <p style={{ color: "var(--text-secondary)" }}>
                      {messages.job.modelLabel}: {job.result.provenance.model} ({job.result.provenance.executionMode})
                    </p>
                    <p style={{ color: "var(--text-secondary)" }}>
                      {job.result.boundingBox.width}×{job.result.boundingBox.height} @ ({job.result.offset.x}, {job.result.offset.y})
                    </p>
                    {asset && job.result.layerType === "patch" && (
                      <div className="mt-1 flex flex-col gap-1.5 font-sans">
                        {job.result.assetId === "local:patch" && localPatchBlob ? (
                          <button
                            type="button"
                            disabled={localExportBusy}
                            onClick={() => void handleLocalPatchDownload()}
                            className="rounded px-2.5 py-1.5 text-center text-xs font-semibold disabled:opacity-50"
                            style={{
                              backgroundColor: "var(--accent-bg)",
                              color: "var(--accent-fg)",
                            }}
                          >
                            {messages.job.downloadCleaned}
                          </button>
                        ) : (
                          <a
                            href={getPatchCompositeExportUrl(
                              asset.assetId,
                              job.result.assetId,
                              job.result.offset.x,
                              job.result.offset.y,
                            )}
                            download="gdet-cleaned.png"
                            className="rounded px-2.5 py-1.5 text-center text-xs font-semibold"
                            style={{
                              backgroundColor: "var(--accent-bg)",
                              color: "var(--accent-fg)",
                            }}
                          >
                            {messages.job.downloadCleaned}
                          </a>
                        )}
                      </div>
                    )}
                    {asset && job.result.layerType === "raster" && (
                      <div className="mt-1 flex flex-col gap-1.5 font-sans">
                        {job.result.assetId === "local:raster" && localRasterBlob ? (
                          <>
                            {job.result.provenance.model === LOCAL_UPSCALE_MODEL_ID && (
                              <span
                                className="w-fit rounded border px-1.5 py-0.5 font-mono text-[10px]"
                                style={{
                                  borderColor: "var(--status-warn)",
                                  color: "var(--status-warn)",
                                }}
                              >
                                {messages.upscaleLocal.localBadge}
                              </span>
                            )}
                            <button
                              type="button"
                              onClick={() =>
                                triggerBlobDownload(localRasterBlob, "gdet-upscaled.png")
                              }
                              className="rounded px-2.5 py-1.5 text-center text-xs font-semibold"
                              style={{
                                backgroundColor: "var(--accent-bg)",
                                color: "var(--accent-fg)",
                              }}
                            >
                              {messages.job.downloadUpscaled}
                            </button>
                          </>
                        ) : (
                          <a
                            href={getAssetDownloadUrl(job.result.assetId)}
                            download="gdet-upscaled.png"
                            className="rounded px-2.5 py-1.5 text-center text-xs font-semibold"
                            style={{
                              backgroundColor: "var(--accent-bg)",
                              color: "var(--accent-fg)",
                            }}
                          >
                            {messages.job.downloadUpscaled}
                          </a>
                        )}
                      </div>
                    )}
                    {asset && job.result.layerType === "mask" && isLocalResult && localMaskUrl && (
                      <div className="mt-1 flex flex-col gap-1.5 font-sans">
                        {refineState.isDirty && (
                          <span
                            className="w-fit rounded border px-1.5 py-0.5 font-mono text-[10px]"
                            style={{
                              borderColor: "var(--status-ok)",
                              color: "var(--status-ok)",
                            }}
                          >
                            {messages.refine.refinedBadge}
                          </span>
                        )}
                        <button
                          type="button"
                          onClick={() => setRefineMode((prev) => !prev)}
                          className="rounded border px-2.5 py-1.5 text-center text-xs font-medium"
                          style={{
                            borderColor: refineMode ? "var(--accent-bg)" : "var(--border-strong)",
                            color: "var(--text-primary)",
                            backgroundColor: "var(--bg-elevated)",
                          }}
                        >
                          {refineMode ? messages.refine.doneButton : messages.refine.openButton}
                        </button>
                        <button
                          type="button"
                          disabled={localExportBusy}
                          onClick={() => void handleLocalCutoutDownload()}
                          className="rounded px-2.5 py-1.5 text-center text-xs font-semibold disabled:opacity-50"
                          style={{
                            backgroundColor: "var(--accent-bg)",
                            color: "var(--accent-fg)",
                          }}
                        >
                          {messages.job.downloadCutout}
                        </button>
                        <button
                          type="button"
                          disabled={localExportBusy}
                          onClick={() => void handleRefinedMaskDownload()}
                          className="rounded border px-2.5 py-1.5 text-center text-xs font-medium disabled:opacity-50"
                          style={{
                            borderColor: "var(--border-strong)",
                            color: "var(--text-primary)",
                          }}
                        >
                          {messages.job.downloadMask}
                        </button>
                      </div>
                    )}
                    {asset && job.result.layerType === "mask" && !isLocalResult && (
                      <div className="mt-1 flex flex-col gap-1.5 font-sans">
                        {refineState.isDirty && (
                          <span
                            className="w-fit rounded border px-1.5 py-0.5 font-mono text-[10px]"
                            style={{
                              borderColor: "var(--status-ok)",
                              color: "var(--status-ok)",
                            }}
                          >
                            {messages.refine.refinedBadge}
                          </span>
                        )}
                        <button
                          type="button"
                          onClick={() => setRefineMode((prev) => !prev)}
                          className="rounded border px-2.5 py-1.5 text-center text-xs font-medium"
                          style={{
                            borderColor: refineMode ? "var(--accent-bg)" : "var(--border-strong)",
                            color: "var(--text-primary)",
                            backgroundColor: "var(--bg-elevated)",
                          }}
                        >
                          {refineMode ? messages.refine.doneButton : messages.refine.openButton}
                        </button>
                        {refineState.isDirty && localFile ? (
                          <button
                            type="button"
                            disabled={localExportBusy}
                            onClick={() => void handleLocalCutoutDownload()}
                            className="rounded px-2.5 py-1.5 text-center text-xs font-semibold disabled:opacity-50"
                            style={{
                              backgroundColor: "var(--accent-bg)",
                              color: "var(--accent-fg)",
                            }}
                          >
                            {messages.job.downloadCutout}
                          </button>
                        ) : (
                          <a
                            href={getTransparentExportUrl(asset.assetId, job.result.assetId)}
                            download="gdet-cutout.png"
                            className="rounded px-2.5 py-1.5 text-center text-xs font-semibold"
                            style={{
                              backgroundColor: "var(--accent-bg)",
                              color: "var(--accent-fg)",
                            }}
                          >
                            {messages.job.downloadCutout}
                          </a>
                        )}
                        {refineState.isDirty ? (
                          <button
                            type="button"
                            disabled={localExportBusy}
                            onClick={() => void handleRefinedMaskDownload()}
                            className="rounded border px-2.5 py-1.5 text-center text-xs font-medium disabled:opacity-50"
                            style={{
                              borderColor: "var(--border-strong)",
                              color: "var(--text-primary)",
                            }}
                          >
                            {messages.job.downloadMask}
                          </button>
                        ) : (
                          <a
                            href={getAssetUrl(job.result.assetId)}
                            download="gdet-alpha-mask.png"
                            className="rounded border px-2.5 py-1.5 text-center text-xs font-medium"
                            style={{
                              borderColor: "var(--border-strong)",
                              color: "var(--text-primary)",
                            }}
                          >
                            {messages.job.downloadMask}
                          </a>
                        )}
                      </div>
                    )}
                  </div>
                )}
              </div>
            )}
          </section>

          {notice && (
            <p className="rounded border px-3 py-2 text-xs" style={{ borderColor: "var(--status-ok)", color: "var(--status-ok)" }}>
              {notice}
            </p>
          )}
          {errorText && (
            <p className="rounded border px-3 py-2 text-xs" style={{ borderColor: "var(--status-error)", color: "var(--status-error)" }}>
              {errorText}
            </p>
          )}
        </aside>

        <CanvasStage
          ref={stageRef}
          proxyUrl={resolveAssetUrl(asset?.proxyUrl)}
          resultUrl={stageResultUrl}
          resultLayerKind={stageResultKind}
          patchPlacement={stagePatchPlacement}
          inpaintMode={operation === "inpaint"}
          refineMode={refineMode}
          onRefineModeChange={setRefineMode}
          onRefineStateChange={setRefineState}
          onMaskStateChange={setMaskState}
          onProxyError={handleProxyError}
        />
      </main>

      <BillingModal
        open={billingOpen}
        entitlements={entitlements}
        onClose={() => setBillingOpen(false)}
        onEntitlementsRefresh={refreshEntitlements}
      />
    </div>
  );
}
