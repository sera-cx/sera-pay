import { mainnet, sepolia } from "viem/chains";
import { requireViemChain } from "@spicenet-io/spiceflow-core";
import { checkoutWalletChains, fundingChains, rpcOverrides } from "../client/src/lib/checkout-chains";
import type { Asset } from "@spicenet-io/spiceflow-ui";
import { decodeFunctionData, erc20Abi, getAddress, zeroAddress } from "viem";
import { afterEach, describe, expect, it, vi } from "vitest";
import { amountLabel, checkoutTarget, enoughCheckoutGas, isCheckoutUsdc, verifyFundingLink } from "../client/src/lib/checkout-funding";
import { eligibleFundingSource, fundPayer } from "../client/src/lib/spice-sources";

const payer = "0x1234567890abcdef1234567890abcdef12345678";
const other = "0x2222222222222222222222222222222222222222";
const usdc = "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48";
const baseUsdc: Asset = {
  chainId: 8453, address: "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913",
  symbol: "USDC", name: "USD Coin", decimals: 6, isNative: false,
  owner: payer, location: "external", _source: "wallet",
  balance: 2_500_000n, balanceFormatted: 2.5, balanceUsd: 2.5,
};

describe("Ethereum USDC checkout funding", () => {
  it("allows every funding network in Privy while keeping the settlement networks first", () => {
    const initial = [mainnet, sepolia];
    const chains = checkoutWalletChains(initial);
    expect(chains.slice(0, 2)).toEqual(initial);
    expect(chains).toHaveLength(10);
    expect(fundingChains).toHaveLength(9);
    expect(fundingChains).not.toContain(sepolia.id);
    for (const id of fundingChains) {
      const matches = chains.filter(c => c.id === id);
      expect(matches).toHaveLength(1);
      expect(matches[0].nativeCurrency.symbol).toBe(requireViemChain(id).nativeCurrency.symbol);
      if (id !== mainnet.id) expect(matches[0].rpcUrls.default.http).toContain(rpcOverrides[id]);
    }
  });

  it("validates the contract, precision and symbol together", () => {
    const coin = { symbol: "USDC", decimals: 6, contractAddress: getAddress(usdc) };
    expect(isCheckoutUsdc(coin)).toBe(true);
    expect(isCheckoutUsdc({ ...coin, contractAddress: baseUsdc.address })).toBe(false);
    expect(isCheckoutUsdc({ ...coin, symbol: "USDT" })).toBe(false);
    expect(isCheckoutUsdc({ ...coin, decimals: 18 })).toBe(false);
  });

  it("keeps exact base units and normalizes the payer address", () => {
    for (const [amount, units] of [["0.000001", 1n], ["2.500001", 2_500_001n], ["1000000", 1_000_000_000_000n]] as const) {
      expect(checkoutTarget(getAddress(payer), amount)).toEqual({ payer, units });
      expect(amountLabel(units)).toBe(amount);
    }
  });

  it("rejects invalid wallets, nonpositive, oversized and imprecise amounts", () => {
    for (const amount of [null, "", "-1", "0.000000", "2.5000001", "1e3", "1,000", "1000000.000001"]) {
      expect(checkoutTarget(payer, amount)).toBeNull();
    }
    expect(checkoutTarget(zeroAddress, "2")).toBeNull();
    expect(checkoutTarget("0x1234", "2")).toBeNull();
  });

  it("accepts the payer's remote USDC and native ETH, excluding invalid or stale sources", () => {
    expect(eligibleFundingSource(baseUsdc, getAddress(payer))).toBe(true);
    const native = { ...baseUsdc, address: zeroAddress, symbol: "ETH", decimals: 18, isNative: true };
    expect(eligibleFundingSource(native, payer)).toBe(true);
    expect(eligibleFundingSource({ ...native, address: baseUsdc.address }, payer)).toBe(false);
    expect(eligibleFundingSource({ ...native, chainId: 11155111 }, payer)).toBe(false);
    const invalid: Partial<Asset>[] = [
      { chainId: 1, address: usdc }, { chainId: 42161 }, { address: other }, { decimals: 18 },
      { symbol: "ETH" }, { owner: other }, { owner: undefined }, { location: "rollup" },
      { _source: "spice" }, { balance: 0n }, { balanceError: "unavailable" }, { balanceStatus: "stale" },
    ];
    for (const change of invalid) expect(eligibleFundingSource({ ...baseUsdc, ...change }, payer)).toBe(false);
  });

  it("excludes other registered stablecoins even when they share a USDC equivalence group", () => {
    const alternatives = [
      { symbol: "USDT", chainId: 8453, address: "0xfde4c96c8593536e31f229ea8f37b2ada2699bb2" },
      { symbol: "ctUSD", chainId: 4114, address: "0x8d82c4e3c936c7b5724a382a9c5a4e6eb7ab6d5d" },
      { symbol: "USDG", chainId: 8453, address: "0x5fc5360d0400a0fd4f2af552add042d716f1d168" },
    ] as const;
    for (const token of alternatives) {
      expect(eligibleFundingSource({ ...baseUsdc, ...token }, payer)).toBe(false);
      expect(eligibleFundingSource({ ...baseUsdc, ...token, symbol: "USDC" }, payer)).toBe(false);
    }
  });

  it("only accepts USDG on Robinhood with the verified contract, precision, balance and payer", () => {
    const usdG = { ...baseUsdc, chainId: 4663, symbol: "USDG", address: getAddress("0x5fc5360d0400a0fd4f2af552add042d716f1d168") };
    for (const location of ["embedded", "external"] as const) {
      expect(eligibleFundingSource({ ...usdG, location }, payer)).toBe(true);
      const invalid: Partial<Asset>[] = [{ decimals: 18 }, { symbol: "USDC" }, { address: other },
        { chainId: 1 }, { owner: other }, { balanceStatus: "stale" }, { balance: 0n }, { isNative: true },
        { address: baseUsdc.address, symbol: "USDC" }, { location: "rollup" }, { _source: "spice" }];
      for (const change of invalid) expect(eligibleFundingSource({ ...usdG, location, ...change }, payer)).toBe(false);
    }
  });

  it("builds one exact USDC transfer to the payer, even with a different executor", async () => {
    const action = fundPayer(payer);
    expect(action.input).toEqual({ address: usdc, chainId: 1, decimals: 6, symbol: "USDC" });
    expect(action.beneficiary).toBe(payer);
    const { calls } = await action.build(2_500_001n, { executor: other, beneficiary: payer, chainId: 1 });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ to: usdc, value: 0n });
    expect(decodeFunctionData({ abi: erc20Abi, data: calls[0].data })).toEqual({
      functionName: "transfer", args: [getAddress(payer), 2_500_001n],
    });
  });

  it("refuses a substituted beneficiary, destination chain or nonpositive amount", async () => {
    const action = fundPayer(payer);
    const context = { executor: payer, beneficiary: payer, chainId: 1 } as const;
    const build = async (units: bigint, overrides = {}) => action.build(units, { ...context, ...overrides });
    await expect(build(1n, { beneficiary: other })).rejects.toThrow();
    await expect(build(1n, { chainId: 8453 })).rejects.toThrow();
    await expect(build(0n)).rejects.toThrow();
    await expect(build(-1n)).rejects.toThrow();
  });
});

it("reserves gas for the merchant separately from an external Ethereum funding transfer", () => {
  const gas = { balance: 20n, needed: 10n };
  const reserve = { chainId: 1, recipient: payer, nativeAmount: 5n } as const;
  expect(enoughCheckoutGas(gas, payer, 10n)).toBe(true);
  expect(enoughCheckoutGas(gas, payer, 11n)).toBe(false);
  expect(enoughCheckoutGas(gas, payer, 5n, undefined, true)).toBe(false);
  expect(enoughCheckoutGas(gas, payer, 5n, reserve, true)).toBe(true);
  expect(enoughCheckoutGas(gas, payer, 5n, { ...reserve, recipient: other }, true)).toBe(false);
  expect(enoughCheckoutGas(gas, payer, 5n, { ...reserve, chainId: 8453 }, true)).toBe(false);
  expect(enoughCheckoutGas(gas, payer, 11n, { ...reserve, nativeAmount: 30n }, true)).toBe(false);
});

describe("checkout link verification before funding", () => {
  afterEach(() => { vi.unstubAllGlobals(); });

  it.each([
    [false, "/api/payment/checkout/verify"],
    [true, "/api/integration-demo/payment/checkout/verify"],
  ] as const)("uses the matching signature domain for demo=%s", async (demo, path) => {
    const post = vi.fn().mockResolvedValue(Response.json({ verified: true, status: "open" }));
    vi.stubGlobal("fetch", post);
    await verifyFundingLink("signed.link", demo);
    expect(post).toHaveBeenCalledTimes(1);
    expect(post).toHaveBeenCalledWith(path, expect.objectContaining({
      method: "POST", cache: "no-store", credentials: "omit", redirect: "error",
      body: JSON.stringify({ checkoutPayload: "signed.link" }),
    }));
  });

  it.each([true, false])("requires a valid payer maximum and approval flag for demo=%s", async demo => {
    const post = vi.fn();
    vi.stubGlobal("fetch", post);
    const terms = { payerAddress: payer, payAmount: "2.5", txId: "tx", previousQuoteUuid: "quote" } as const;
    const result = { verified: true, status: "open", maximumPayAmount: "2.52", walletDepositRaw: "1520000", requiresApproval: false };
    post.mockResolvedValueOnce(Response.json(result));
    await expect(verifyFundingLink("signed.link", demo, terms)).resolves.toMatchObject({ maximumPayAmount: "2.52", walletDeposit: 1_520_000n });
    expect(JSON.parse(post.mock.calls[0][1].body)).toEqual({ checkoutPayload: "signed.link", ...terms });
    for (const change of [{ walletDepositRaw: "2520001" }, { walletDepositRaw: "-1" }, { walletDepositRaw: undefined },
      { expiresAt: Date.now() - 1 }, { requiresApproval: undefined }, { maximumPayAmount: "1e6" }]) {
      post.mockResolvedValueOnce(Response.json({ ...result, ...change }));
      await expect(verifyFundingLink("signed.link", demo, terms)).rejects.toThrow();
    }
  });

  it("requires an explicit verified open result from a successful HTTP request", async () => {
    const post = vi.fn();
    vi.stubGlobal("fetch", post);
    for (const status of [400, 410, 503]) {
      post.mockResolvedValueOnce(Response.json({ verified: true, status: "open" }, { status }));
      await expect(verifyFundingLink("signed.link", false)).rejects.toThrow();
    }
    for (const result of [{ verified: false, status: "open" }, { verified: true }, { verified: true, status: "paid" },
      { verified: true, status: "expired" }, { verified: true, status: "processing" }]) {
      post.mockResolvedValueOnce(Response.json(result));
      await expect(verifyFundingLink("signed.link", true)).rejects.toThrow();
    }
    post.mockRejectedValueOnce(new TypeError("offline"));
    await expect(verifyFundingLink("signed.link", false)).rejects.toThrow();
  });
});
