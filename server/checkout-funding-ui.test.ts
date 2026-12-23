import React from "react";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { UseActionParams } from "@spicenet-io/spiceflow-ui";

const fixture = vi.hoisted(() => ({
  payer: "0x1234567890abcdef1234567890abcdef12345678",
  verify: vi.fn(), read: vi.fn(), accounts: vi.fn(), enter: vi.fn(), refresh: vi.fn(), submit: vi.fn(),
  action: null as UseActionParams | null,
  status: {} as Record<string, unknown>,
  refreshing: false, owned: true, embedded: false, local: false,
  gas: vi.fn(), pin: vi.fn(), retry: vi.fn(),
  fees: { sourceSpendCap: 10_250_000n, preview: { gasFee: 250_000n, spicenetFee: 0n, symbol: "USDC", decimals: 6 } },
}));

vi.mock("@privy-io/react-auth", () => ({
  usePrivy: () => ({ ready: true, authenticated: true, user: { id: "user",
    linkedAccounts: fixture.owned ? [{ type: "wallet", address: fixture.payer, chainType: "ethereum" }] : [] } }),
  useWallets: () => ({ ready: true, wallets: [{ address: fixture.payer, getEthereumProvider: async () => ({ request: fixture.accounts }) }] }),
  useCreateWallet: () => ({}),
  useActiveWallet: () => ({ setActiveWallet: vi.fn() }),
  getEmbeddedConnectedWallet: () => ({ address: fixture.embedded ? fixture.payer : "0x" + "33".repeat(20) }),
}));
vi.mock("@/lib/checkout-funding", async original => ({
  ...await original<typeof import("../client/src/lib/checkout-funding")>(),
  verifyFundingLink: fixture.verify, readCheckoutBalance: fixture.read, readCheckoutGas: fixture.gas,
}));
vi.mock("@spicenet-io/spiceflow-ui", () => ({
  SpiceFlowProvider: ({ children }: { children: React.ReactNode }) => children,
  assetPositionId: () => "external-base-usdc",
  getChainName: () => "Base",
  useAction: (params: UseActionParams) => {
    fixture.action = params;
    return {
      assets: { embeddedWalletAddress: fixture.embedded ? fixture.payer : undefined, refreshing: fixture.refreshing, selectable: [fixture.local ? {
        symbol: "ETH", chainId: 1, balance: 10n ** 18n, decimals: 18, isNative: true,
        owner: fixture.payer, address: "0x" + "00".repeat(20), location: "embedded", _source: "wallet",
      } : {
        symbol: "USDC", chainId: 8453, balance: 20_000_000n, decimals: 6,
        owner: fixture.payer, address: "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913", location: "external",
      }] },
      fees: fixture.fees, retryFinalization: fixture.retry,
      status: fixture.status, quote: {}, amount: {}, canExecute: true, submit: fixture.submit,
    };
  },
}));

import { CheckoutFunding } from "../client/src/components/CheckoutFunding";

const usdc = { symbol: "USDC", contractAddress: "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48", decimals: 6, name: "USDC", currency: "USD", icon: "", region: "" };
const props = {
  payer: fixture.payer, chainId: 1, encoded: "signed", amount: "12.50", balance: "2.5",
  coin: usdc, coins: [usdc], onSelect: vi.fn(), conversion: false, disabled: false,
  onOpenChange: fixture.enter, onRefresh: fixture.refresh, retainPayer: fixture.pin,
};
let tree: ReactTestRenderer;
const render = async (changes: Partial<React.ComponentProps<typeof CheckoutFunding>> = {}) => {
  await act(async () => {
    const element = React.createElement(CheckoutFunding, { ...props, ...changes });
    if (tree) tree.update(element);
    else tree = create(element);
  });
};
const button = (label: string) => tree.root.findAllByType("button").find(b => b.children.includes(label))!;
const open = async (changes: Partial<React.ComponentProps<typeof CheckoutFunding>> = {}) => {
  await render(changes);
  await act(async () => { await button("Fund with Spice Flow").props.onClick(); });
};
const choose = async () => {
  await act(async () => { tree.root.findByType("select").props.onChange({ target: { value: "external-base-usdc" } }); });
};

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  fixture.status = {};
  fixture.refreshing = false;
  fixture.owned = true;
  fixture.local = false;
  fixture.embedded = false;
  fixture.gas.mockResolvedValue({ balance: 100n, needed: 10n });
  fixture.verify.mockResolvedValue({ maximumPayAmount: "12.5", walletDeposit: 12500000n, requiresApproval: false });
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
  const review = { operationKey: "review", feeQuote: fixture.fees, selectedAsset: { asset: params.source!, amount: "10" } };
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

const review = () => ({
  operationKey: "test", feeQuote: fixture.fees, selectedAsset: { asset: fixture.action!.source!, amount: "10" },
});

it("protects existing USDC from local exact-output fees and rechecks the wallet gas budget", async () => {
  fixture.local = fixture.embedded = true;
  fixture.gas.mockResolvedValue({ balance: 10n ** 18n, needed: 10n });
  await open();
  await choose();
  expect(fixture.action!.feeFunding).toEqual(["input", "proceeds"]);
  const captured = review();
  fixture.gas.mockResolvedValueOnce({ balance: captured.feeQuote.sourceSpendCap, needed: 10n });
  await expect(fixture.action!.beforeSubmit!(captured)).rejects.toThrow("Keep enough ETH");
  expect(fixture.submit).not.toHaveBeenCalled();
});

it("blocks a fee debit from reserved USDC even if an accepted SDK quote differs from the displayed quote", async () => {
  fixture.embedded = true;
  await open();
  await choose();
  const captured = review();
  Object.assign(captured, { feeQuote: { ...fixture.fees, proceedsUsed: 70_000n, fundingSource: {
    kind: "balance", token: usdc.contractAddress, asset: { ...fixture.action!.source!, location: "embedded", chainId: 1, address: usdc.contractAddress },
  } } });
  await expect(fixture.action!.beforeSubmit!(captured)).rejects.toThrow("reserved for checkout");
  expect(fixture.verify).toHaveBeenCalledTimes(1);
});

it("requires an owned payer and avoids a top-up when the embedded payer cannot pay Ethereum gas", async () => {
  fixture.owned = false;
  await render();
  expect(tree.toJSON()).toBeNull();
  fixture.owned = true;
  fixture.embedded = true;
  fixture.gas.mockResolvedValueOnce({ balance: 0n, needed: 10n });
  await open();
  expect(tree.root.findByProps({ role: "alert" }).children.join("")).toContain("Add ETH");
  expect(fixture.enter).toHaveBeenLastCalledWith(false);
  expect(fixture.pin).toHaveBeenLastCalledWith(undefined);
});

it("uses the verified maximum for conversions and requires a new review if that maximum rises", async () => {
  fixture.verify.mockResolvedValueOnce({ maximumPayAmount: "12.57", walletDeposit: 12570000n });
  await open({ conversion: true, receiveAmount: "12.50" });
  await choose();
  expect(fixture.action!.amount).toBe("10.07");
  expect(fixture.verify).toHaveBeenCalledWith("signed", false, {
    payerAddress: fixture.payer, payAmount: "12.50", receiveAmount: "12.50",
  });
  fixture.verify.mockResolvedValueOnce({ maximumPayAmount: "12.59", walletDeposit: 12590000n });
  await expect(fixture.action!.beforeSubmit!(review())).rejects.toThrow("quote changed");
});

it("does not pay for conversion funding below the token minimum", async () => {
  await open({ conversion: true, amount: "0.05", balance: "0", coin: { ...usdc, minTradeAmount: 0.1 } });
  expect(tree.root.findByProps({ role: "alert" }).children.join("")).toContain("0.1 USDC");
  expect(fixture.verify).not.toHaveBeenCalled();
});

it("invalidates the in-flight check if the merchant amount changes while verification is pending", async () => {
  await open();
  await choose();
  let resolve!: (value: object) => void;
  const response = new Promise<object>(done => { resolve = done; });
  fixture.verify.mockReturnValueOnce(response);
  const waiting = expect(fixture.action!.beforeSubmit!(review())).rejects.toThrow("payment changed");
  await vi.waitFor(() => expect(fixture.verify).toHaveBeenCalledTimes(2));
  await render({ amount: "13.50" });
  resolve({ maximumPayAmount: "12.50", walletDeposit: 12500000n });
  await waiting;
});

it("allows a status-only retry or close after a confirmed transfer whose balance refresh failed", async () => {
  await open();
  await choose();
  fixture.action!.onSubmit!();
  fixture.status = { paymentResult: { status: "processing" }, finalizationError: "Transaction confirmed. Refresh failed." };
  await render();
  expect(button("Confirm funding")).toBeUndefined();
  expect(button("Close").props.disabled).toBe(false);
  await act(async () => button("Check delivery").props.onClick());
  expect(fixture.retry).toHaveBeenCalledTimes(1);
  await act(async () => button("Close").props.onClick());
  expect(fixture.pin).toHaveBeenLastCalledWith(fixture.payer);
  expect(fixture.enter).toHaveBeenLastCalledWith(false);
  expect(fixture.submit).not.toHaveBeenCalled();
});

it("releases the payer when exiting an unsubmitted form even with a prior wallet action", async () => {
  fixture.status = { pending: true };
  await open();
  expect(button("Close").props.disabled).toBe(false);
  await act(async () => button("Close").props.onClick());
  expect(fixture.pin).toHaveBeenLastCalledWith(undefined);
  expect(fixture.submit).not.toHaveBeenCalled();
});

it("blocks a demo approval without raw signing and rechecks eligibility before submission", async () => {
  const changes = { demo: true, conversion: true, supportsRawSigning: false, verifyAccess: async () => ({ maximumPayAmount: "12.53" }) };
  fixture.verify.mockResolvedValueOnce({ maximumPayAmount: "12.57", walletDeposit: 12570000n, requiresApproval: true });
  await open(changes);
  expect(tree.root.findByProps({ role: "alert" }).children.join("")).toContain("sign the approval");
  fixture.verify.mockResolvedValueOnce({ maximumPayAmount: "12.57", walletDeposit: 12570000n, requiresApproval: false });
  await open(changes);
  await choose();
  expect(fixture.action!.amount).toBe("10.07");
  fixture.verify.mockResolvedValueOnce({ maximumPayAmount: "12.57", walletDeposit: 12570000n, requiresApproval: true });
  await expect(fixture.action!.beforeSubmit!(review())).rejects.toThrow("sign the approval");
});

it("keeps the demo signing window open through the last balance check", async () => {
  fixture.verify.mockResolvedValueOnce({ maximumPayAmount: "12.5", walletDeposit: 12500000n, requiresApproval: false, expiresAt: Date.now() + 10_000 });
  await open({ demo: true, conversion: true, verifyAccess: async () => ({ maximumPayAmount: "12.5" }) });
  expect(tree.root.findByProps({ role: "alert" }).children.join("")).toContain("expired");
  expect(fixture.submit).not.toHaveBeenCalled();
});

it("can re-price an unsigned order after the wallet covered the previous maximum", async () => {
  const refreshQuote = { txId: "tx", previousQuoteUuid: "quote" };
  const props = { conversion: true, balance: "12.5", refreshQuote };
  fixture.read.mockResolvedValue(12_500_000n);
  await open(props);
  expect(fixture.verify).toHaveBeenCalledWith("signed", false, expect.objectContaining(refreshQuote));
  expect(tree.root.findByProps({ role: "status" }).children.join("")).toContain("12.5");
  fixture.verify.mockResolvedValueOnce({ maximumPayAmount: "12.57", walletDeposit: 12570000n, requiresApproval: false });
  await open(props);
  await choose();
  expect(fixture.action!.amount).toBe("0.07");
});

it("funds only the wallet portion of a tipped conversion and rejects changed deposit terms", async () => {
  const verifyAccess = async () => ({ maximumPayAmount: "12.57", receiveAmount: "14" });
  fixture.verify.mockResolvedValueOnce({ maximumPayAmount: "12.57", walletDeposit: 4_000_000n });
  await open({ demo: true, conversion: true, receiveAmount: "13", verifyAccess });
  expect(fixture.verify).toHaveBeenCalledWith("signed", true, expect.objectContaining({ receiveAmount: "14" }));
  await choose();
  expect(fixture.action!.amount).toBe("1.5");
  fixture.verify.mockResolvedValueOnce({ maximumPayAmount: "12.57", walletDeposit: 2_000_000n });
  await expect(fixture.action!.beforeSubmit!(review())).rejects.toThrow("quote changed");
});

it("never asks for a transfer when Sera covers the full conversion", async () => {
  fixture.verify.mockResolvedValueOnce({ maximumPayAmount: "12.57", walletDeposit: 0n });
  fixture.read.mockResolvedValueOnce(0n);
  await open({ conversion: true, balance: "0" });
  expect(tree.root.findByProps({ role: "status" }).children.join("")).toContain("0 USDC");
  expect(tree.root.findAllByType("select")).toHaveLength(0);
  expect(fixture.submit).not.toHaveBeenCalled();
});
