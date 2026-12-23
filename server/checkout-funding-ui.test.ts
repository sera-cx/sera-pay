import React from "react";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { UseActionParams } from "@spicenet-io/spiceflow-ui";

const fixture = vi.hoisted(() => ({
  payer: "0x1234567890abcdef1234567890abcdef12345678",
  verify: vi.fn(), read: vi.fn(), accounts: vi.fn(), enter: vi.fn(), refresh: vi.fn(), submit: vi.fn(),
  action: null as UseActionParams | null,
  status: {} as Record<string, unknown>,
  refreshing: false,
}));

vi.mock("@privy-io/react-auth", () => ({
  usePrivy: () => ({ ready: true, authenticated: true }),
  useWallets: () => ({ ready: true, wallets: [{ address: fixture.payer, getEthereumProvider: async () => ({ request: fixture.accounts }) }] }),
  useCreateWallet: () => ({}),
  useActiveWallet: () => ({ setActiveWallet: vi.fn() }),
  getEmbeddedConnectedWallet: () => ({ address: "0x" + "33".repeat(20) }),
}));
vi.mock("@/lib/checkout-funding", async original => ({
  ...await original<typeof import("../client/src/lib/checkout-funding")>(),
  verifyFundingLink: fixture.verify, readCheckoutBalance: fixture.read,
}));
vi.mock("@spicenet-io/spiceflow-ui", () => ({
  SpiceFlowProvider: ({ children }: { children: React.ReactNode }) => children,
  assetPositionId: () => "external-base-usdc",
  getChainName: () => "Base",
  useAction: (params: UseActionParams) => {
    fixture.action = params;
    return {
      assets: { refreshing: fixture.refreshing, selectable: [{
        symbol: "USDC", chainId: 8453, balance: 20_000_000n, decimals: 6,
        owner: fixture.payer, address: "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913", location: "external",
      }] },
      fees: { sourceSpendCap: 10_250_000n, preview: { gasFee: 250_000n, spicenetFee: 0n, symbol: "USDC", decimals: 6 } },
      status: fixture.status, quote: {}, amount: {}, canExecute: true, submit: fixture.submit,
    };
  },
}));

import { CheckoutFunding } from "../client/src/components/CheckoutFunding";

const usdc = { symbol: "USDC", contractAddress: "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48", decimals: 6, name: "USDC", currency: "USD", icon: "", region: "" };
const props = {
  payer: fixture.payer, chainId: 1, encoded: "signed", amount: "12.50", balance: "2.5",
  coin: usdc, coins: [usdc], onSelect: vi.fn(), conversion: false, disabled: false,
  onOpenChange: fixture.enter, onRefresh: fixture.refresh,
};
let tree: ReactTestRenderer;
const render = async (changes: Partial<typeof props> = {}) => {
  await act(async () => {
    const element = React.createElement(CheckoutFunding, { ...props, ...changes });
    if (tree) tree.update(element);
    else tree = create(element);
  });
};
const button = (label: string) => tree.root.findAllByType("button").find(b => b.children.includes(label))!;
const open = async () => {
  await render();
  await act(async () => { await button("Fund with Spice Flow").props.onClick(); });
};
const choose = async () => {
  await act(async () => { tree.root.findByType("select").props.onChange({ target: { value: "external-base-usdc" } }); });
};

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  fixture.status = {};
  fixture.refreshing = false;
  fixture.accounts.mockResolvedValue([fixture.payer]);
  fixture.read.mockResolvedValue(2_500_000n);
});
afterEach(async () => {
  await act(async () => { tree?.unmount(); });
  tree = undefined as unknown as ReactTestRenderer;
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

it("quotes only the shortfall, rechecks the payer, and refreshes only after delivery", async () => {
  await open();
  await choose();
  const params = fixture.action!;
  expect(params).toMatchObject({ recipient: fixture.payer, amountDirection: "output", amount: "10", gasTopUp: "automatic" });
  const review = { operationKey: "review", feeQuote: null, selectedAsset: { asset: params.source!, amount: "10" } };
  await params.beforeSubmit!(review);
  expect(fixture.verify).toHaveBeenCalledTimes(2);
  fixture.accounts.mockResolvedValueOnce(["0x" + "77".repeat(20)]);
  await expect(params.beforeSubmit!(review)).rejects.toThrow("Select the wallet");
  fixture.read.mockResolvedValueOnce(3_000_000n);
  await expect(params.beforeSubmit!(review)).rejects.toThrow("balance changed");
  await expect(params.onSuccess!("hash")).rejects.toThrow("Waiting");
  expect(fixture.refresh).not.toHaveBeenCalled();
  fixture.read.mockResolvedValueOnce(12_500_000n);
  await act(async () => { await params.onSuccess!("hash"); });
  expect(fixture.enter).toHaveBeenLastCalledWith(false);
  expect(fixture.refresh).toHaveBeenCalledTimes(1);
  expect(fixture.submit).not.toHaveBeenCalled();
});

it("keeps a selected source across refreshes, locks duplicates and lets a failed status read close", async () => {
  await open();
  await choose();
  for (const refreshing of [true, false, true, false]) {
    fixture.refreshing = refreshing;
    await render();
    expect(tree.root.findByType("select").props.value).toBe("external-base-usdc");
  }
  let release!: () => void;
  fixture.submit.mockImplementationOnce(() => new Promise<void>(resolve => { release = resolve; }));
  await act(async () => {
    const confirm = button("Confirm funding").props.onClick;
    const first = confirm();
    await confirm();
    release();
    await first;
  });
  expect(fixture.submit).toHaveBeenCalledTimes(1);
  fixture.status = { pending: true, recoveryError: "No connection" };
  await render();
  expect(button("Confirm funding")).toBeUndefined();
  expect(button("Close").props.disabled).toBe(false);
  await act(async () => { button("Close").props.onClick(); });
  expect(fixture.enter).toHaveBeenLastCalledWith(false);
});

it("prevents funding after amount, account, network or link changes", async () => {
  await open();
  await choose();
  await render({ amount: "12.75" });
  expect(button("Confirm funding").props.disabled).toBe(true);
  await render({ payer: "0x" + "48".repeat(20) });
  expect(tree.toJSON()).toBeNull();
  await render({ chainId: 11155111 });
  expect(tree.toJSON()).toBeNull();
  await render({ balance: "12.5" });
  expect(tree.toJSON()).toBeNull();
  fixture.verify.mockRejectedValueOnce(new Error("This payment link is no longer open."));
  await open();
  expect(fixture.enter).toHaveBeenLastCalledWith(false);
  expect(tree.root.findByProps({ role: "alert" }).children.join("")).toContain("no longer open");
  expect(fixture.submit).not.toHaveBeenCalled();
});
