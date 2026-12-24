import { afterEach, describe, expect, it, vi } from "vitest";
import {
  buildUsageHistoryUrl,
  canManageSubscription,
  createBillingCheckout,
  createSession,
  fetchUsageHistory,
  formatPlanPrice,
  formatUploadLimitMb,
} from "./client";
import { ptBR } from "../i18n/pt-BR";

afterEach(() => {
  vi.restoreAllMocks();
});

describe("billing formatting and URL helpers", () => {
  it("formats zero price as free label and positive prices with currency", () => {
    expect(formatPlanPrice(0, "USD", "Grátis")).toBe("Grátis");
    expect(formatPlanPrice(-100, "USD", "Grátis")).toBe("Grátis");
    const proUsd = formatPlanPrice(1200, "USD", "Grátis", "en-US");
    expect(proUsd).toBe("$12.00");
    const studioBrl = formatPlanPrice(2900, "BRL", "Grátis", "pt-BR");
    expect(studioBrl).toContain("29,00");
  });

  it("formats upload byte limits into MB labels", () => {
    expect(formatUploadLimitMb(15 * 1024 * 1024)).toBe("15 MB");
    expect(formatUploadLimitMb(50 * 1024 * 1024)).toBe("50 MB");
    expect(formatUploadLimitMb(0)).toBe("0 MB");
  });

  it("builds clamped usage history URLs", () => {
    expect(buildUsageHistoryUrl()).toBe("/api/v1/usage/history?limit=20&offset=0");
    expect(buildUsageHistoryUrl(10, 20)).toBe("/api/v1/usage/history?limit=10&offset=20");
    expect(buildUsageHistoryUrl(500, -15)).toBe("/api/v1/usage/history?limit=100&offset=0");
    expect(buildUsageHistoryUrl(0, 5)).toBe("/api/v1/usage/history?limit=1&offset=5");
  });

  it("enables portal management only for paid tiers", () => {
    expect(canManageSubscription("free")).toBe(false);
    expect(canManageSubscription("pro")).toBe(true);
    expect(canManageSubscription("studio")).toBe(true);
  });
});

describe("billing API calls send credentials and Idempotency-Key", () => {
  it("createBillingCheckout includes credentials and explicit Idempotency-Key", async () => {
    const mockFetch = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(
        JSON.stringify({
          provider: "mock",
          sessionId: "mock_cs_123",
          checkoutUrl: "http://localhost:5173/?billing=success",
          tier: "pro",
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
    );

    const res = await createBillingCheckout({
      tier: "pro",
      idempotencyKey: "idem-explicit-1",
    });
    expect(res.sessionId).toBe("mock_cs_123");
    expect(mockFetch).toHaveBeenCalledTimes(1);
    const [url, init] = mockFetch.mock.calls[0] ?? [];
    expect(url).toBe("/api/v1/billing/checkout");
    expect(init?.method).toBe("POST");
    expect(init?.credentials).toBe("include");
    const headers = init?.headers as Record<string, string>;
    expect(headers["Idempotency-Key"]).toBe("idem-explicit-1");
  });

  it("createBillingCheckout auto-generates Idempotency-Key when omitted", async () => {
    const mockFetch = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(
        JSON.stringify({
          provider: "mock",
          sessionId: "mock_cs_auto",
          checkoutUrl: "http://localhost:5173/?billing=success",
          tier: "studio",
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
    );

    await createBillingCheckout({ tier: "studio" });
    const [, init] = mockFetch.mock.calls[0] ?? [];
    const headers = init?.headers as Record<string, string>;
    expect(headers["Idempotency-Key"]).toBeTruthy();
    expect(init?.credentials).toBe("include");
  });

  it("createSession and fetchUsageHistory include HttpOnly cookie credentials", async () => {
    const mockFetch = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            subject: "acct_abc",
            subjectType: "authenticated_account",
            tier: "free",
            expiresAt: "2027-01-01T00:00:00Z",
          }),
          { status: 201, headers: { "Content-Type": "application/json" } },
        ),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ items: [], limit: 10, offset: 0 }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      );

    await createSession({ email: "dev@example.test" });
    await fetchUsageHistory(10, 0);

    expect(mockFetch.mock.calls[0]?.[1]?.credentials).toBe("include");
    expect(mockFetch.mock.calls[1]?.[0]).toBe("/api/v1/usage/history?limit=10&offset=0");
    expect(mockFetch.mock.calls[1]?.[1]?.credentials).toBe("include");
  });
});

describe("i18n billing catalog integrity", () => {
  it("defines non-empty strings for billing UI and error keys", () => {
    expect(ptBR.billing.openButton.length).toBeGreaterThan(0);
    expect(ptBR.billing.mockCheckoutTitle.length).toBeGreaterThan(0);
    expect(ptBR.billing.freeTierPausedBanner.length).toBeGreaterThan(0);
    expect(ptBR.errors["errors.quota.freeTierPaused"].length).toBeGreaterThan(0);
    expect(ptBR.errors["errors.auth.sessionRequired"].length).toBeGreaterThan(0);
    expect(ptBR.errors["errors.billing.missingIdempotencyKey"].length).toBeGreaterThan(0);
    expect(ptBR.errors["errors.billing.invalidSignature"].length).toBeGreaterThan(0);
  });
});
