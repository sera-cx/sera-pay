import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { getTokenBySymbol, getTokensForChain, requireViemChain } from "@spicenet-io/spiceflow-core";
import type { Asset, SupplyFeeQuote, UseActionResult } from "@spicenet-io/spiceflow-ui";
import { zeroAddress } from "viem";
import SpiceFeeReview from "../client/src/components/SpiceFeeReview";
import { ethereumUsdc } from "../client/src/lib/checkout-funding";
import { fundingChains } from "../client/src/lib/checkout-chains";
import { eligibleFundingSource } from "../client/src/lib/spice-sources";
import { reviewFundingFees } from "../client/src/lib/spice-fees";

vi.mock("@spicenet-io/spiceflow-ui", () => ({
  getChainName: (id: number) => id === 1 ? "Ethereum" : "Base",
  assetPositionId: (asset: Asset) => [asset.chainId, asset.location, asset.owner, asset.address].join(":"),
}));

const payer = "0x1111111111111111111111111111111111111111";
const linked = "0x2222222222222222222222222222222222222222";
const eth: Asset = {
  owner: payer, location: "embedded", _source: "wallet", chainId: 1, address: zeroAddress,
  name: "Ether", symbol: "ETH", isNative: true, decimals: 18, balance: 10n ** 18n,
  balanceFormatted: 1, balanceUsd: 2000,
};
const external: Asset = { ...eth, location: "external" };
const base: Asset = { ...external, chainId: 8453 };
const dollars: Asset = { ...eth, ...ethereumUsdc, isNative: false, balance: 2_500_000n };
const preview = {
  symbol: "USDC", decimals: 6, gasFee: 50_000n, spicenetFee: 20_000n,
  grossAmount: 10_070_000n, netAmount: 10_000_000n, gasQuoteSource: "estimated" as const,
};
const plan: SupplyFeeQuote = {
  sourceSpendCap: 5_000_000_000_000_000n, destinationAmount: 10_000_000n, preview, feeEstimate: null,
};
const gas = {
  chainId: 1, recipient: payer, balance: 0n, incoming: 0n, transactionGas: 10n ** 13n,
  nativeAmount: 10n ** 14n, currentTransactions: 0, currentValue: 0n, feeAmount: 200_000n,
  feeToken: ethereumUsdc.address, calls: [],
} as const;
function html(source: Asset, quote: SupplyFeeQuote, extras: Partial<UseActionResult["fees"]> = {}) {
  const fees = { ...quote, ...extras } as UseActionResult["fees"];
  return renderToStaticMarkup(React.createElement(SpiceFeeReview, { source, fees, embedded: linked }));
}
function balanceCharge(asset: Asset): SupplyFeeQuote {
  return { ...plan, fundingSource: { kind: "balance", token: asset.address, asset, amount: asset.balance }, proceedsUsed: 70_000n };
}

describe("checkout funding source policy", () => {
  it("limits Robinhood to USDG and keeps native assets available on the other eight networks", () => {
    expect(fundingChains).toContain(4663);
    expect(getTokensForChain(4663).filter(t => t.equivalenceGroup === "USDC").map(t => t.symbol)).toEqual(["USDG"]);
    for (const chainId of fundingChains) {
      const native = { ...eth, chainId, symbol: requireViemChain(chainId).nativeCurrency.symbol };
      expect(eligibleFundingSource(native, payer)).toBe(chainId !== 4663);
    }
    expect(eligibleFundingSource({ ...eth, symbol: "USDC" }, payer)).toBe(false);
  });

  it.each([1, 56, 137, 143, 4114, 4663, 8453, 42161, 99901])("reviews the registered funding route from chain %i", chainId => {
    expect(fundingChains).toContain(chainId);
    const symbol = chainId === 4663 ? "USDG" : "USDC";
    const token = getTokenBySymbol(symbol, chainId)!;
    const source: Asset = chainId === 1 ? external : { ...external, chainId, symbol, isNative: false,
      address: token.address, decimals: token.decimals, balance: 35n * 10n ** BigInt(token.decimals) };
    const cap = chainId === 1 ? plan.sourceSpendCap! : 101n * 10n ** BigInt(token.decimals - 1);
    const quote = { ...plan, sourceSpendCap: cap, preview: { ...preview, gasFee: 80_000n } };
    const fees = { ...quote, source: chainId === 1 ? null : { chainId, symbol, decimals: token.decimals,
      address: token.address, gasFee: 30_000n, spicenetFee: 0n } } as UseActionResult["fees"];
    expect(reviewFundingFees(quote, source, payer, linked)).toBeNull();
    expect(reviewFundingFees(fees, source, payer, linked)).toBeNull();
    if (!fees.source) return;
    const markup = html(source, quote, { source: fees.source });
    expect(markup).toContain("10.1 " + symbol);
    expect(markup).toContain("0.08 USDC");
    for (const change of [{ symbol: symbol === "USDG" ? "USDC" : "USDG" }, { address: linked }, { chainId: 1 }, { decimals: 8 }]) {
      expect(reviewFundingFees({ ...fees, source: { ...fees.source, ...change } }, source, payer, linked)).toMatch(/unsupported/);
    }
  });

  it("blocks spending the payer's invoice USDC on fees or gas", () => {
    expect(reviewFundingFees(balanceCharge(dollars), eth, payer, payer)).toMatch(/reserved/);
    const reserve = { ...gas, feeAmount: 0n, fundingSource: { asset: dollars, token: dollars.address, amount: 200_000n } };
    expect(reviewFundingFees({ ...plan, externalGasReserve: reserve }, eth, payer, payer)).toMatch(/reserved/);
  });

  it("rejects a linked wallet debit and off-policy stablecoin conversion even when a native source is selected", () => {
    const fee = balanceCharge({ ...eth, owner: linked });
    expect(reviewFundingFees(fee, external, payer, linked)).toMatch(/another wallet/);
    const usdt: Asset = { ...dollars, symbol: "USDT", address: "0xdac17f958d2ee523a2206206994597c13d831ec7" };
    const swap = { tokenIn: usdt.address, tokenOut: dollars.address, amountInMax: 80_000n, amountOut: 70_000n, sourceAmountMax: 80_000n };
    expect(reviewFundingFees({ ...balanceCharge(usdt), fundingConversion: swap }, eth, payer, payer)).toMatch(/unsupported/);
    expect(reviewFundingFees({ ...plan, fundingConversion: swap }, eth, payer, payer)).toMatch(/unsupported/);
    const reserve = { ...gas, feeAmount: 0n, fundingSource: { asset: { ...eth, owner: linked }, token: eth.address, amount: gas.nativeAmount } };
    expect(reviewFundingFees({ ...plan, externalGasReserve: reserve }, base, payer, linked)).toMatch(/another wallet/);
    expect(reviewFundingFees({ ...plan, externalGasReserve: { ...gas, feeToken: usdt.address } }, base, payer, linked)).toMatch(/unsupported/);
  });

  it("keeps sponsored local quotes and labels local gas in source units", () => {
    const quote = { ...plan, preview: { ...preview, feePayer: "relayer" as const },
      externalGasReserve: { ...gas, feeToken: zeroAddress, feeAmount: gas.nativeAmount, calls: [] } };
    expect(reviewFundingFees(quote, external, payer, linked)).toBeNull();
    const markup = html(external, quote);
    expect(markup).toContain("Funding fees paid by the relayer");
    expect(markup).toContain("0.07 USDC");
    expect(markup).toContain("0.005 ETH");
    expect(markup).toContain("0.0001 ETH");
    expect(markup).toContain(payer);
    expect(markup).toContain(linked);
    expect(markup).toContain("wrapped token");
  });

  it("separates remote gas purchases without adding the source gas twice", () => {
    const quote = { ...plan, preview: { ...preview, gasFee: 250_000n }, externalGasReserve: { ...gas, calls: [] } };
    const source = { chainId: 8453, symbol: "USDC", decimals: 6, address: "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913",
      gasFee: 30_000n, spicenetFee: 0n } as const;
    expect(reviewFundingFees(quote, base, payer, linked)).toBeNull();
    const fees = { ...quote, source } as UseActionResult["fees"];
    expect(reviewFundingFees(fees, base, payer, linked)).toBeNull();
    expect(reviewFundingFees({ ...fees, source: { ...source, symbol: "USDG" } }, base, payer, linked)).toMatch(/unsupported/);
    const markup = html(base, quote, { source });
    for (const value of ["0.05 USDC", "0.02 USDC", "0.2 USDC"]) expect(markup).toContain(value);
    expect(markup).not.toContain("0.03 USDC");
    expect(markup).not.toContain("0.25 USDC");
  });

  it("shows the maximum fee conversion debit, not the entire position balance", () => {
    const wbtc: Asset = { ...eth, symbol: "WBTC", address: "0x2260fac5e5542a773aa44fbcfedf7c193bc2c599", decimals: 8,
      isNative: false, balance: 5_000_000n };
    const quote = { ...balanceCharge(wbtc), fundingConversion: {
      tokenIn: wbtc.address, tokenOut: dollars.address, amountInMax: 100n, amountOut: 80_000n, sourceAmountMax: 100n,
    } };
    expect(reviewFundingFees(quote, eth, payer, payer)).toBeNull();
    expect(html(eth, quote)).toContain("0.000001 WBTC");
    expect(html(eth, quote)).not.toContain("0.05 WBTC");
    expect(html(wbtc, quote)).toContain("For fees, included above");
  });
});
