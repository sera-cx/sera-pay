import { balanceUnits } from "@shared/widget-balances";
import { normalizeDecimalAmountText } from "@/lib/decimalInput";
import { ApiError } from "@/lib/api";
import { checkoutLinkStatusSchema } from "@shared/demo/gateway";
import { getSeraPublicErrorCode, getSeraPublicErrorMessage, SERA_SERVICE_UNAVAILABLE_MESSAGE } from "@shared/demo/sera-errors";

export { SERA_NO_LIQUIDITY_MESSAGE } from "@shared/demo/sera-errors";

import { LIVE_PAYMENT_CHAIN_ID, TEST_PAYMENT_CHAIN_ID, paymentChainId } from "@shared/payment-networks";
export { LIVE_PAYMENT_CHAIN_ID, TEST_PAYMENT_CHAIN_ID } from "@shared/payment-networks";
export const SERA_RATE_UNAVAILABLE_MESSAGE = SERA_SERVICE_UNAVAILABLE_MESSAGE;

export { isSettledPaymentAmount } from "@shared/receipt-details";

/** Exchange and provider failures use fixed public copy, never upstream text. */
export function seraRateErrorMessage(error: unknown, errorCode?: string | null): string {
  return getSeraPublicErrorMessage(getSeraPublicErrorCode(errorCode) ?? getSeraPublicErrorCode(error));
}

export async function verifyCheckoutLink(encoded: string, signal: AbortSignal) {
  const response = await fetch("/api/integration-demo/payment/checkout/verify", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    credentials: "omit",
    cache: "no-store",
    redirect: "error",
    signal: AbortSignal.any([signal, AbortSignal.timeout(12_000)]),
    body: JSON.stringify({ checkoutPayload: encoded }),
  });
  if (response.status === 400) return null;
  if (!response.ok) throw new Error("Payment link verification is unavailable.");
  const result = await response.json();
  if (result?.verified !== true) throw new Error("Payment link verification is unavailable.");
  return checkoutLinkStatusSchema.parse(result.status);
}

export class PaymentApiError extends Error {
  readonly errorCode: string;
  readonly existingTransactionId?: string;

  constructor(public status: number, errorCode?: unknown, existingTransactionId?: unknown) {
    const publicCode = getSeraPublicErrorCode(errorCode) ?? "sera_unavailable";
    super(getSeraPublicErrorMessage(publicCode));
    this.name = "PaymentApiError";
    this.errorCode = publicCode;
    // This identifier is used only to recover an existing payment. Retain no
    // provider details, signatures or other response fields on public errors.
    if (publicCode === "payment_attempt_in_progress"
      && typeof existingTransactionId === "string"
      && /^[A-Za-z0-9_-]{1,128}$/.test(existingTransactionId)) {
      this.existingTransactionId = existingTransactionId;
    }
  }
}

export async function readPaymentApiJson<T>(response: Response): Promise<T> {
  let data: any;
  try {
    const text = await response.text();
    data = JSON.parse(text);
  } catch {
    throw new PaymentApiError(response.status);
  }
  if (!response.ok) {
    throw new PaymentApiError(response.status, getSeraPublicErrorCode(data), data?.detail?.txId);
  }
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    throw new PaymentApiError(response.status);
  }
  return data as T;
}

/** Only an explicit, recognized stale-quote code permits the existing retry. */
export function isQuoteStaleError(error: unknown): boolean {
  return getSeraPublicErrorCode(error) === "quote_stale";
}

const LOCAL_PAYMENT_MESSAGES = new Map([
  ["No wallet connected", "Connect your wallet to continue."],
  ["No wallet account selected", "Select an account in your wallet to continue."],
  ["Invalid payment amount", "Enter a valid payment amount."],
  ["Your wallet could not verify this token allowance.", "Your wallet could not verify this token allowance. Please try again."],
  ["Token approval failed on-chain.", "Token approval failed. Please try again."],
  ["Token approval is still pending. Please wait for it to confirm, then try again.", "Token approval is still pending. Please wait for it to confirm, then try again."],
  ["Your wallet did not return a valid token approval transaction.", "Your wallet could not confirm the approval. Please try again."],
  ["This currency changed while the payment was open. Refresh the page before paying.", "This currency changed while the payment was open. Refresh the page before paying."],
  ["Your approval does not cover the updated amount. Please try again.", "Your approval does not cover the updated amount. Please try again."],
  ["The existing Sera payment attempt is still resolving. Please retry this same payment shortly.", "Your payment is still processing. Please wait before trying again."],
]);

const walletAccessMessages = new Set([
  "Select the signed-in wallet before paying.",
  "Select the signed-in wallet and the reviewed network.",
  "Log in again before paying.",
  "Enable Sera wallet access for this network before paying.",
  "Sera could not verify your wallet access. Try again.",
  "The transfer recipient differs from the merchant on this link.",
  "This wallet cannot sign raw transactions for Sera. Use a wallet that supports eth_signTransaction.",
  "Your wallet did not return signed transaction bytes for Sera.",
  "The signed transaction differs from the reviewed request.",
  "The unsigned transaction differs from the reviewed transfer.",
  "Approval submitted. Check your wallet and wait for Sera to see the updated allowance before retrying.",
  "Sera could not build this token approval.",
  "Sera could not build a replacement approval. Check the existing token allowance in your wallet, then refresh.",
  "Sera could not build a replacement or reset for this token allowance. Clear the existing allowance in your wallet, then refresh.",
  "Sera returned invalid wallet funding terms for this quote.",
  "The signed approval may have been submitted. Check your wallet before approving again.",
  "Enable browser session storage to submit a payment safely.",
]);

export function paymentFailureMessage(error: any): string {
  if (error instanceof ApiError && error.status === 401
    && /^(?:Dashboard session expired\. Please sign in again\.|Dashboard session expired\. Reconnecting your wallet workspace\.)$/.test(error.message)) {
    return error.message;
  }
  const publicCode = getSeraPublicErrorCode(error);
  if (error instanceof PaymentApiError || error instanceof ApiError || publicCode || error?.errorCode) {
    return getSeraPublicErrorMessage(publicCode);
  }
  const message = typeof error?.message === "string" ? error.message : "";
  if (error?.code === 4001 || error?.cause?.code === 4001 || error?.code === "ACTION_REJECTED"
    || /user (?:rejected|denied)|request (?:rejected|denied)|transaction cancel(?:led|ed)/i.test(message)) {
    return "Transaction cancelled.";
  }
  if (/gas limit too high|gas required exceeds allowance|execution reverted|transaction is likely to fail|transfer simulation failed/i.test(message)) {
    return "Transaction simulation failed. Please check your token balance and network gas, then try again.";
  }
  if (error?.code === 4902 || /wallet_addEthereumChain|wallet_switchEthereumChain|unrecognized chain|unsupported chain/i.test(message)) {
    return "Please add or switch to the payment network in your wallet, then try again.";
  }
  if (/string did not match the expected pattern|Load failed|URI malformed|invalid url|Failed to construct 'URL'/i.test(message)) {
    return "Your wallet browser could not open this payment request. Please try Connect existing wallet, or open the browser payment QR.";
  }
  if (walletAccessMessages.has(message)) return message;
  return LOCAL_PAYMENT_MESSAGES.get(message) ?? SERA_SERVICE_UNAVAILABLE_MESSAGE;
}

/**
 * Ethereum mainnet is the only production payment chain. Sepolia is reachable
 * only when the merchant's saved Sera config explicitly says `mode: "test"`.
 *
 * Everything else — an unsaved config (which the database defaults to "mock"),
 * a config request that has not resolved yet, or a stale chain id persisted by
 * wagmi in the browser — resolves to mainnet. The previous default sent all of
 * those cases to Sepolia, so merchants silently minted testnet QR codes while
 * their wallet was on Ethereum.
 */
function normalizeCheckoutChainId(value: unknown): number | undefined | null {
  if (value == null) return undefined;
  return paymentChainId(value);
}

export interface OrderItem {
  id: string;    // menu item id
  n: string;     // name
  p: string;     // price (per unit)
  q: number;     // quantity
  c?: string;    // coin/currency symbol (optional, falls back to req.receiveCoin)
}

export interface PaymentRequest {
  qrRequestId?: string;
  requiresPayerLogin?: boolean;
  merchantWallet?: string;
  receiverAddress: string;
  receiveCoin: string;
  receiveToken?: { address: string; decimals: number };
  amount?: string;
  chainId?: number;
  merchantName?: string;
  merchantNameIsCustom?: boolean;
  merchantIcon?: string;
  payCoin?: string;
  payToken?: { address: string; decimals: number };
  payAmount?: string;
  swap?: boolean;
  description?: string;
  expiresAt?: number; // Unix timestamp ms
  singleUse?: boolean;
  paymentIntentId?: string;
  orderId?: string;
  orderItems?: OrderItem[]; // itemised order from menu
  menuName?: string;        // menu name for receipt display
  menuSlug?: string;
  _n?: string;
}

function fromBase64Url(b64url: string): string {
  let b64 = b64url.replace(/-/g, "+").replace(/_/g, "/");
  while (b64.length % 4) b64 += "=";
  return b64;
}

/** UTF-8-safe base64 encode (handles CJK, emoji, etc.) */
function base64ToUtf8(b64: string): string {
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return new TextDecoder().decode(bytes);
}

export function decodePaymentRequest(encoded: string): PaymentRequest | null {
  try {
    // Try UTF-8-safe decode first, fall back to legacy raw atob for old links
    let data: string;
    try {
      data = base64ToUtf8(fromBase64Url(encoded));
    } catch {
      data = atob(fromBase64Url(encoded));
    }
    const parsed = JSON.parse(data);
    if (!parsed.receiverAddress || !parsed.receiveCoin) return null;
    const chainId = normalizeCheckoutChainId(parsed.chainId);
    if (chainId === null) return null;
    return {
      ...parsed,
      chainId,
      amount: parsed.amount ? normalizeDecimalAmountText(parsed.amount) || undefined : undefined,
      payAmount: parsed.payAmount ? normalizeDecimalAmountText(parsed.payAmount) || undefined : undefined,
      orderItems: Array.isArray(parsed.orderItems)
        ? parsed.orderItems.map((item: OrderItem) => ({ ...item, p: normalizeDecimalAmountText(item.p) || item.p }))
        : parsed.orderItems,
    };
  } catch {
    return null;
  }
}

export interface DecodedCheckout {
  request: PaymentRequest;
  /**
   * Whether the link segment carries a server signature. The browser cannot
   * verify the HMAC (the key never leaves the server) — it only sees whether
   * one is present. The server performs the real verification when the
   * checkout pays, and the checkout refuses to render unsigned links.
   */
  signed: boolean;
}

/**
 * Splits a `/pay/demo/:encoded` segment into the request and its signature part.
 * A signed segment is `<base64url body>.<base64url signature>`; base64url
 * never contains a dot, so the last dot is an unambiguous separator.
 */
export function decodeCheckoutPayload(encoded: string): DecodedCheckout | null {
  if (!encoded) return null;
  const separator = encoded.lastIndexOf(".");
  if (separator <= 0) {
    const request = decodePaymentRequest(encoded);
    return request ? { request, signed: false } : null;
  }
  const body = encoded.slice(0, separator);
  const signature = encoded.slice(separator + 1);
  const request = decodePaymentRequest(body);
  if (!request) return null;
  return { request, signed: /^[A-Za-z0-9_-]{43,}$/.test(signature) };
}

export interface SeraSwapPreflightRequest {
  receiverAddress: string;
  payCoin: string;
  receiveCoin: string;
  receiveAmount: string;
  estimatedPayAmount: string;
  chainId?: number;
}

export interface SeraSwapPreflightResponse {
  executable: true;
  chainId: number;
  toAddress: string;
  payCoin: string;
  receiveCoin: string;
  requestedPayAmount: string;
  quotedPayAmount?: string;
  maximumPayAmount: string;
  targetReceiveAmount: string;
  minimumReceiveAmount: string;
  requiresCustomerRequote: boolean;
  direct?: boolean;
}

/**
 * Confirms that Sera can execute this exact conversion before a merchant can
 * sign or expose its checkout QR. The quote is deliberately disposable: the
 * payer obtains and signs a fresh quote on PayPage.
 */
export async function requestSeraSwapPreflight(
  request: SeraSwapPreflightRequest,
  post: (body: SeraSwapPreflightRequest) => Promise<SeraSwapPreflightResponse>,
): Promise<SeraSwapPreflightResponse> {
  const expectedPayCoin = request.payCoin.trim().toUpperCase();
  const expectedReceiveCoin = request.receiveCoin.trim().toUpperCase();
  const expectedReceiveAmount = normalizeDecimalAmountText(request.receiveAmount);
  const expectedPayAmount = normalizeDecimalAmountText(request.estimatedPayAmount);
  const expectedChainId = request.chainId ?? LIVE_PAYMENT_CHAIN_ID;
  const response = await post({
    receiverAddress: request.receiverAddress,
    payCoin: expectedPayCoin,
    receiveCoin: expectedReceiveCoin,
    receiveAmount: expectedReceiveAmount,
    estimatedPayAmount: expectedPayAmount,
    chainId: expectedChainId,
  });

  if (!response || typeof response !== "object") {
    throw new ApiError(502, SERA_SERVICE_UNAVAILABLE_MESSAGE, "invalid_quote");
  }
  const responsePayAmount = normalizeDecimalAmountText(String(response.requestedPayAmount || ""));
  const responseReceiveAmount = normalizeDecimalAmountText(String(response.targetReceiveAmount || ""));
  if (
    response.executable !== true
    || String(response.payCoin || "").toUpperCase() !== expectedPayCoin
    || String(response.receiveCoin || "").toUpperCase() !== expectedReceiveCoin
    || Number(response.chainId) !== expectedChainId
    || String(response.toAddress || "").toLowerCase() !== request.receiverAddress.trim().toLowerCase()
    || responsePayAmount !== expectedPayAmount
    || responseReceiveAmount !== expectedReceiveAmount
  ) {
    throw new ApiError(502, SERA_SERVICE_UNAVAILABLE_MESSAGE, "invalid_quote");
  }
  return response;
}

/**
 * Describes what the merchant actually ends up holding.
 *
 * Only a Sera swap converts the currency, and a swap needs the payer's signed
 * intent. A direct ERC-20 transfer moves the payer's own coin, so the merchant
 * receives THAT coin — the receive coin is merely the currency the price was
 * quoted in. Claiming "Received in 100 MYRT" for a direct transfer would tell
 * the merchant they are getting a currency that never arrives.
 */
export function getCrossCurrencyReceiveLabel(
  payCoin: string | null | undefined,
  receiveCoin: string | null | undefined,
  receiveAmount?: string | null,
  settlesViaSwap = false,
): string | null {
  const normalizedPayCoin = String(payCoin || "").trim().toUpperCase();
  const normalizedReceiveCoin = String(receiveCoin || "").trim().toUpperCase();
  if (!normalizedPayCoin || !normalizedReceiveCoin || normalizedPayCoin === normalizedReceiveCoin) return null;

  const normalizedAmount = normalizeDecimalAmountText(String(receiveAmount || ""));
  const pricedAs = `${normalizedAmount ? `${normalizedAmount} ` : ""}${normalizedReceiveCoin}`;
  return settlesViaSwap
    ? `Received in ${pricedAs}`
    : `Priced at ${pricedAs} · merchant receives ${normalizedPayCoin}`;
}

export function parseAmountToRaw(amount: string, decimals: number): bigint {
  const normalized = amount.trim();
  if (!/^\d+(\.\d+)?$/.test(normalized) || parseFloat(normalized) <= 0) return 0n;
  const parts = normalized.split(".");
  const intPart = parts[0] || "0";
  const meaningfulFraction = (parts[1] || "").replace(/0+$/, "");
  if (meaningfulFraction.length > decimals) {
    throw new Error(`Amount exceeds the token's ${decimals}-decimal precision.`);
  }
  const fracPart = meaningfulFraction.padEnd(decimals, "0");
  const scale = 10n ** BigInt(decimals);
  return BigInt(intPart) * scale + BigInt(fracPart);
}

export function swapWalletDeposit(maximum: unknown, deposit: unknown): bigint {
  const cap = balanceUnits.safeParse(maximum);
  const funding = balanceUnits.safeParse(deposit);
  if (!cap.success || !funding.success || BigInt(cap.data) === 0n || BigInt(funding.data) > BigInt(cap.data)) {
    throw new Error("Sera returned invalid wallet funding terms for this quote.");
  }
  return BigInt(funding.data);
}
