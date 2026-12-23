import { createPublicClient, formatUnits, http, isAddress, parseUnits, erc20Abi, zeroAddress, type Address } from "viem";
import { mainnet } from "viem/chains";
import { mainnetRpc } from "./checkout-chains";
import type { Stablecoin } from "./stablecoins";

export const ethereumUsdc = {
  address: "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48",
  chainId: 1, decimals: 6, symbol: "USDC",
} as const;

const ethereum = createPublicClient({ chain: mainnet, transport: http(mainnetRpc, { retryCount: 1, timeout: 10000 }) });

export function isCheckoutUsdc(coin: Pick<Stablecoin, "symbol" | "contractAddress" | "decimals">) {
  return coin.symbol === ethereumUsdc.symbol && coin.decimals === ethereumUsdc.decimals &&
    coin.contractAddress.toLowerCase() === ethereumUsdc.address;
}

export function checkoutTarget(payer: string, amount: string | null) {
  if (!isAddress(payer, { strict: false }) || payer.toLowerCase() === zeroAddress ||
      !amount || !/^\d{1,7}(?:\.\d{0,6})?$/.test(amount)) return null;
  const units = parseUnits(amount, 6);
  if (units <= 0n || units > 1_000_000_000_000n) return null;
  return { payer: payer.toLowerCase() as Address, units };
}

export async function readCheckoutBalance(payer: Address) {
  return ethereum.readContract({
    address: ethereumUsdc.address, abi: erc20Abi, functionName: "balanceOf", args: [payer],
  });
}

export async function verifyFundingLink(encoded: string, demo: boolean) {
  const response = await fetch(demo ? "/api/integration-demo/payment/checkout/verify" : "/api/payment/checkout/verify", {
    method: "POST", headers: { "Content-Type": "application/json" }, credentials: "omit", cache: "no-store",
    redirect: "error", signal: AbortSignal.timeout(12000), body: JSON.stringify({ checkoutPayload: encoded }),
  });
  if (!response.ok) throw new Error("Could not verify this payment link. Check the link before funding.");
  const check = await response.json();
  if (check?.verified !== true || check.status !== "open") throw new Error("This payment link is no longer open.");
}

export function amountLabel(units: bigint) {
  return formatUnits(units, ethereumUsdc.decimals);
}
