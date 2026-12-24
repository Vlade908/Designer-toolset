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
  subscribeJobEvents,
  uploadAsset,
  uploadMaskBlob,
} from "./api/client";
import type { MaskHistoryState } from "./canvas/CanvasEngine";
import { BillingModal } from "./components/BillingModal";
import { CanvasStage, type CanvasStageHandle } from "./components/CanvasStage";
import { errorMessageFromKey, messages } from "./i18n";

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

export function App() {
  const [theme, setTheme] = useState<Theme>("dark");
  const [billingOpen, setBillingOpen] = useState(false);
  const [entitlements, setEntitlements] = useState<EntitlementsResponse | null>(null);
  const [asset, setAsset] = useState<AssetUploadResponse | null>(null);
  const [uploading, setUploading] = useState(false);
  const [discarding, setDiscarding] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [errorText, setErrorText] = useState<string | null>(null);

  const [operation, setOperation] = useState<Operation>("remove_bg");
  const [scaleFactor, setScaleFactor] = useState<2 | 4>(2);
  const [ownershipAttestation, setOwnershipAttestation] = useState(false);
  const [simulateFailure, setSimulateFailure] = useState(false);

  const [job, setJob] = useState<ActiveJobView | null>(null);
  const [activeResult, setActiveResult] = useState<JobResult | null>(null);
  const [maskState, setMaskState] = useState<MaskHistoryState>({
    hasMask: false,
    canUndo: false,
    canRedo: false,
  });
  const stageRef = useRef<CanvasStageHandle | null>(null);
  const unsubscribeRef = useRef<(() => void) | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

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
    };
  }, [attachSse, refreshEntitlements]);

  const handleFileSelected = async (file: File | undefined) => {
    if (!file) return;
    setErrorText(null);
    setNotice(null);
    setUploading(true);
    try {
      const uploaded = await uploadAsset(file);
      saveActiveAsset(uploaded);
      saveActiveResult(null);
      setActiveResult(null);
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
      await deleteAsset(asset.assetId);
      unsubscribeRef.current?.();
      saveActiveAsset(null);
      saveActiveResult(null);
      saveActiveJobId(null);
      setAsset(null);
      setActiveResult(null);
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
    saveActiveAsset(null);
    saveActiveResult(null);
    setActiveResult(null);
    setAsset(null);
  }, []);

  const handleRunJob = async () => {
    if (!asset) return;
    setErrorText(null);
    setNotice(null);
    try {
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
        executionMode: "auto",
        sourceAssetId: asset.assetId,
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
    } catch (err) {
      setErrorText(
        err instanceof ApiError ? errorMessageFromKey(err.messageKey) : messages.errors.network,
      );
    }
  };

  const handleCancelJob = async () => {
    if (!job || isTerminal(job.status)) return;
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

  const isFreeTierPaused = Boolean(
    entitlements?.features.freeTierPaused && entitlements.tier === "free",
  );

  const canRun =
    Boolean(asset) &&
    !uploading &&
    !isFreeTierPaused &&
    (operation !== "inpaint" || (ownershipAttestation && maskState.hasMask)) &&
    (operation !== "upscale" || !upscaleEstimate?.exceedsTier) &&
    (!job || isTerminal(job.status));

  const stageResultUrl = activeResult
    ? activeResult.layerType === "mask" || activeResult.layerType === "patch"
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

        <div className="flex items-center gap-3 text-xs">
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
          <span>{messages.billing.freeTierPausedBanner}</span>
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
              onChange={(e) => void handleFileSelected(e.target.files?.[0])}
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
            <p className="mt-3 text-[11px]" style={{ color: "var(--text-secondary)" }}>
              {messages.upload.privacyNote}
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

            {operation === "upscale" && (
              <div className="mt-3 flex flex-col gap-2 text-xs">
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

            <label className="mt-3 flex items-center gap-2 text-[11px]" style={{ color: "var(--text-secondary)" }}>
              <input
                type="checkbox"
                checked={simulateFailure}
                onChange={(e) => setSimulateFailure(e.target.checked)}
              />
              <span>{messages.operations.simulateFailure}</span>
            </label>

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
              {job && !isTerminal(job.status) && (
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
                  <span>{messages.job.ledgerStates[job.ledgerState]}</span>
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
                      {messages.job.modelLabel}: {job.result.provenance.model}
                    </p>
                    <p style={{ color: "var(--text-secondary)" }}>
                      {job.result.boundingBox.width}×{job.result.boundingBox.height} @ ({job.result.offset.x}, {job.result.offset.y})
                    </p>
                    {asset && job.result.layerType === "patch" && (
                      <div className="mt-1 flex flex-col gap-1.5 font-sans">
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
                      </div>
                    )}
                    {asset && job.result.layerType === "raster" && (
                      <div className="mt-1 flex flex-col gap-1.5 font-sans">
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
                      </div>
                    )}
                    {asset && job.result.layerType === "mask" && (
                      <div className="mt-1 flex flex-col gap-1.5 font-sans">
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
          proxyUrl={asset?.proxyUrl ?? null}
          resultUrl={stageResultUrl}
          resultLayerKind={stageResultKind}
          patchPlacement={stagePatchPlacement}
          inpaintMode={operation === "inpaint"}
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
