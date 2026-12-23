import { getTokenByAddress, getTokenBySymbol, requireViemChain } from "@spicenet-io/spiceflow-core";
import type { Action, Asset } from "@spicenet-io/spiceflow-ui";
import { encodeFunctionData, erc20Abi, isAddressEqual, zeroAddress, type Address } from "viem";
import { ethereumUsdc } from "./checkout-funding";
import { fundingChains } from "./checkout-chains";

// Only move the same stablecoin, or buy USDC with a non-stable asset.
// Sera handles the conversion between the payer's and merchant's stablecoins.
const fundingTokens = new Set(["USDC", "ETH", "cbETH", "WBTC", "cBTC", "WCBTC", "HYPE", "WHYPE", "KNTQ", "ARB"]);
export function eligibleFundingSource(asset: Asset, payer: Address) {
  if (!fundingChains.includes(asset.chainId) || asset.location === "rollup" || asset._source === "spice" ||
      !asset.owner || !isAddressEqual(asset.owner, payer) || asset.balance <= 0n ||
      asset.balanceError || asset.balanceStatus === "stale") return false;
  // The SDK prefers registered USDC for cross-chain funding, then falls back
  // to a different stablecoin (e.g. USDG on Robinhood), even for native ETH.
  if (asset.chainId !== 1 && getTokenBySymbol("USDC", asset.chainId)?.equivalenceGroup !== "USDC") return false;
  if (asset.isNative) {
    const native = requireViemChain(asset.chainId).nativeCurrency;
    return asset.symbol === native.symbol && asset.decimals === native.decimals &&
      [zeroAddress, "0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee"].includes(asset.address.toLowerCase());
  }
  const registered = getTokenByAddress(asset.address, asset.chainId);
  return !!registered && registered.decimals === asset.decimals && registered.symbol === asset.symbol &&
    fundingTokens.has(registered.symbol) && !(asset.chainId === 1 && registered.symbol === "USDC");
}

export function fundPayer(payer: Address): Action {
  return {
    input: ethereumUsdc, key: payer, beneficiary: payer,
    build(raw, { beneficiary, chainId }) {
      if (chainId !== 1 || !isAddressEqual(beneficiary, payer) || raw <= 0n) throw new Error("Check the funding amount and wallet.");
      return { calls: [{
        to: ethereumUsdc.address, value: 0n,
        data: encodeFunctionData({ abi: erc20Abi, functionName: "transfer", args: [payer, raw] }),
      }] };
    },
  };
}
