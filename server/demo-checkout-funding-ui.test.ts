import React from "react";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const fixture = vi.hoisted(() => ({
  payer: "0x" + "11".repeat(20), ready: true, raw: true, access: true, encoded: "",
}));
vi.mock("wouter", () => ({ useParams: () => ({ encoded: fixture.encoded }) }));
vi.mock("@tanstack/react-query", () => ({ useQueryClient: () => ({}) }));
vi.mock("@/components/CheckoutFunding", () => ({ CheckoutFunding: () => null }));
vi.mock("@/components/SeraPayHeader", () => ({ SeraPayHeader: () => null }));
vi.mock("@/components/WalletBalanceNotice", () => ({ WalletBalanceNotice: () => null }));
vi.mock("@/pages/integrations/WidgetSession", () => ({
  useWidgetSession: () => ({
    ready: fixture.ready, authenticated: fixture.ready, supportsRawSigning: fixture.raw,
    walletAddress: fixture.ready ? fixture.payer : null, getWalletProvider: vi.fn(),
  }),
}));
vi.mock("@/lib/sera-balances", () => ({
  useSeraBalances: () => ({
    owner: fixture.payer, network: "live", hasWalletAccess: fixture.access,
    balances: new Map(), status: "unavailable", refetch: vi.fn(),
  }),
}));

import { CheckoutFunding } from "@/components/CheckoutFunding";
import PayPage from "@/pages/integrations/checkout/PayPage";

let tree: ReactTestRenderer;
const render = async () => {
  await act(async () => {
    const page = React.createElement(PayPage, { linkStatus: "open" });
    if (tree) tree.update(page);
    else tree = create(page);
  });
};
const funding = () => tree.root.findByType(CheckoutFunding);

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("navigator", { language: "en" });
  fixture.encoded = Buffer.from(JSON.stringify({
    receiverAddress: "0x" + "44".repeat(20), receiveCoin: "USDC", chainId: 1, amount: "10",
    expiresAt: Date.now() + 60_000,
  })).toString("base64url") + "." + "x".repeat(43);
  fixture.raw = fixture.ready = fixture.access = true;
  vi.stubGlobal("fetch", async (url: string) => {
    if (url.endsWith("/tokens")) return Response.json({ tokens: [{
      symbol: "USDC", address: "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48", decimals: 6,
    }] });
    if (url.includes("/merchant/public/")) return Response.json({});
    throw new Error("Unexpected request " + url);
  });
});
afterEach(async () => {
  await act(async () => { tree?.unmount(); });
  tree = undefined as unknown as ReactTestRenderer;
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("keeps the same funding form during Privy initialization and through link expiry", async () => {
  await render();
  const form = funding();
  expect(form.props.disabled).toBe(false);
  await act(async () => form.props.onOpenChange(true));
  fixture.ready = false;
  await render();
  expect(funding()).toBe(form);
  expect(funding().props.payer).toBe(fixture.payer);
  expect(funding().props.disabled).toBe(true);
  fixture.ready = true;
  await render();
  expect(funding().props.disabled).toBe(false);
  await act(async () => { vi.advanceTimersByTime(60_001); });
  expect(funding()).toBe(form);
  expect(funding().props.disabled).toBe(true);
  await act(async () => form.props.onOpenChange(false));
  expect(tree.root.findAllByType(CheckoutFunding)).toHaveLength(0);
});

it("requires confirmed wallet access and raw signing support for direct funding", async () => {
  fixture.raw = false;
  await render();
  expect(tree.root.findAllByType(CheckoutFunding)).toHaveLength(0);
  fixture.raw = true;
  fixture.access = false;
  await render();
  expect(funding().props.disabled).toBe(true);
});
