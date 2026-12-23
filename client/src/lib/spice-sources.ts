import { getTokenByAddress, getTokenBySymbol, requireViemChain } from "@spicenet-io/spiceflow-core";
import type { Action, Asset } from "@spicenet-io/spiceflow-ui";
import { encodeFunctionData, erc20Abi, isAddressEqual, zeroAddress, type Address } from "viem";
import { ethereumUsdc } from "./checkout-funding";
import { fundingChains } from "./checkout-chains";

// Only the registered USDG contract on Robinhood can use this exception.
// Sera still handles the merchant's conversion from Ethereum USDC.
const robinhood = 4663;
const usdg = "0x5fc5360d0400a0fd4f2af552add042d716f1d168";

export function checkoutFundingToken(chainId: number) {
  const symbol = chainId === robinhood ? "USDG" : "USDC";
  const token = getTokenBySymbol(symbol, chainId);
  if (token?.equivalenceGroup !== "USDC" || token.symbol !== symbol) return;
  if (chainId === robinhood && (token.address.toLowerCase() !== usdg || token.decimals !== 6)) return;
  return token;
}

const fundingTokens = new Set(["USDC", "ETH", "cbETH", "WBTC", "cBTC", "WCBTC", "HYPE", "WHYPE", "KNTQ", "ARB"]);
export function eligibleFundingSource(asset: Asset, payer: Address) {
  if (!fundingChains.includes(asset.chainId) || asset.location === "rollup" || asset._source === "spice" ||
      !asset.owner || !isAddressEqual(asset.owner, payer) || asset.balance <= 0n ||
      asset.balanceError || asset.balanceStatus === "stale") return false;
  const fundingToken = checkoutFundingToken(asset.chainId);
  if (!fundingToken) return false;
  if (asset.chainId === robinhood) {
    return !asset.isNative && asset.symbol === fundingToken.symbol && asset.decimals === fundingToken.decimals &&
      asset.address.toLowerCase() === usdg;
  }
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
