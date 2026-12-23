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

export type QuoteRefresh = { txId: string; previousQuoteUuid: string };

export type FundingTerms = Partial<QuoteRefresh> & {
  payerAddress: Address;
  payAmount: string;
  receiveAmount?: string;
};

export async function verifyFundingLink(encoded: string, demo: boolean, terms?: FundingTerms) {
  const response = await fetch(demo ? "/api/integration-demo/payment/checkout/verify" : "/api/payment/checkout/verify", {
    method: "POST", headers: { "Content-Type": "application/json" }, credentials: "omit", cache: "no-store",
    redirect: "error", signal: AbortSignal.timeout(12000), body: JSON.stringify({ checkoutPayload: encoded, ...terms }),
  });
  if (!response.ok) {
    if (response.status === 410 || response.status === 409) throw new Error("This payment link is closed or has a payment in progress.");
    if (response.status === 400) throw new Error("Sera could not verify this amount. Check the amount or request a new link.");
    throw new Error("Could not verify this payment link. Check the link before funding.");
  }
  const check = await response.json();
  if (check?.verified !== true || check.status !== "open") throw new Error("This payment link is no longer open.");
  if (check.expiresAt != null && (!Number.isSafeInteger(check.expiresAt) || check.expiresAt <= Date.now())) {
    throw new Error("This payment link or quote has expired. Refresh before funding.");
  }
  const maximum = terms && typeof check.maximumPayAmount === "string" && checkoutTarget(terms.payerAddress, check.maximumPayAmount);
  const walletDeposit = typeof check.walletDepositRaw === "string" && /^\d{1,13}$/.test(check.walletDepositRaw)
    ? BigInt(check.walletDepositRaw) : undefined;
  if (terms && (typeof check.requiresApproval !== "boolean" || !maximum || walletDeposit == null || walletDeposit > maximum.units)) {
    throw new Error("Sera could not verify the payment amount.");
  }
  return {
    walletDeposit,
    maximumPayAmount: check.maximumPayAmount as string | undefined,
    requiresApproval: check.requiresApproval === true,
    expiresAt: check.expiresAt as number | undefined,
  };
}

export function amountLabel(units: bigint) {
  return formatUnits(units, ethereumUsdc.decimals);
}

// The merchant transfer is a separate Ethereum transaction. Before the USDC
// arrives, the token contract can reject an estimate for insufficient tokens.
// Budget 100k gas for the transfer or approval at the current mainnet gas price.
export async function readCheckoutGas(payer: Address) {
  const [balance, price] = await Promise.all([
    ethereum.getBalance({ address: payer }), ethereum.getGasPrice(),
  ]);
  if (price <= 0n) throw new Error("Could not verify the Ethereum gas price.");
  return { balance, needed: price * 100_000n };
}

export type CheckoutGas = Awaited<ReturnType<typeof readCheckoutGas>>;

export function enoughCheckoutGas(
  gas: CheckoutGas | undefined, payer: Address, nativeDebit: bigint,
  reserve?: { chainId: number; recipient: Address; nativeAmount: bigint },
  externalEthereumTransfer = false,
) {
  if (!gas) return true;
  const additional = reserve?.chainId === 1 && reserve.recipient.toLowerCase() === payer.toLowerCase()
    ? reserve.nativeAmount : 0n;
  // An external Ethereum source first sends funds to the SDK wallet.
  // Its gas must be available before any top-up can arrive.
  const transferGas = externalEthereumTransfer ? gas.needed : 0n;
  return gas.balance >= nativeDebit + transferGas &&
    gas.balance + additional >= nativeDebit + transferGas + gas.needed;
}
