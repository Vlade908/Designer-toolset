import { type FormEvent, useCallback, useEffect, useRef, useState } from "react";
import {
  ApiError,
  canManageSubscription,
  createBillingCheckout,
  createBillingPortal,
  createSession,
  type EntitlementsResponse,
  fetchBillingPlans,
  fetchUsageHistory,
  formatPlanPrice,
  formatUploadLimitMb,
  generateIdempotencyKey,
  type PlanSummary,
  type TierName,
  type UsageHistoryItem,
} from "../api/client";
import { errorMessageFromKey, messages } from "../i18n";

type ModalTab = "plans" | "history";

const HISTORY_PAGE_SIZE = 10;

interface BillingModalProps {
  open: boolean;
  entitlements: EntitlementsResponse | null;
  onClose: () => void;
  onEntitlementsRefresh: () => Promise<void>;
}

function operationLabel(op: string): string {
  if (op === "remove_bg") return messages.operations.removeBg;
  if (op === "upscale") return messages.operations.upscale;
  if (op === "inpaint") return messages.operations.inpaint;
  return op;
}

function formatDateTime(iso: string): string {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return iso;
  return new Intl.DateTimeFormat("pt-BR", {
    day: "2-digit",
    month: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  }).format(new Date(ms));
}

export function BillingModal({
  open,
  entitlements,
  onClose,
  onEntitlementsRefresh,
}: BillingModalProps) {
  const closeButtonRef = useRef<HTMLButtonElement | null>(null);
  const checkoutAttemptRef = useRef<{ tier: "pro" | "studio"; key: string } | null>(null);

  const [tab, setTab] = useState<ModalTab>("plans");
  const [provider, setProvider] = useState<string>("mock");
  const [plans, setPlans] = useState<PlanSummary[]>([]);
  const [plansLoading, setPlansLoading] = useState(false);
  const [plansError, setPlansError] = useState<string | null>(null);

  const [historyItems, setHistoryItems] = useState<UsageHistoryItem[]>([]);
  const [historyOffset, setHistoryOffset] = useState(0);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [historyError, setHistoryError] = useState<string | null>(null);

  const [email, setEmail] = useState("");
  const [linkingEmail, setLinkingEmail] = useState(false);
  const [accountNotice, setAccountNotice] = useState<string | null>(null);
  const [accountError, setAccountError] = useState<string | null>(null);

  const [checkoutBusyTier, setCheckoutBusyTier] = useState<"pro" | "studio" | null>(null);
  const [portalBusy, setPortalBusy] = useState(false);
  const [billingError, setBillingError] = useState<string | null>(null);
  const [mockNotice, setMockNotice] = useState<{
    kind: "checkout" | "portal";
    sessionId?: string;
  } | null>(null);

  const loadPlans = useCallback(async () => {
    setPlansLoading(true);
    setPlansError(null);
    try {
      const data = await fetchBillingPlans();
      setProvider(data.provider);
      setPlans(data.plans);
    } catch (err) {
      setPlansError(
        err instanceof ApiError ? errorMessageFromKey(err.messageKey) : messages.errors.network,
      );
    } finally {
      setPlansLoading(false);
    }
  }, []);

  const loadHistory = useCallback(async (offset: number) => {
    setHistoryLoading(true);
    setHistoryError(null);
    try {
      const data = await fetchUsageHistory(HISTORY_PAGE_SIZE, offset);
      setHistoryItems(data.items);
      setHistoryOffset(data.offset);
    } catch (err) {
      setHistoryError(
        err instanceof ApiError ? errorMessageFromKey(err.messageKey) : messages.errors.network,
      );
    } finally {
      setHistoryLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!open) return;
    closeButtonRef.current?.focus();
    setBillingError(null);
    setAccountNotice(null);
    setAccountError(null);
    void loadPlans();
    if (tab === "history") {
      void loadHistory(historyOffset);
    }
  }, [open, tab, historyOffset, loadPlans, loadHistory]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, onClose]);

  if (!open) return null;

  const currentTier: TierName = entitlements?.tier ?? "free";
  const isAccountLinked = entitlements?.subjectType === "authenticated_account";
  const currentPage = Math.floor(historyOffset / HISTORY_PAGE_SIZE) + 1;
  const hasNextPage = historyItems.length === HISTORY_PAGE_SIZE;

  const handleLinkEmail = async (event: FormEvent) => {
    event.preventDefault();
    setAccountNotice(null);
    setAccountError(null);
    const trimmed = email.trim();
    if (!trimmed || !trimmed.includes("@") || trimmed.length > 254) {
      setAccountError(messages.billing.invalidEmailError);
      return;
    }
    setLinkingEmail(true);
    try {
      await createSession({ email: trimmed });
      setEmail("");
      setAccountNotice(messages.billing.sessionLinkedNotice);
      await onEntitlementsRefresh();
      if (tab === "history") {
        await loadHistory(0);
      }
    } catch (err) {
      setAccountError(
        err instanceof ApiError ? errorMessageFromKey(err.messageKey) : messages.errors.network,
      );
    } finally {
      setLinkingEmail(false);
    }
  };

  const handleCheckout = async (tier: "pro" | "studio") => {
    setBillingError(null);
    setMockNotice(null);
    setCheckoutBusyTier(tier);

    // Reutiliza a chave apenas em retry imediato da mesma tentativa falha para o mesmo tier.
    if (!checkoutAttemptRef.current || checkoutAttemptRef.current.tier !== tier) {
      checkoutAttemptRef.current = { tier, key: generateIdempotencyKey() };
    }
    const idempotencyKey = checkoutAttemptRef.current.key;

    try {
      const res = await createBillingCheckout({
        tier,
        idempotencyKey,
      });
      checkoutAttemptRef.current = null;
      if (res.provider === "mock") {
        setMockNotice({ kind: "checkout", sessionId: res.sessionId });
        return;
      }
      window.location.assign(res.checkoutUrl);
    } catch (err) {
      setBillingError(
        err instanceof ApiError ? errorMessageFromKey(err.messageKey) : messages.errors.network,
      );
    } finally {
      setCheckoutBusyTier(null);
    }
  };

  const handleOpenPortal = async () => {
    setBillingError(null);
    setMockNotice(null);
    setPortalBusy(true);
    try {
      const res = await createBillingPortal();
      if (res.provider === "mock") {
        setMockNotice({ kind: "portal" });
        return;
      }
      window.location.assign(res.portalUrl);
    } catch (err) {
      setBillingError(
        err instanceof ApiError ? errorMessageFromKey(err.messageKey) : messages.errors.network,
      );
    } finally {
      setPortalBusy(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-3 sm:p-6"
      style={{ backgroundColor: "rgba(9, 9, 11, 0.72)" }}
      onClick={onClose}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="billing-modal-title"
        className="flex max-h-[90vh] w-full max-w-3xl flex-col overflow-hidden rounded-md border"
        style={{
          backgroundColor: "var(--bg-surface)",
          borderColor: "var(--border-strong)",
          color: "var(--text-primary)",
        }}
        onClick={(e) => e.stopPropagation()}
      >
        <header
          className="flex items-center justify-between gap-3 border-b px-4 py-3"
          style={{ borderColor: "var(--border-subtle)" }}
        >
          <div className="flex flex-wrap items-center gap-2">
            <h2 id="billing-modal-title" className="text-sm font-semibold">
              {messages.billing.modalTitle}
            </h2>
            <span
              className="rounded border px-1.5 py-0.5 font-mono text-[10px]"
              style={{
                borderColor: "var(--border-subtle)",
                color: "var(--text-secondary)",
              }}
            >
              {messages.billing.providerBadge}: {provider}
            </span>
          </div>
          <button
            ref={closeButtonRef}
            type="button"
            onClick={onClose}
            className="rounded border px-2.5 py-1 text-xs font-medium"
            style={{
              borderColor: "var(--border-strong)",
              backgroundColor: "var(--bg-elevated)",
              color: "var(--text-primary)",
            }}
          >
            {messages.billing.closeButton}
          </button>
        </header>

        <section
          className="flex flex-col gap-2 border-b px-4 py-3 text-xs sm:flex-row sm:items-center sm:justify-between"
          style={{
            borderColor: "var(--border-subtle)",
            backgroundColor: "var(--bg-elevated)",
          }}
        >
          <div className="flex flex-col gap-0.5">
            <span className="text-[11px] font-semibold uppercase tracking-wider" style={{ color: "var(--text-secondary)" }}>
              {messages.billing.accountSectionTitle}
            </span>
            <span className="text-xs">
              {isAccountLinked
                ? messages.billing.sessionAccountLabel
                : messages.billing.sessionAnonLabel}
            </span>
          </div>

          <form onSubmit={(e) => void handleLinkEmail(e)} className="flex flex-wrap items-center gap-2">
            <input
              type="email"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              placeholder={messages.billing.emailPlaceholder}
              aria-label={messages.billing.emailPlaceholder}
              className="w-full rounded border px-2.5 py-1.5 text-xs sm:w-56"
              style={{
                borderColor: "var(--border-strong)",
                backgroundColor: "var(--bg-surface)",
                color: "var(--text-primary)",
              }}
            />
            <button
              type="submit"
              disabled={linkingEmail}
              className="rounded px-3 py-1.5 text-xs font-semibold disabled:opacity-50"
              style={{
                backgroundColor: "var(--accent-bg)",
                color: "var(--accent-fg)",
              }}
            >
              {linkingEmail ? messages.billing.linkingEmail : messages.billing.linkEmailButton}
            </button>
          </form>
        </section>

        {(accountNotice || accountError) && (
          <div className="border-b px-4 py-2 text-xs" style={{ borderColor: "var(--border-subtle)" }}>
            {accountNotice && (
              <p style={{ color: "var(--status-ok)" }}>{accountNotice}</p>
            )}
            {accountError && (
              <p style={{ color: "var(--status-error)" }}>{accountError}</p>
            )}
          </div>
        )}

        <nav
          className="flex border-b px-4 pt-2"
          style={{ borderColor: "var(--border-subtle)" }}
        >
          {(["plans", "history"] as const).map((t) => {
            const active = tab === t;
            const label = t === "plans" ? messages.billing.tabPlans : messages.billing.tabHistory;
            return (
              <button
                key={t}
                type="button"
                onClick={() => setTab(t)}
                className="border-b-2 px-3 py-2 text-xs font-medium transition-colors"
                style={{
                  borderColor: active ? "var(--text-primary)" : "transparent",
                  color: active ? "var(--text-primary)" : "var(--text-secondary)",
                }}
              >
                {label}
              </button>
            );
          })}
        </nav>

        <div className="flex-1 overflow-y-auto p-4">
          {tab === "plans" ? (
            <div className="flex flex-col gap-4">
              {billingError && (
                <p
                  className="rounded border px-3 py-2 text-xs"
                  style={{ borderColor: "var(--status-error)", color: "var(--status-error)" }}
                >
                  {billingError}
                </p>
              )}

              {mockNotice && (
                <div
                  className="flex flex-col gap-2 rounded border p-3 text-xs"
                  style={{
                    borderColor: "var(--status-warn)",
                    backgroundColor: "var(--bg-elevated)",
                  }}
                >
                  <p className="font-semibold" style={{ color: "var(--status-warn)" }}>
                    {mockNotice.kind === "checkout"
                      ? messages.billing.mockCheckoutTitle
                      : messages.billing.mockPortalTitle}
                  </p>
                  <p style={{ color: "var(--text-secondary)" }}>
                    {mockNotice.kind === "checkout"
                      ? messages.billing.mockCheckoutBody
                      : messages.billing.mockPortalBody}
                  </p>
                  {mockNotice.sessionId && (
                    <p className="font-mono text-[11px]">
                      {messages.billing.sessionIdLabel}: {mockNotice.sessionId}
                    </p>
                  )}
                  <div>
                    <button
                      type="button"
                      onClick={() => void onEntitlementsRefresh()}
                      className="rounded border px-2.5 py-1 text-xs font-medium"
                      style={{
                        borderColor: "var(--border-strong)",
                        backgroundColor: "var(--bg-surface)",
                        color: "var(--text-primary)",
                      }}
                    >
                      {messages.billing.refreshStatusButton}
                    </button>
                  </div>
                </div>
              )}

              {plansLoading ? (
                <p className="text-xs" style={{ color: "var(--text-secondary)" }}>
                  {messages.billing.loading}
                </p>
              ) : plansError ? (
                <div className="flex flex-wrap items-center gap-3 text-xs">
                  <span style={{ color: "var(--status-error)" }}>{plansError}</span>
                  <button
                    type="button"
                    onClick={() => void loadPlans()}
                    className="rounded border px-2.5 py-1"
                    style={{ borderColor: "var(--border-strong)", color: "var(--text-primary)" }}
                  >
                    {messages.billing.retryButton}
                  </button>
                </div>
              ) : (
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                  {plans.map((plan) => {
                    const isCurrent = plan.tier === currentTier;
                    const priceText = formatPlanPrice(
                      plan.monthlyPriceCents,
                      plan.currency,
                      messages.billing.freePriceLabel,
                    );
                    const quotaLabel =
                      plan.quotaPeriod === "daily"
                        ? messages.billing.quotaPerDay
                        : messages.billing.quotaPerMonth;
                    const laneLabel =
                      plan.queueLane === "priority"
                        ? messages.billing.queuePriorityLabel
                        : messages.billing.queueStandardLabel;
                    const isPaidTarget = plan.tier === "pro" || plan.tier === "studio";

                    return (
                      <article
                        key={plan.tier}
                        className="flex flex-col justify-between gap-4 rounded-md border p-4"
                        style={{
                          borderColor: isCurrent ? "var(--text-primary)" : "var(--border-subtle)",
                          backgroundColor: isCurrent ? "var(--bg-elevated)" : "var(--bg-surface)",
                        }}
                      >
                        <div className="flex flex-col gap-3">
                          <div className="flex items-center justify-between gap-2">
                            <h3 className="text-sm font-semibold uppercase tracking-wide">
                              {plan.tier}
                            </h3>
                            {isCurrent && (
                              <span
                                className="rounded border px-1.5 py-0.5 font-mono text-[10px]"
                                style={{
                                  borderColor: "var(--status-ok)",
                                  color: "var(--status-ok)",
                                }}
                              >
                                {messages.billing.currentPlanBadge}
                              </span>
                            )}
                          </div>

                          <div className="font-mono text-lg font-semibold">
                            {priceText}
                            {plan.monthlyPriceCents > 0 && (
                              <span className="text-xs font-normal" style={{ color: "var(--text-secondary)" }}>
                                {messages.billing.perMonthSuffix}
                              </span>
                            )}
                          </div>

                          <ul className="flex flex-col gap-1.5 text-[11px]" style={{ color: "var(--text-secondary)" }}>
                            <li className="font-mono" style={{ color: "var(--text-primary)" }}>
                              {plan.quotaLimit} {quotaLabel}
                            </li>
                            <li>{laneLabel}</li>
                            <li>
                              {messages.billing.concurrencyLabel}: {plan.maxConcurrentJobs}
                            </li>
                            <li>
                              {messages.billing.uploadLimitLabel}:{" "}
                              {formatUploadLimitMb(plan.limits.maxUploadBytes)}
                            </li>
                            <li>
                              {messages.billing.inputMpLabel}: {plan.limits.maxInputMegapixels} MP
                            </li>
                            <li>
                              {messages.billing.upscaleMpLabel}:{" "}
                              {plan.limits.maxUpscaleOutputMegapixels} MP
                            </li>
                            <li>
                              {messages.billing.inpaintCoverageLabel}:{" "}
                              {plan.limits.maxInpaintMaskCoveragePercent}%
                            </li>
                            {plan.batchJobsEnabled && (
                              <li>{messages.billing.batchEnabledLabel}</li>
                            )}
                          </ul>
                        </div>

                        {!isCurrent && isPaidTarget && (
                          <button
                            type="button"
                            disabled={checkoutBusyTier !== null}
                            onClick={() => void handleCheckout(plan.tier as "pro" | "studio")}
                            className="w-full rounded px-3 py-2 text-xs font-semibold disabled:opacity-50"
                            style={{
                              backgroundColor: "var(--accent-bg)",
                              color: "var(--accent-fg)",
                            }}
                          >
                            {checkoutBusyTier === plan.tier
                              ? messages.billing.upgradingButton
                              : messages.billing.upgradeButton}
                          </button>
                        )}
                      </article>
                    );
                  })}
                </div>
              )}

              {entitlements && canManageSubscription(entitlements.tier) && (
                <div className="flex justify-end border-t pt-3" style={{ borderColor: "var(--border-subtle)" }}>
                  <button
                    type="button"
                    disabled={portalBusy}
                    onClick={() => void handleOpenPortal()}
                    className="rounded border px-3 py-1.5 text-xs font-medium disabled:opacity-50"
                    style={{
                      borderColor: "var(--border-strong)",
                      color: "var(--text-primary)",
                    }}
                  >
                    {portalBusy
                      ? messages.billing.openingPortalButton
                      : messages.billing.managePortalButton}
                  </button>
                </div>
              )}
            </div>
          ) : (
            <div className="flex flex-col gap-3">
              <div className="flex items-center justify-between">
                <span className="font-mono text-[11px]" style={{ color: "var(--text-secondary)" }}>
                  {messages.billing.pageIndicator} {currentPage}
                </span>
                <button
                  type="button"
                  disabled={historyLoading}
                  onClick={() => void loadHistory(historyOffset)}
                  className="rounded border px-2.5 py-1 text-xs disabled:opacity-50"
                  style={{ borderColor: "var(--border-strong)", color: "var(--text-primary)" }}
                >
                  {messages.billing.refreshHistoryButton}
                </button>
              </div>

              {historyLoading ? (
                <p className="text-xs" style={{ color: "var(--text-secondary)" }}>
                  {messages.billing.loading}
                </p>
              ) : historyError ? (
                <div className="flex flex-wrap items-center gap-3 text-xs">
                  <span style={{ color: "var(--status-error)" }}>{historyError}</span>
                  <button
                    type="button"
                    onClick={() => void loadHistory(historyOffset)}
                    className="rounded border px-2.5 py-1"
                    style={{ borderColor: "var(--border-strong)", color: "var(--text-primary)" }}
                  >
                    {messages.billing.retryButton}
                  </button>
                </div>
              ) : historyItems.length === 0 ? (
                <p className="py-6 text-center text-xs" style={{ color: "var(--text-secondary)" }}>
                  {messages.billing.historyEmpty}
                </p>
              ) : (
                <div className="overflow-x-auto rounded border" style={{ borderColor: "var(--border-subtle)" }}>
                  <table className="w-full border-collapse text-left text-xs">
                    <thead>
                      <tr
                        className="border-b text-[11px] uppercase tracking-wider"
                        style={{
                          borderColor: "var(--border-subtle)",
                          backgroundColor: "var(--bg-elevated)",
                          color: "var(--text-secondary)",
                        }}
                      >
                        <th className="px-3 py-2 font-medium">{messages.billing.colDate}</th>
                        <th className="px-3 py-2 font-medium">{messages.billing.colOperation}</th>
                        <th className="px-3 py-2 font-medium">{messages.billing.colLane}</th>
                        <th className="px-3 py-2 font-medium">{messages.billing.colLedger}</th>
                        <th className="px-3 py-2 font-medium">{messages.billing.colReason}</th>
                      </tr>
                    </thead>
                    <tbody>
                      {historyItems.map((item) => {
                        const stateColor =
                          item.state === "committed"
                            ? "var(--status-ok)"
                            : item.state === "refunded"
                              ? "var(--status-warn)"
                              : "var(--text-primary)";
                        return (
                          <tr
                            key={item.entryId}
                            className="border-b last:border-b-0"
                            style={{ borderColor: "var(--border-subtle)" }}
                          >
                            <td className="whitespace-nowrap px-3 py-2 font-mono text-[11px]">
                              {formatDateTime(item.createdAt)}
                            </td>
                            <td className="px-3 py-2 text-[11px]">
                              {operationLabel(item.operation)}
                            </td>
                            <td className="whitespace-nowrap px-3 py-2 font-mono text-[11px]">
                              {item.queueLane}
                            </td>
                            <td
                              className="whitespace-nowrap px-3 py-2 font-mono text-[11px]"
                              style={{ color: stateColor }}
                            >
                              {messages.job.ledgerStates[item.state]}
                            </td>
                            <td
                              className="px-3 py-2 font-mono text-[11px]"
                              style={{ color: "var(--text-secondary)" }}
                            >
                              {item.refundReason ?? messages.billing.noReasonDash}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              )}

              <div className="flex items-center justify-end gap-2">
                <button
                  type="button"
                  disabled={historyLoading || historyOffset === 0}
                  onClick={() =>
                    setHistoryOffset((prev) => Math.max(0, prev - HISTORY_PAGE_SIZE))
                  }
                  className="rounded border px-2.5 py-1 text-xs disabled:opacity-40"
                  style={{ borderColor: "var(--border-strong)", color: "var(--text-primary)" }}
                >
                  {messages.billing.prevPage}
                </button>
                <button
                  type="button"
                  disabled={historyLoading || !hasNextPage}
                  onClick={() => setHistoryOffset((prev) => prev + HISTORY_PAGE_SIZE)}
                  className="rounded border px-2.5 py-1 text-xs disabled:opacity-40"
                  style={{ borderColor: "var(--border-strong)", color: "var(--text-primary)" }}
                >
                  {messages.billing.nextPage}
                </button>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
