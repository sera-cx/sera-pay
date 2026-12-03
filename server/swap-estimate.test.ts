import React from "react";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { WidgetNetwork } from "../shared/integration-widget";
import { getWidgetQuote, type WidgetToken } from "../client/src/pages/integrations/widget-api";
import { useSwapEstimate } from "../client/src/pages/integrations/use-swap-estimate";

vi.mock("../client/src/pages/integrations/widget-api", async (importOriginal) => ({
  ...await importOriginal<typeof import("../client/src/pages/integrations/widget-api")>(),
  getWidgetQuote: vi.fn(),
}));

const usdc: WidgetToken = { symbol: "USDC", address: "0x" + "1".repeat(40), decimals: 6, min_trade_amount_raw: "100" };
const xsgd: WidgetToken = { symbol: "XSGD", address: "0x" + "2".repeat(40), decimals: 6, min_trade_amount_raw: "1" };
const usdt: WidgetToken = { symbol: "USDT", address: "0x" + "3".repeat(40), decimals: 6, min_trade_amount_raw: "1" };
const getQuote = vi.mocked(getWidgetQuote);
type Quote = Awaited<ReturnType<typeof getWidgetQuote>>;
type Form = { network: WidgetNetwork; first: WidgetToken; second: WidgetToken; amount: string; enabled: boolean };

const defaults: Form = { network: "sepolia", first: usdc, second: xsgd, amount: "1", enabled: true };
let renderer: ReactTestRenderer | undefined;
let state: ReturnType<typeof useSwapEstimate>;
let tab: EventTarget & { hidden: boolean };
function Probe({ network, first, second, amount, enabled }: Form) {
  state = useSwapEstimate(network, first, second, amount, enabled);
  return null;
}

async function renderForm(changes: Partial<Form> = {}) {
  const probe = React.createElement(Probe, { ...defaults, ...changes });
  await act(async () => {
    if (renderer) renderer.update(probe);
    else renderer = create(probe);
  });
}

function quote(spend: bigint, minimum: bigint): Quote {
  return { spend: spend.toString(), minimum: minimum.toString(), expiresAt: Date.now() + 30_000, review: null };
}
async function advance(ms: number) {
  await act(async () => { await vi.advanceTimersByTimeAsync(ms); });
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  tab = Object.assign(new EventTarget(), { hidden: false });
  vi.stubGlobal("document", tab);
  getQuote.mockReset();
  getQuote.mockImplementation(async (_net, _owner, _auth, _first, _second, raw) => quote(raw, raw * 2n));
});
afterEach(async () => {
  await act(async () => renderer?.unmount());
  renderer = undefined;
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("automatic swap estimates", () => {
  it("debounces rapid amount edits and requotes when either token changes", async () => {
    await renderForm();
    await advance(150);
    await renderForm({ amount: "10" });
    await advance(150);
    await renderForm({ amount: "100" });
    await advance(299);
    expect(getQuote).not.toHaveBeenCalled();
    await advance(1);
    expect(getQuote).toHaveBeenCalledTimes(1);
    expect(getQuote).toHaveBeenCalledWith("sepolia", null, undefined, usdc, xsgd, 100000000n, expect.any(AbortSignal));

    await renderForm({ first: usdt, amount: "100" });
    expect(state.estimate).toEqual({ status: "loading" });
    await advance(300);
    expect(getQuote).toHaveBeenLastCalledWith("sepolia", null, undefined, usdt, xsgd, 100000000n, expect.any(AbortSignal));
    await renderForm({ first: usdt, second: usdc, amount: "100" });
    await advance(300);
    expect(getQuote).toHaveBeenLastCalledWith("sepolia", null, undefined, usdt, usdc, 100000000n, expect.any(AbortSignal));
  });

  it.each([
    ["empty amount", { amount: "" }, "idle"],
    ["unfinished decimal", { amount: "." }, "idle"],
    ["zero amount", { amount: "0" }, "invalid"],
    ["below minimum", { amount: "0.000001" }, "invalid"],
    ["excess precision", { amount: "0.0000001" }, "invalid"],
    ["same token", { second: usdc }, "invalid"],
    ["inactive form", { enabled: false }, "idle"],
  ] as const)("skips the quote endpoint for %s", async (_name, change, status) => {
    await renderForm(change);
    expect(state.estimate.status).toBe(status);
    await advance(31_000);
    expect(getQuote).not.toHaveBeenCalled();
  });

  it("discards a late response after the amount and network change", async () => {
    const late = Promise.withResolvers<Quote>();
    getQuote.mockReturnValueOnce(late.promise);
    await renderForm();
    await advance(300);
    const oldSignal = getQuote.mock.calls[0][6];

    await renderForm({ network: "live", amount: "3" });
    expect(oldSignal.aborted).toBe(true);
    expect(state.estimate).toEqual({ status: "loading" });
    await advance(300);
    expect(state.estimate).toMatchObject({ status: "ready", quote: { minimum: "6000000" } });
    await act(async () => { late.resolve(quote(1000000n, 5000000n)); });
    expect(state.estimate).toMatchObject({ status: "ready", quote: { minimum: "6000000" } });
    await renderForm({ network: "live", amount: "" });
    expect(state.estimate).toEqual({ status: "idle" });
    await advance(45_000);
    expect(getQuote).toHaveBeenCalledTimes(2);
  });

  it("refreshes at expiry, defers further refreshes in a hidden tab, and resumes once visible", async () => {
    await renderForm();
    await advance(300);
    expect(state.estimate.status).toBe("ready");
    await advance(30_000);
    expect(getQuote).toHaveBeenCalledTimes(2);
    tab.hidden = true;
    await advance(90_000);
    expect(getQuote).toHaveBeenCalledTimes(2);
    expect(state.estimate).toEqual({ status: "loading" });
    tab.hidden = false;
    await act(async () => { tab.dispatchEvent(new Event("visibilitychange")); });
    expect(getQuote).toHaveBeenCalledTimes(3);
    expect(state.estimate.status).toBe("ready");
  });

  it("drops an expired-on-arrival quote and supports retry without another form edit", async () => {
    getQuote.mockResolvedValueOnce({ ...quote(1000000n, 3000000n), expiresAt: Date.now() + 200 });
    await renderForm();
    await advance(300);
    expect(state.estimate).toMatchObject({ status: "error", message: expect.stringMatching(/expired/i) });
    await advance(30_000);
    expect(getQuote).toHaveBeenCalledTimes(1);
    await act(async () => state.retry());
    await advance(300);
    expect(getQuote).toHaveBeenCalledTimes(2);
    expect(state.estimate).toMatchObject({ status: "ready", quote: { minimum: "2000000" } });
  });
});
