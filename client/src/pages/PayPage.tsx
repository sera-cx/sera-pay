import { checkoutAttemptStatus, orderReceiveTarget, originalSwapInput } from "@/lib/checkout-attempt";
import { CheckoutFunding } from "@/components/CheckoutFunding";
import React, { useState, useEffect, useRef, useCallback } from "react";
import { useParams } from "wouter";
import { getOwnedWalletSelection } from "@/lib/owned-wallet";
import { assertSeraSigner, getSeraWalletProvider } from "@/lib/sera-signer";
import { readCheckoutBalance, verifyFundingLink } from "@/lib/checkout-funding";
import { useActiveWallet, usePrivy, useWallets } from "@privy-io/react-auth";
import { formatUnits, parseUnits } from "viem";
import { ChevronDown, ChevronRight, Wallet } from "lucide-react";
import { type Stablecoin } from "@/lib/stablecoins";
import { decodeCheckoutPayload, getCrossCurrencyReceiveLabel, isQuoteStaleError, LIVE_PAYMENT_CHAIN_ID, PaymentApiError, paymentFailureMessage, readPaymentApiJson, seraRateErrorMessage, TEST_PAYMENT_CHAIN_ID, type PaymentRequest } from "@/lib/payment";
import { buildClientAppUrl } from "@/lib/app-url";
import { getCurrencyRate, loadSeraCurrencies, type SeraCurrency } from "@/lib/currencyCalculator";
import { formatDecimalAmount, limitDecimalPlaces, normalizeDecimalAmountText } from "@/lib/decimalInput";
import { SeraPayHeader } from "@/components/SeraPayHeader";
import { StablecoinLogo } from "@/components/StablecoinLogo";
import { detectLocale, getTranslations, RTL_LOCALES } from "@/lib/i18n";
import jsPDF from "jspdf";
import { getReceiptInitial, getReceiptLogo, prepareReceiptLogo } from "@/lib/receipt-branding";

const font = "-apple-system, BlinkMacSystemFont, 'SF Pro Display', 'Inter', sans-serif";

const CHAIN_NAMES: Record<number, string> = {
  1: "Ethereum", 11155111: "Sepolia",
};

function HeaderNetworkBadge({ isTestnet }: { isTestnet: boolean }) {
  return (
    <span style={{
      display: "inline-flex",
      alignItems: "center",
      gap: 6,
      height: 30,
      padding: "0 10px",
      borderRadius: 999,
      border: "1px solid rgba(10,31,26,0.08)",
      background: "#fff",
      color: "rgba(10,31,26,0.72)",
      fontSize: 11,
      fontWeight: 750,
      whiteSpace: "nowrap",
      flexShrink: 0,
      boxShadow: "0 1px 8px rgba(10,31,26,0.04)",
    }}>
      <span style={{ width: 7, height: 7, borderRadius: "50%", background: isTestnet ? "#FFB020" : "#00C896" }} />
      Network: {isTestnet ? "Testnet" : "Live"}
    </span>
  );
}

const RATE_TTL_SECONDS = 60; // 1 minute before rate expires
const PAYMENT_ATTEMPT_MAX_MS = 5 * 60 * 1000;
const MAX_SWAP_QUOTE_RETRIES = 5;

function formatTokenAmount(value: number) {
  if (!Number.isFinite(value)) return "0.00";
  return formatDecimalAmount(value) || "0.00";
}

function parseDisplayAmount(value?: string | null) {
  const parsed = Number(String(value ?? "").replace(/[~,]/g, ""));
  return Number.isFinite(parsed) ? parsed : NaN;
}

/**
 * EIP-747 `wallet_watchAsset`.
 *
 * An EIP-681 payment URI carries only the contract address — there is no field
 * for the symbol or decimals. A wallet that does not already carry the token in
 * its own list therefore renders the request as "Unknown" (MetaMask) or "Add a
 * currency and try again" (OKX), even though the URI is perfectly valid. Only
 * a handful of the Sera currencies ship in wallets' bundled lists, so for the
 * rest this call is the supported way to register the token. Once accepted, the
 * wallet names the token correctly for this account from then on.
 */
async function addTokenToWallet(
  provider: any,
  token: { address: string; symbol: string; decimals: number; image?: string },
): Promise<boolean> {
  const added = await provider.request({
    method: "wallet_watchAsset",
    params: {
      type: "ERC20",
      options: {
        address: token.address,
        // Send the registry symbol verbatim. Truncating it here can only
        // manufacture a mismatch against the symbol the wallet reads from the
        // contract — which is a hard rejection, not a graceful shortening —
        // and wallets apply their own display limits after reconciling anyway.
        symbol: token.symbol,
        decimals: token.decimals,
        ...(token.image ? { image: token.image } : {}),
      },
    },
  });
  // EIP-747 returns `true` on success and `false` when the user declines.
  // Anything else (undefined/null from a wallet that ignores the method) is
  // not evidence the token was added, so it must not be reported as success.
  return added === true;
}

async function getWalletTokenAllowance(provider: any, tokenAddress: string, walletAddress: string, spenderAddress: string): Promise<bigint> {
  const data = `0xdd62ed3e${walletAddress.slice(2).padStart(64, "0")}${spenderAddress.slice(2).padStart(64, "0")}`;
  const result = await provider.request({
    method: "eth_call",
    params: [{ to: tokenAddress, data }, "latest"],
  });
  if (typeof result !== "string" || !/^0x[0-9a-fA-F]+$/.test(result)) {
    throw new Error("Your wallet could not verify this token allowance.");
  }
  return BigInt(result);
}

async function waitForWalletTransaction(provider: any, txHash: string, timeoutMs = 120_000) {
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeoutMs) {
    const receipt = await provider.request({ method: "eth_getTransactionReceipt", params: [txHash] });
    if (receipt) {
      if (receipt.status === "0x0" || receipt.status === 0 || receipt.status === "0") {
        throw new Error("Token approval failed on-chain.");
      }
      return receipt;
    }
    await new Promise((resolve) => setTimeout(resolve, 1_500));
  }
  throw new Error("Token approval is still pending. Please wait for it to confirm, then try again.");
}

async function approveWalletToken(
  provider: any,
  tokenAddress: string,
  walletAddress: string,
  spenderAddress: string,
  amount: bigint,
  chainId: number,
) {
  const data = `0x095ea7b3${spenderAddress.slice(2).padStart(64, "0")}${amount.toString(16).padStart(64, "0")}`;
  const transaction = {
    from: walletAddress,
    to: tokenAddress,
    data,
    chainId: `0x${chainId.toString(16)}`,
  };
  await provider.request({ method: "eth_estimateGas", params: [transaction] });
  await assertSeraSigner(provider, walletAddress, chainId);
  const txHash = await provider.request({ method: "eth_sendTransaction", params: [transaction] });
  if (typeof txHash !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(txHash)) {
    throw new Error("Your wallet did not return a valid token approval transaction.");
  }
  await waitForWalletTransaction(provider, txHash);
}

function isWalletCancellation(error: any): boolean {
  if (error instanceof PaymentApiError) return false;
  const message = String(error?.message || error?.cause?.message || error || "");
  return error?.code === 4001 || error?.cause?.code === 4001 || error?.code === "ACTION_REJECTED"
    || /user (?:rejected|denied)|request (?:rejected|denied)|transaction cancel(?:led|ed)/i.test(message);
}

function sameTypedData(a: unknown, b: unknown): boolean {
  try {
    return JSON.stringify(a) === JSON.stringify(b);
  } catch {
    return false;
  }
}

async function totalOrderItemsInCoin(
  items: Array<{ p: string; q: number; c?: string }>,
  fallbackCoin: string,
  targetCoin: string,
  chainId?: number,
) {
  let total = 0;
  const convertedCoins = new Set<string>();
  const rateCache = new Map<string, number>();
  for (const item of items) {
    const sourceCoin = (item.c || fallbackCoin).toUpperCase();
    const lineTotal = Number(item.p) * item.q;
    if (!Number.isFinite(lineTotal)) continue;
    if (sourceCoin === targetCoin) {
      total += lineTotal;
      continue;
    }
    const pair = `${sourceCoin}:${targetCoin}`;
    let rate = rateCache.get(pair);
    if (!rate) {
      rate = (await getCurrencyRate(sourceCoin, targetCoin, chainId)).rate;
      rateCache.set(pair, rate);
    }
    total += lineTotal * rate;
    convertedCoins.add(sourceCoin);
  }
  return { amount: formatTokenAmount(total), convertedCoins: Array.from(convertedCoins) };
}

function TokenIcon({ symbol, logoUri, size = 36 }: { symbol: string; logoUri?: string; size?: number }) {
  return (
    <StablecoinLogo
      symbol={symbol}
      logoUri={logoUri}
      style={{ width: size, height: size, borderRadius: "50%", objectFit: "contain", background: "rgba(0,0,0,0.05)", flexShrink: 0 }}
      fallbackClassName="inline-flex items-center justify-center bg-gray-100 text-[10px] font-bold text-gray-600"
    />
  );
}

function Spinner({ size = 32, color = "#00D1A0" }: { size?: number; color?: string }) {
  return <div style={{ width: size, height: size, border: `3px solid ${color}22`, borderTop: `3px solid ${color}`, borderRadius: "50%", animation: "spin 0.8s linear infinite" }} />;
}

function CoinSheet({ onClose, onSelect, selectedSymbol, receiveCoin, supportedCoins, searchPlaceholder, settlesViaSwap }: {
  onClose: () => void; onSelect: (c: Stablecoin) => void; selectedSymbol?: string; receiveCoin?: string; supportedCoins: Stablecoin[]; searchPlaceholder?: string; settlesViaSwap?: boolean;
}) {
  const [query, setQuery] = useState("");
  const [focusIdx, setFocusIdx] = useState(-1);
  const listRef = React.useRef<HTMLDivElement>(null);
  const filtered = query
    ? supportedCoins.filter(c => c.symbol.toLowerCase().includes(query.toLowerCase()) || c.name.toLowerCase().includes(query.toLowerCase()))
    : supportedCoins;

  // Keyboard navigation
  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === "Escape") { onClose(); return; }
    if (e.key === "ArrowDown") {
      e.preventDefault();
      setFocusIdx(prev => Math.min(prev + 1, filtered.length - 1));
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setFocusIdx(prev => Math.max(prev - 1, 0));
    } else if (e.key === "Enter" && focusIdx >= 0 && filtered[focusIdx]) {
      onSelect(filtered[focusIdx]); onClose();
    }
  };

  // Scroll focused item into view
  React.useEffect(() => {
    if (focusIdx >= 0 && listRef.current) {
      const btn = listRef.current.querySelectorAll<HTMLButtonElement>("button[data-coin]")[focusIdx];
      btn?.scrollIntoView({ block: "nearest" });
    }
  }, [focusIdx]);

  return (
    <>
      <style>{`
        @keyframes slideUp { from { transform: translate(-50%, 100%); } to { transform: translate(-50%, 0); } }
      `}</style>
      <div
        role="dialog"
        aria-modal="true"
        aria-label="Select payment coin"
        style={{ position: "fixed", inset: 0, zIndex: 40, background: "rgba(0,0,0,0.4)", backdropFilter: "blur(4px)" }}
        onClick={onClose}
        onKeyDown={handleKeyDown}
      />
      <div
        role="dialog"
        aria-modal="true"
        aria-label="Select payment coin"
        style={{ position: "fixed", bottom: 0, left: "50%", transform: "translate(-50%, 0)", width: "100%", maxWidth: 480, zIndex: 50, background: "#fff", borderRadius: "20px 20px 0 0", maxHeight: "70dvh", display: "flex", flexDirection: "column", animation: "slideUp 0.3s ease-out", boxShadow: "0 -4px 32px rgba(0,0,0,0.12)" }}
        onKeyDown={handleKeyDown}
      >
        <div style={{ padding: "16px 20px 12px", display: "flex", alignItems: "center", justifyContent: "space-between" }}>
          <h3 id="coin-sheet-title" style={{ fontSize: 17, fontWeight: 700, color: "#1C1C1E", margin: 0 }}>Pay With</h3>
          <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
            {receiveCoin && (
              <span style={{ fontSize: 12, color: "rgba(60,60,67,0.5)", background: "#F2F2F7", padding: "4px 10px", borderRadius: 20 }}>
                {settlesViaSwap ? `Merchant receives ${receiveCoin}` : `Priced in ${receiveCoin}`}
              </span>
            )}
            <button onClick={onClose} aria-label="Close coin selector" style={{ background: "none", border: "none", cursor: "pointer", padding: 4, color: "rgba(60,60,67,0.4)", display: "flex", alignItems: "center" }}>
              <svg width="18" height="18" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}><path strokeLinecap="round" strokeLinejoin="round" d="M6 18L18 6M6 6l12 12" /></svg>
            </button>
          </div>
        </div>
        <div style={{ padding: "0 16px 12px" }}>
          <input
            type="text"
            placeholder={searchPlaceholder || "Search coins…"}
            value={query}
            onChange={e => { setQuery(e.target.value); setFocusIdx(-1); }}
            aria-label="Search coins"
            autoFocus
            style={{ width: "100%", height: 38, padding: "0 14px", fontSize: 14, background: "#F2F2F7", border: "none", borderRadius: 12, outline: "none", boxSizing: "border-box", color: "#1C1C1E", fontFamily: font }}
          />
        </div>
        <div ref={listRef} role="listbox" aria-labelledby="coin-sheet-title" style={{ flex: 1, overflowY: "auto", paddingBottom: 32 }}>
          {filtered.length === 0 && (
            <p style={{ textAlign: "center", padding: "24px 20px", fontSize: 13, color: "rgba(60,60,67,0.4)" }}>No supported coins found for this network.</p>
          )}
          {filtered.map((c, i) => (
            <button
              key={c.symbol}
              data-coin={c.symbol}
              role="option"
              aria-selected={selectedSymbol === c.symbol}
              onClick={() => { onSelect(c); onClose(); }}
              style={{
                width: "100%", display: "flex", alignItems: "center", gap: 12, padding: "12px 20px",
                background: focusIdx === i ? "rgba(0,209,160,0.06)" : "none",
                border: "none", borderTop: i > 0 ? "1px solid rgba(60,60,67,0.06)" : "none", cursor: "pointer",
                outline: focusIdx === i ? "2px solid #00D1A0" : "none", outlineOffset: -2,
              }}
            >
              <TokenIcon symbol={c.symbol} logoUri={c.logoUri} size={36} />
              <div style={{ flex: 1, textAlign: "left" }}>
                <div style={{ fontSize: 14, fontWeight: 600, color: "#1C1C1E" }}>{c.symbol}</div>
                <div style={{ fontSize: 12, color: "rgba(60,60,67,0.5)" }}>{c.name}</div>
              </div>
              {selectedSymbol === c.symbol && <svg width="16" height="16" fill="none" viewBox="0 0 24 24" stroke="#00D1A0" strokeWidth={2.5}><path strokeLinecap="round" strokeLinejoin="round" d="M5 13l4 4L19 7" /></svg>}
            </button>
          ))}
        </div>
      </div>
    </>
  );
}

/** Rate-changed confirmation modal */
function RateChangedModal({ oldAmount, newAmount, coin, onAccept, onCancel }: {
  oldAmount: string; newAmount: string; coin: string; onAccept: () => void; onCancel: () => void;
}) {
  return (
    <>
      <div style={{ position: "fixed", inset: 0, zIndex: 60, background: "rgba(0,0,0,0.5)", backdropFilter: "blur(4px)" }} />
      <div style={{ position: "fixed", inset: 0, zIndex: 70, display: "flex", alignItems: "center", justifyContent: "center", padding: 24 }}>
        <div style={{ background: "#fff", borderRadius: 20, padding: "28px 24px", maxWidth: 360, width: "100%", boxShadow: "0 8px 40px rgba(0,0,0,0.15)" }}>
          <div style={{ width: 52, height: 52, borderRadius: "50%", background: "#FFF8E6", display: "flex", alignItems: "center", justifyContent: "center", margin: "0 auto 16px" }}>
            <svg width="24" height="24" fill="none" viewBox="0 0 24 24" stroke="#F59E0B" strokeWidth={2}><path strokeLinecap="round" strokeLinejoin="round" d="M12 9v4m0 4h.01M10.29 3.86L1.82 18a2 2 0 001.71 3h16.94a2 2 0 001.71-3L13.71 3.86a2 2 0 00-3.42 0z" /></svg>
          </div>
          <h3 style={{ fontSize: 17, fontWeight: 700, color: "#1C1C1E", margin: "0 0 8px", textAlign: "center" }}>Exchange Rate Updated</h3>
          <p style={{ fontSize: 13, color: "rgba(60,60,67,0.6)", margin: "0 0 20px", textAlign: "center", lineHeight: 1.5 }}>
            The rate has changed since you last saw it.
          </p>
          <div style={{ background: "#F9F9FB", borderRadius: 12, padding: "12px 16px", marginBottom: 20 }}>
            <div style={{ display: "flex", justifyContent: "space-between", marginBottom: 6 }}>
              <span style={{ fontSize: 12, color: "rgba(60,60,67,0.5)" }}>Previous amount</span>
              <span style={{ fontSize: 12, fontWeight: 600, color: "rgba(60,60,67,0.5)", textDecoration: "line-through" }}>{oldAmount} {coin}</span>
            </div>
            <div style={{ display: "flex", justifyContent: "space-between" }}>
              <span style={{ fontSize: 12, color: "rgba(60,60,67,0.5)" }}>New amount</span>
              <span style={{ fontSize: 13, fontWeight: 700, color: "#1C1C1E" }}>{newAmount} {coin}</span>
            </div>
          </div>
          <button onClick={onAccept} className="serapay-action-primary serapay-shine-button" style={{ width: "100%", height: 50, borderRadius: 14, background: "linear-gradient(135deg, #4ECE9A, #3AB882)", border: "none", color: "#fff", fontSize: 15, fontWeight: 700, cursor: "pointer", marginBottom: 10 }}>
            Accept & Pay {newAmount} {coin}
          </button>
          <button onClick={onCancel} style={{ width: "100%", height: 44, borderRadius: 14, background: "none", border: "none", color: "rgba(60,60,67,0.5)", fontSize: 14, cursor: "pointer" }}>
            Cancel
          </button>
        </div>
      </div>
    </>
  );
}

function LeaveCheckoutModal({ onConfirm, onCancel }: {
  onConfirm: () => void;
  onCancel: () => void;
}) {
  return (
    <>
      <div style={{ position: "fixed", inset: 0, zIndex: 80, background: "rgba(0,0,0,0.45)", backdropFilter: "blur(6px)" }} onClick={onCancel} />
      <div style={{ position: "fixed", inset: 0, zIndex: 90, display: "flex", alignItems: "center", justifyContent: "center", padding: 24 }}>
        <div style={{ background: "#fff", borderRadius: 22, padding: 24, maxWidth: 400, width: "100%", boxShadow: "0 18px 70px rgba(0,0,0,0.22)", textAlign: "center" }}>
          <h3 style={{ fontSize: 19, fontWeight: 800, color: "#101828", margin: "0 0 8px" }}>Leave checkout?</h3>
          <p style={{ fontSize: 14, color: "rgba(60,60,67,0.62)", lineHeight: 1.5, margin: "0 0 22px" }}>
            Your payment has not been completed. Return to the order page?
          </p>
          <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 10 }}>
            <button onClick={onCancel} style={{ height: 48, borderRadius: 14, border: "1px solid rgba(0,0,0,0.08)", background: "#fff", color: "#1C1C1E", fontSize: 14, fontWeight: 700, cursor: "pointer" }}>
              Stay here
            </button>
            <button onClick={onConfirm} style={{ height: 48, borderRadius: 14, border: "none", background: "#FF3B30", color: "#fff", fontSize: 14, fontWeight: 800, cursor: "pointer", boxShadow: "0 10px 24px rgba(255,59,48,0.22)" }}>
              Back to order
            </button>
          </div>
        </div>
      </div>
    </>
  );
}

type Phase = "loading" | "connect" | "select-coin" | "paying" | "success" | "failed" | "invalid";
type PaymentLoginMethod = "wallet" | "google" | "email" | "twitter";

type PersistedSeraSwapAttempt = {
  version: 1;
  key: string;
  transactionId: string;
  quoteUuid: string;
  submitPayload?: {
    txId: string;
    quoteUuid: string;
    signature: string;
    permitSignature?: string;
    permitDeadline?: unknown;
  };
};

function unsignedQuoteFor(attempt: PersistedSeraSwapAttempt | null, encoded: string | undefined,
  payer: string | undefined, receiveCoin: string | undefined) {
  if (!attempt || attempt.submitPayload || !payer || !encoded || !receiveCoin ||
      !attempt.key.startsWith([encoded, payer.toLowerCase(), 1, "USDC", receiveCoin, ""].join(":"))) return;
  return { txId: attempt.transactionId, previousQuoteUuid: attempt.quoteUuid };
}

class FundingChanged extends Error {}

const SERA_SWAP_ATTEMPT_STORAGE_KEY = "serapay:active-sera-swap-attempt:v1";

function readPersistedSeraSwapAttempt(): PersistedSeraSwapAttempt | null {
  if (typeof window === "undefined") return null;
  try {
    const value = JSON.parse(window.sessionStorage.getItem(SERA_SWAP_ATTEMPT_STORAGE_KEY) || "null");
    if (
      value?.version !== 1
      || typeof value.key !== "string"
      || typeof value.transactionId !== "string"
      || typeof value.quoteUuid !== "string"
    ) return null;
    if (value.submitPayload && (
      value.submitPayload.txId !== value.transactionId
      || value.submitPayload.quoteUuid !== value.quoteUuid
      || typeof value.submitPayload.signature !== "string"
    )) return null;
    return value as PersistedSeraSwapAttempt;
  } catch {
    return null;
  }
}

function writePersistedSeraSwapAttempt(attempt: PersistedSeraSwapAttempt | null) {
  if (typeof window === "undefined") return;
  try {
    if (attempt) window.sessionStorage.setItem(SERA_SWAP_ATTEMPT_STORAGE_KEY, JSON.stringify(attempt));
    else window.sessionStorage.removeItem(SERA_SWAP_ATTEMPT_STORAGE_KEY);
  } catch {
    // Storage can be unavailable in privacy-restricted wallet browsers. The
    // in-memory ref still preserves at-most-once retries for this page session.
  }
}

export default function PayPage() {
  const { encoded } = useParams<{ encoded: string }>();
  const { ready, authenticated, login, user } = usePrivy();
  const { wallets, ready: walletsReady } = useWallets();
  const { wallet: active } = useActiveWallet();
  const isConnected = authenticated;

  const [fundingOpen, setFundingOpen] = useState(false);
  const [balanceRefresh, setBalanceRefresh] = useState(0);
  const [phase, setPhase] = useState<Phase>("loading");
  const [req, setReq] = useState<PaymentRequest | null>(null);
  const [selectedCoin, setSelectedCoin] = useState<Stablecoin | null>(null);
  const [supportedCoins, setSupportedCoins] = useState<SeraCurrency[]>([]);
  const [registryLoading, setRegistryLoading] = useState(true);
  const [registryError, setRegistryError] = useState("");
  const [showCoinSheet, setShowCoinSheet] = useState(false);
  const [showLeaveCheckout, setShowLeaveCheckout] = useState(false);
  const [txHash, setTxHash] = useState("");
  const [txId, setTxId] = useState("");
  const [txError, setTxError] = useState("");
  const [paymentReceived, setPaymentReceived] = useState(false);
  const [merchantName, setMerchantName] = useState("");
  const [merchantLogo, setMerchantLogo] = useState("");
  const [copied, setCopied] = useState(false);
  const [addrCopied, setAddrCopied] = useState(false);

  // Live FX state
  const [swapRequested, setSwapRequested] = useState<string>();
  const [swapMaximum, setSwapMaximum] = useState<string>();
  const [payAmount, setPayAmount] = useState<string | null>(null);
  const [receiveAmount, setReceiveAmount] = useState<string | null>(null);
  const [displayRate, setDisplayRate] = useState<string | null>(null); // e.g. "1 XSGD ≈ 3.52 MYRT"
  const [rateLoading, setRateLoading] = useState(false);
  const [rateExpiry, setRateExpiry] = useState<number | null>(null); // timestamp ms when rate expires
  const [countdown, setCountdown] = useState(RATE_TTL_SECONDS);
  const rateRef = useRef<number | null>(null); // raw rate number for comparison
  const payRateRequestRef = useRef(0);
  const registryRequestKeyRef = useRef("");
  const orderPaymentCoinRef = useRef<string | null>(null);
  // What the merchant receives on a Sera swap, as /payment/swap/quote recorded
  // it (expectedReceiveAmount). Read by the receipt only.
  const swapReceiveAmountRef = useRef<string | null>(null);
  const directAttemptRef = useRef<{ key: string; id: string } | null>(null);
  const seraAttemptRef = useRef<PersistedSeraSwapAttempt | null>(null);
  const seraAttemptHydratedRef = useRef(false);
  if (!seraAttemptHydratedRef.current) {
    seraAttemptRef.current = readPersistedSeraSwapAttempt();
    seraAttemptHydratedRef.current = true;
  }

  // Rate-changed confirmation
  const [showRateChanged, setShowRateChanged] = useState(false);
  const [pendingNewAmount, setPendingNewAmount] = useState<string | null>(null);

  // i18n
  const [locale] = useState(() => detectLocale());
  const t = getTranslations(locale);
  const isRTL = RTL_LOCALES.has(locale);
  // Memo / reference
  const [memo, setMemo] = useState("");
  // Order items collapsible
  const [orderItemsExpanded, setOrderItemsExpanded] = useState(false);

  // Open-amount validation
  const [amountError, setAmountError] = useState("");

  // Itemised order conversion
  const [unifiedAmount, setUnifiedAmount] = useState<string | null>(null); // e.g. "~104.00"
  const [unifiedCoin, setUnifiedCoin] = useState<string | null>(null);     // e.g. "USDC"
  const [unifiedNote, setUnifiedNote] = useState<string | null>(null);     // e.g. "Includes EURT items converted at live rate"
  const [unifiedLoading, setUnifiedLoading] = useState(false);
  const [orderMinimumPayAmount, setOrderMinimumPayAmount] = useState<string | null>(null);
  const [rateRefreshKey, setRateRefreshKey] = useState(0);
  // A checkout link that omits chainId is a legacy or hand-built link. Price it
  // and resolve its tokens on mainnet, never on a test network.
  const chainId = req?.chainId ?? LIVE_PAYMENT_CHAIN_ID;
  const hasOrderItems = !!req?.orderItems?.length;

  // Compute itemised order total in the currently selected payment coin.
  useEffect(() => {
    if (!req?.orderItems || req.amount || req.orderItems.length === 0 || !selectedCoin) {
      setUnifiedLoading(false);
      setUnifiedAmount(null); setUnifiedCoin(null); setUnifiedNote(null); setReceiveAmount(null);
      setOrderMinimumPayAmount(null);
      orderPaymentCoinRef.current = null;
      return;
    }
    const orderItems = req.orderItems;
    setUnifiedLoading(true);
    let cancelled = false;
    (async () => {
      try {
        const targetCoin = selectedCoin.symbol;
        const [payTotal, receiveTotal] = await Promise.all([
          totalOrderItemsInCoin(orderItems, req.receiveCoin, targetCoin, chainId),
          totalOrderItemsInCoin(orderItems, req.receiveCoin, req.receiveCoin, chainId),
        ]);
        if (cancelled) return;
        const previousCoin = orderPaymentCoinRef.current;
        orderPaymentCoinRef.current = targetCoin;
        setOrderMinimumPayAmount(payTotal.amount);
        setPayAmount(prev => {
          if (previousCoin !== targetCoin) return payTotal.amount;
          const prevNum = parseDisplayAmount(prev);
          const minNum = parseDisplayAmount(payTotal.amount);
          return prev && Number.isFinite(prevNum) && Number.isFinite(minNum) && prevNum >= minNum ? prev : payTotal.amount;
        });
        setReceiveAmount(receiveTotal.amount);
        setUnifiedAmount(`${payTotal.convertedCoins.length ? "~" : ""}${payTotal.amount}`);
        setUnifiedCoin(targetCoin);
        setUnifiedNote(payTotal.convertedCoins.length ? `Includes ${payTotal.convertedCoins.join(", ")} converted at live rate` : null);
        setDisplayRate(null);
        setRateExpiry(Date.now() + RATE_TTL_SECONDS * 1000);
        setCountdown(RATE_TTL_SECONDS);
      } catch (error) {
        setPayAmount(null);
        setUnifiedAmount(null); setUnifiedCoin(null); setUnifiedNote(null); setReceiveAmount(req.amount || null);
        setOrderMinimumPayAmount(null);
        setRateExpiry(null);
        setCountdown(0);
        setTxError(seraRateErrorMessage(error));
      } finally {
        if (!cancelled) setUnifiedLoading(false);
      }
    })();
    return () => { cancelled = true; };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [req, selectedCoin?.symbol, rateRefreshKey, chainId]);

  /*
    Paying in a coin other than the one the merchant receives IS a Sera swap.
    Owner's instruction, 2026-09-04: the customer picks any supported coin,
    signs, and pays — the conversion is Sera's job and nothing more is asked
    of them. This reverses the 2026-07-23 gate (commit fbbc720, "Bug fix"),
    which also required the link to carry `swap: true` AND the payer to have
    left the coin untouched. Nothing ever set that flag — the server's
    sanitizeCheckoutRequest never signs it — so the swap branch in executePay
    was unreachable: a customer who chose another coin fell through to the
    direct-transfer path, where /payment/create substitutes the link's
    receive coin and the token check then fails with "token metadata changed
    while this payment was open". Every cross-coin payment failed. The
    decision now rests on the coins alone; the direct-transfer path is for
    same-coin payments only.
  */
  const requiresSeraSwap = Boolean(req && selectedCoin && selectedCoin.symbol !== req.receiveCoin);
  const selectedCoinSupported = Boolean(selectedCoin && supportedCoins.some((coin) => coin.symbol === selectedCoin.symbol));
  // True when the payment request has no fixed amount — customer types their own amount
  const isOpenAmount = !hasOrderItems && !req?.amount;
  const showEditableAmount = !req?.amount;

  useEffect(() => {
    if (!payAmount) {
      setAmountError("");
      return;
    }
    const amountNum = parseDisplayAmount(payAmount);
    if (!Number.isFinite(amountNum)) {
      setAmountError("Enter a valid amount");
      return;
    }
    if (hasOrderItems && orderMinimumPayAmount) {
      const minNum = parseDisplayAmount(orderMinimumPayAmount);
      if (Number.isFinite(minNum) && amountNum < minNum) {
        setAmountError(`Minimum amount is ${orderMinimumPayAmount} ${selectedCoin?.symbol ?? unifiedCoin ?? ""}`.trim());
        return;
      }
    } else if (isOpenAmount && amountNum < 0.01) {
      setAmountError("Minimum amount is 0.01");
      return;
    }
    setAmountError("");
  }, [hasOrderItems, isOpenAmount, orderMinimumPayAmount, payAmount, selectedCoin?.symbol, unifiedCoin]);

  /*
    The connected wallet's balance of the selected coin. Asked for by the
    merchant ("show their balance when they are trying to pay") and it answers
    the support case that actually happened: a payer holding the token on one
    account while OKX had a different, empty account active — the wallet's
    "insufficient balance" was correct, but nothing on the page showed WHICH
    wallet was about to pay or what it held.
  */
  const [walletBalance, setWalletBalance] = useState<string | null>(null);
  const [fundingPayer, setFundingPayer] = useState<string>();
  const owned = getOwnedWalletSelection(user, wallets, active?.address);
  const paymentWallet = (fundingPayer ? owned.choices.find(choice => choice.address === fundingPayer) : owned.selected)?.connected;
  const activeWalletAddress = paymentWallet?.address;
  useEffect(() => { setFundingPayer(undefined); }, [encoded, authenticated, user?.id]);

  // A completed swap in another checkout must not keep funding disabled here.
  // Keep the existing Sera attempt when its status is uncertain or it belongs
  // to this link, so the normal payment handler can resume it.
  useEffect(() => {
    const previous = seraAttemptRef.current;
    if (!previous?.submitPayload || !encoded || previous.key.startsWith(encoded + ":")) return;
    const controller = new AbortController();
    void fetch("/api/payment/status/" + encodeURIComponent(previous.transactionId), {
      cache: "no-store", signal: controller.signal,
    }).then(async response => {
      if (!response.ok) return;
      const result = await response.json();
      if (!controller.signal.aborted && seraAttemptRef.current === previous &&
          ["confirmed", "failed", "canceled"].includes(result.status)) {
        seraAttemptRef.current = null;
        if (readPersistedSeraSwapAttempt()?.transactionId === previous.transactionId) writePersistedSeraSwapAttempt(null);
        setBalanceRefresh(value => value + 1);
      }
    }).catch(() => { /* retain the signed attempt until its outcome is known */ });
    return () => controller.abort();
  }, [encoded]);
  useEffect(() => {
    setWalletBalance(null);
    const tokenAddress = String(selectedCoin?.contractAddress || "");
    const tokenDecimals = Number(selectedCoin?.decimals);
    if (!activeWalletAddress || !/^0x[0-9a-fA-F]{40}$/.test(tokenAddress) || !Number.isInteger(tokenDecimals)) return;
    const chainRpc: Record<number, string> = {
      11155111: import.meta.env.VITE_SEPOLIA_RPC_URL || "https://ethereum-sepolia-rpc.publicnode.com",
      1: import.meta.env.VITE_MAINNET_RPC_URL || "https://ethereum-rpc.publicnode.com",
    };
    const rpc = chainRpc[chainId] || chainRpc[LIVE_PAYMENT_CHAIN_ID];
    let cancelled = false;
    (async () => {
      try {
        const res = await fetch(rpc, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "eth_call",
            params: [{ to: tokenAddress, data: "0x70a08231" + activeWalletAddress.slice(2).toLowerCase().padStart(64, "0") }, "latest"],
          }),
        });
        const data = await res.json();
        if (cancelled || typeof data.result !== "string" || !/^0x[0-9a-fA-F]*$/.test(data.result)) return;
        const raw = BigInt(data.result === "0x" ? "0x0" : data.result);
        const scale = 10n ** BigInt(tokenDecimals);
        const whole = raw / scale;
        const fraction = (raw % scale).toString().padStart(tokenDecimals, "0").replace(/0+$/, "");
        setWalletBalance(fraction ? `${whole}.${fraction}` : whole.toString());
      } catch { /* leave the line hidden rather than show a wrong figure */ }
    })();
    return () => { cancelled = true; };
  }, [activeWalletAddress, selectedCoin?.contractAddress, selectedCoin?.decimals, chainId, balanceRefresh]);


  useEffect(() => {
    if (!encoded) { setPhase("invalid"); return; }
    try {
      const checkout = decodeCheckoutPayload(encoded);
      if (!checkout?.request?.receiverAddress) { setPhase("invalid"); return; }
      // The browser cannot verify the server signature, but it can see whether
      // one exists. An unsigned segment is either a legacy link or a forged
      // one — there is no way to tell those apart, and both are refused. The
      // server performs the real verification when the payment is created.
      if (!checkout.signed) { setPhase("invalid"); return; }
      const decoded = checkout.request;
      setReq(decoded);
      // Check expiry
      if (decoded.expiresAt && Date.now() > decoded.expiresAt) {
        setPhase("invalid"); return;
      }
      if (decoded.merchantName) setMerchantName(decoded.merchantName);
      fetch(`/api/merchant/public/${decoded.receiverAddress}`)
        .then(r => r.json())
        .then(d => {
          if (d.name && !decoded.merchantName) setMerchantName(d.name);
          if (d.logoData) setMerchantLogo(d.logoData);
        })
        .catch(() => {});
      setPhase((ready && isConnected) ? "select-coin" : "connect");
    } catch { setPhase("invalid"); }
  }, [encoded, ready, isConnected]);

  useEffect(() => {
    if (!req) return;
    let active = true;
    setRegistryLoading(true);
    setRegistryError("");
    loadSeraCurrencies(chainId)
      .then((coins) => {
        if (!active) return;
        setSupportedCoins(coins);
        const preferredSymbol = String(req.payCoin || req.receiveCoin).toUpperCase();
        const preferred = coins.find((coin) => coin.symbol === preferredSymbol) ?? null;
        const requestKey = `${encoded || ""}:${chainId}`;
        const sameRequest = registryRequestKeyRef.current === requestKey;
        registryRequestKeyRef.current = requestKey;
        setSelectedCoin((current) => {
          const retained = sameRequest && current ? coins.find((coin) => coin.symbol === current.symbol) ?? null : null;
          return retained ?? preferred;
        });
        if (!preferred && !sameRequest) {
          setRegistryError(`${preferredSymbol} is not supported by Sera on ${CHAIN_NAMES[chainId] || "this network"}`);
        }
      })
      .catch((error) => {
        if (!active) return;
        setSupportedCoins([]);
        setSelectedCoin(null);
        setRegistryError(seraRateErrorMessage(error));
      })
      .finally(() => {
        if (active) setRegistryLoading(false);
      });
    return () => { active = false; };
  }, [chainId, req]);

  useEffect(() => {
    if (phase === "connect" && ready && isConnected) setPhase("select-coin");
  }, [ready, isConnected, phase]);

  // Fetch FX rate
  const fetchRate = useCallback(async (receiveCoin: string, payCoin: string, amount: string, rateChainId: number) => {
    const requestId = ++payRateRequestRef.current;
    if (payCoin === receiveCoin) {
      setRateLoading(false);
      setPayAmount(amount);
      setDisplayRate(null);
      setTxError("");
      rateRef.current = 1;
      setRateExpiry(Date.now() + RATE_TTL_SECONDS * 1000);
      setCountdown(RATE_TTL_SECONDS);
      return;
    }
    setRateLoading(true);
    try {
      const res = await fetch(`/api/rates?from=${receiveCoin}&to=${payCoin}&chainId=${rateChainId}`);
      const data = await readPaymentApiJson<any>(res);
      if (requestId !== payRateRequestRef.current) return;
      if (data.rate) {
        const converted = parseFloat(amount) * data.rate;
        // Never derive more decimals than the pay token can express. A
        // 6-decimal figure on a 2-decimal token (IDRT, EURS) is an amount no
        // transfer can carry — the server now rejects it at create, so the
        // customer hit an error before the payment could even start.
        const payTokenDecimals = Number(supportedCoins.find((c) => c.symbol === payCoin)?.decimals);
        const maxPayDecimals = Number.isInteger(payTokenDecimals) ? Math.min(6, payTokenDecimals) : 6;
        // payAmount is machine data, not display text: Confirm & Pay reads it
        // back (the rate-change comparison, the balance check) and every
        // reader strips commas before parsing, so it has to stay a canonical
        // dot-decimal string. The figure handlePay actually sends is
        // recomputed there from a fresh rate under this same rule.
        //
        // toLocaleString formats in the PAYER's locale while the read-back path
        // strips commas. In a comma-decimal locale — id-ID, de-DE, fr-FR, and
        // so much of this product's own market — that pair silently corrupts
        // the figure: 12.34 formats as "12,34" and strips to 1234 (100x
        // overpayment), and 1234.56 formats as "1.234,56" and strips to
        // 1.23456 (1000x underpayment). Never round-trip an amount through a
        // locale formatter. formatDecimalAmount is locale-independent and
        // keeps the digits the locale path gave an en-US payer — 2 places from
        // 1 upward, the token's precision below that — minus thousands
        // grouping, which every reader strips anyway. If a display ever wants
        // grouping, apply it at render time to a copy, never to this state.
        const payDecimals = converted >= 1 ? Math.min(2, maxPayDecimals) : maxPayDecimals;
        setPayAmount(formatDecimalAmount(converted, payDecimals));
        rateRef.current = data.rate;
        setDisplayRate(`1 ${receiveCoin} ≈ ${data.rate >= 1 ? data.rate.toLocaleString(undefined, { maximumFractionDigits: 4 }) : data.rate.toFixed(6)} ${payCoin}`);
        setRateExpiry(Date.now() + RATE_TTL_SECONDS * 1000);
        setCountdown(RATE_TTL_SECONDS);
        setTxError("");
      } else {
        throw new Error("Sera did not return an exchange rate");
      }
    } catch (error) {
      if (requestId !== payRateRequestRef.current) return;
      setPayAmount(null);
      setDisplayRate(null);
      setRateExpiry(null);
      setCountdown(0);
      rateRef.current = null;
      setTxError(seraRateErrorMessage(error));
    } finally {
      if (requestId === payRateRequestRef.current) setRateLoading(false);
    }
  }, []);

  // Fetch rate when coin/req changes
  useEffect(() => {
    if (!req?.receiveCoin || !selectedCoin) { setPayAmount(null); setDisplayRate(null); return; }
    if (req.orderItems?.length && !req.amount) return;
    if (!req.amount) { setPayAmount(null); setDisplayRate(null); return; }
    fetchRate(req.receiveCoin, selectedCoin.symbol, req.amount, chainId);
  }, [selectedCoin, req, fetchRate, chainId]);

  // Countdown timer
  useEffect(() => {
    if (!rateExpiry) return;
    const interval = setInterval(() => {
      const remaining = Math.max(0, Math.round((rateExpiry - Date.now()) / 1000));
      setCountdown(remaining);
      if (remaining === 0 && req?.orderItems?.length && !req.amount && selectedCoin) {
        setRateRefreshKey(value => value + 1);
      } else if (remaining === 0 && req?.receiveCoin && selectedCoin && req.amount) {
        // Auto-refresh
        fetchRate(req.receiveCoin, selectedCoin.symbol, req.amount, chainId);
      }
    }, 1000);
    return () => clearInterval(interval);
  }, [rateExpiry, req, selectedCoin, fetchRate, chainId]);

  // SSE listener + polling fallback for payment confirmation
  useEffect(() => {
    if (!txId) return;
    let closed = false;
    let pollInterval: ReturnType<typeof setInterval> | null = null;

    const handleConfirmed = () => {
      if (closed) return;
      closed = true;
      seraAttemptRef.current = null;
      writePersistedSeraSwapAttempt(null);
      setPhase("success");
      if (pollInterval) clearInterval(pollInterval);
    };

    // SSE stream
    const es = new EventSource(`/api/payment/events/${txId}`);
    es.onmessage = (e) => {
      try {
        const data = JSON.parse(e.data);
        if (data.status === "confirmed") { es.close(); handleConfirmed(); }
        if (data.status === "received") {
          setPaymentReceived(true);
          if (data.txHash) setTxHash(String(data.txHash));
        } else if (data.status === "confirming" && data.received === false) {
          setPaymentReceived(false);
        }
      } catch {}
    };
    // Don't close on error — let browser auto-reconnect
    es.onerror = () => { /* let browser retry */ };

    // Polling fallback every 5s (handles SSE blocked by browser/network)
    pollInterval = setInterval(async () => {
      if (closed) { clearInterval(pollInterval!); return; }
      try {
        const res = await fetch(`/api/payment/status/${txId}`, { cache: "no-store" });
        if (!res.ok) return;
        const data = await res.json();
        if (data.status === "confirmed") { es.close(); handleConfirmed(); }
        if (data.status === "received") {
          setPaymentReceived(true);
          if (data.txHash) setTxHash(String(data.txHash));
        } else if (data.status === "confirming") {
          setPaymentReceived(false);
        }
        if (data.status === "failed" || data.status === "canceled") {
          closed = true;
          seraAttemptRef.current = null;
          writePersistedSeraSwapAttempt(null);
          clearInterval(pollInterval!);
          setPhase("failed");
          setTxError(paymentFailureMessage({
            message: data.failureReason || data.memo || (data.status === "canceled"
              ? "This payment attempt expired before it was submitted. Please try again."
              : "Payment verification failed. Please contact the merchant."),
            errorCode: data.errorCode,
          }));
        }
      } catch { /* ignore poll errors */ }
    }, 5000);

    return () => {
      closed = true;
      es.close();
      if (pollInterval) clearInterval(pollInterval);
    };
  }, [txId]);

  const executePay = useCallback(async (finalPayAmount: string, finalReceiveAmount?: string) => {
    if (!req || !selectedCoin) return;
    setPhase("paying");
    setTxError("");
    setPaymentReceived(false);
    swapReceiveAmountRef.current = null;
    setSwapMaximum(undefined);
    setSwapRequested(undefined);
    try {
      const wallet = paymentWallet;
      if (!wallet) throw new Error("No wallet connected");
      const cid = req.chainId ?? LIVE_PAYMENT_CHAIN_ID;
      const provider = await getSeraWalletProvider(wallet, cid);
      const activeWalletAddress = wallet.address.toLowerCase();
      await assertSeraSigner(provider, activeWalletAddress, cid);

      const sendAmount = normalizeDecimalAmountText(finalPayAmount.replace(/,/g, ""));
      // What the merchant must receive, in the RECEIVE coin: the order total
      // (finalReceiveAmount / receiveAmount) or the link's fixed amount. An
      // open-amount link has neither — the customer typed a PAY-coin figure
      // and nothing here can convert it (fetchRate never runs without
      // req.amount, so rateRef is unset). This used to fall back to the pay
      // amount itself, sending e.g. "100000" IDRT as "100000 USDC", and the
      // server scaled maxInputAmount to deliver that many receive-coin units
      // — off by the exchange rate, not by rounding. Send nothing instead:
      // /payment/swap/quote treats a missing receiveAmount as null and
      // records the quote's own minOutputAmount as what the merchant receives.
      const receiveAmountForQuote = normalizeDecimalAmountText((finalReceiveAmount || receiveAmount || req.amount || "").replace(/,/g, ""));
      if (!sendAmount) throw new Error("Invalid payment amount");

      if (requiresSeraSwap) {
        const selectedTokenAddress = String(selectedCoin.contractAddress || "");
        const selectedTokenDecimals = Number(selectedCoin.decimals);
        if (!/^0x[0-9a-fA-F]{40}$/.test(selectedTokenAddress) || !Number.isInteger(selectedTokenDecimals) || selectedTokenDecimals < 0 || selectedTokenDecimals > 255) {
          throw new Error(`Sera did not return valid ${selectedCoin.symbol} token metadata for ${CHAIN_NAMES[cid] || "this network"}`);
        }
        const attemptStartedAt = Date.now();
        const swapExpiration = Math.floor((attemptStartedAt + PAYMENT_ATTEMPT_MAX_MS) / 1000);
        let quoteRetries = 0;
        const seraAttemptKey = [
          encoded || "open",
          activeWalletAddress,
          cid,
          selectedCoin.symbol,
          req.receiveCoin,
          sendAmount,
          receiveAmountForQuote || "open",
        ].join(":");
        const rememberSeraAttempt = (attempt: PersistedSeraSwapAttempt | null) => {
          seraAttemptRef.current = attempt;
          writePersistedSeraSwapAttempt(attempt);
        };
        /*
          The pending transaction row this attempt is priced against. It is
          kept across stale-quote retries: /payment/swap/quote refreshes a row
          in place when it is sent the txId of one that is still pending, so
          a retry re-prices the SAME row instead of opening another. A row
          left pending auto-cancels after five minutes with a merchant
          'transaction_auto_canceled' event, and retries used to drop the id
          unconditionally. (The submit route fails its row before answering a
          stale error — failTransactionRecord in its catch — so after a stale
          SUBMIT the refresh is refused below and a fresh row is opened; the
          reuse pays off when the stale answer left the row pending.)
        */
        let quoteTransactionId = seraAttemptRef.current?.key === seraAttemptKey
          ? seraAttemptRef.current.transactionId
          : "";
        // The quote UUID is also the unlisted capability required to refresh
        // this exact pending attempt. A public transaction ID alone is not
        // enough to replace the payer's signed route.
        let quoteCapabilityUuid = seraAttemptRef.current?.key === seraAttemptKey
          ? seraAttemptRef.current.quoteUuid
          : "";
        /*
          Set when the server answered quote_stale to a refresh of
          quoteTransactionId. It gives that answer only after looking the row
          up and finding it no longer pending, so the id is dead and the next
          quote has to open a fresh row.
        */
        let quoteRefreshRefused = false;

        // A POST /swap response can be lost after Sera accepted the signed
        // Intent. Recover that exact attempt before creating or signing any
        // new one. The server's submit claim is idempotent for this tx/quote;
        // sessionStorage keeps the same authorization across a page reload.
        const priorStoredAttempt = seraAttemptRef.current;
        const sameCheckout = (attempt: PersistedSeraSwapAttempt) => attempt.key.startsWith(
          [encoded || "open", activeWalletAddress, cid, selectedCoin.symbol, req.receiveCoin, ""].join(":"));
        const expectedAttempt = (id: string) => ({
          id, payer: activeWalletAddress, recipient: req.receiverAddress, receiveCoin: req.receiveCoin, chainId: cid,
        });
        if (priorStoredAttempt?.submitPayload && !sameCheckout(priorStoredAttempt)) {
          let priorStatus: any = null;
          try {
            const statusRes = await fetch(`/api/payment/status/${encodeURIComponent(priorStoredAttempt.transactionId)}`, {
              cache: "no-store",
            });
            if (statusRes.ok) priorStatus = await statusRes.json();
          } catch {
            // A missing status response cannot prove the earlier signed Intent
            // is safe to replace with a payment for this different checkout.
          }
          if (["confirmed", "failed", "canceled"].includes(String(priorStatus?.status || ""))) {
            // The previous checkout is terminal. Clear its recovery record,
            // but never render that outcome as success for the current one.
            rememberSeraAttempt(null);
          } else {
            throw new PaymentApiError(409, "previous_payment_pending");
          }
        }

        const storedAttempt = seraAttemptRef.current;
        if (storedAttempt?.submitPayload) {
          setSwapRequested(originalSwapInput(storedAttempt.key));
          let storedStatus: any = null;
          try {
            const statusRes = await fetch(`/api/payment/status/${encodeURIComponent(storedAttempt.transactionId)}`, {
              cache: "no-store",
            });
            if (statusRes.ok) storedStatus = await statusRes.json();
          } catch {
            // Re-submitting the same immutable authorization is safe even if
            // the status read is unavailable.
          }
          const snapshot = checkoutAttemptStatus(storedStatus, expectedAttempt(storedAttempt.transactionId));
          if (storedStatus && !snapshot) throw new PaymentApiError(409, "previous_payment_pending");
          if (snapshot?.next === "watch") swapReceiveAmountRef.current = snapshot.amount;
          if (storedStatus?.status === "confirmed") {
            rememberSeraAttempt(null);
            if (storedStatus.txHash) setTxHash(String(storedStatus.txHash));
            setPhase("success");
            return;
          }
          if (storedStatus?.status === "confirming" || storedStatus?.status === "received") {
            setTxId(storedAttempt.transactionId);
            if (storedStatus.status === "received") {
              setPaymentReceived(true);
              if (storedStatus.txHash) setTxHash(String(storedStatus.txHash));
            }
            return;
          }
          if (storedStatus?.status === "failed" || storedStatus?.status === "canceled") {
            rememberSeraAttempt(null);
            throw new PaymentApiError(409, storedStatus.errorCode || storedStatus.status);
          }

          // A changed amount is not consent to replay a different payment.
          // Keep the original signed attempt until its status is known.
          if (storedAttempt.key !== seraAttemptKey) {
            const original = originalSwapInput(storedAttempt.key);
            if (original) setPayAmount(original);
            throw new PaymentApiError(409, "previous_payment_pending");
          }
          setTxId(storedAttempt.transactionId);
          try {
            const recoveryRes = await fetch("/api/payment/swap/submit", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify(storedAttempt.submitPayload),
            });
            const recovery = await readPaymentApiJson<any>(recoveryRes);
            if (recovery.txHash) setTxHash(String(recovery.txHash));
            if (recovery.status === "confirmed") {
              rememberSeraAttempt(null);
              setPhase("success");
            } else if (recovery.status === "received") {
              setPaymentReceived(true);
            }
            return;
          } catch (recoveryError) {
            if (isQuoteStaleError(recoveryError) && storedAttempt.key === seraAttemptKey) {
              // QUOTE_STALE is the one response for which the server reopens
              // this exact transaction for an in-place refresh.
              quoteTransactionId = storedAttempt.transactionId;
              quoteCapabilityUuid = storedAttempt.quoteUuid;
              rememberSeraAttempt({ ...storedAttempt, submitPayload: undefined });
            } else {
              // Ambiguous errors deliberately retain the signed payload. A
              // retry or reload will query/resubmit this same attempt again.
              throw recoveryError;
            }
          }
        } else if (storedAttempt && sameCheckout(storedAttempt)) {
          const result = await fetch("/api/payment/status/" + encodeURIComponent(storedAttempt.transactionId), {
            cache: "no-store", signal: AbortSignal.timeout(12_000),
          });
          const snapshot = checkoutAttemptStatus(result.ok ? await result.json() : null,
            expectedAttempt(storedAttempt.transactionId));
          if (!snapshot) throw new PaymentApiError(409, "previous_payment_pending");
          if (snapshot.next === "watch") {
            setSwapRequested(originalSwapInput(storedAttempt.key));
            swapReceiveAmountRef.current = snapshot.amount;
            if (snapshot.hash) setTxHash(snapshot.hash);
            if (snapshot.status === "confirmed") {
              rememberSeraAttempt(null);
              setPhase("success");
            } else {
              setPaymentReceived(snapshot.status === "received");
              setTxId(storedAttempt.transactionId);
            }
            return;
          }
          if (snapshot.next === "clear") {
            rememberSeraAttempt(null);
            quoteTransactionId = "";
            quoteCapabilityUuid = "";
          } else {
            // The rate may have moved. Reprice the same unsigned row in place.
            quoteTransactionId = storedAttempt.transactionId;
            quoteCapabilityUuid = storedAttempt.quoteUuid;
          }
        } else if (storedAttempt && storedAttempt.key !== seraAttemptKey) {
          // An unsigned quote cannot move funds and is safe to abandon when
          // the payer changes checkout details.
          rememberSeraAttempt(null);
        }

        if (fundingPayer && encoded && selectedCoin.symbol === "USDC" && cid === LIVE_PAYMENT_CHAIN_ID && !quoteTransactionId) {
          const [check, balance] = await Promise.all([
            verifyFundingLink(encoded, false, { payerAddress: fundingPayer as `0x${string}`, payAmount: sendAmount,
              receiveAmount: receiveAmountForQuote || undefined }),
            readCheckoutBalance(fundingPayer as `0x${string}`),
          ]);
          if (check.walletDeposit == null || balance < check.walletDeposit) throw new FundingChanged();
        }

        const createSwapQuote = async () => {
          const refreshTxId = quoteTransactionId;
          const quoteRes = await fetch("/api/payment/swap/quote", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              merchantAddress: req.receiverAddress,
              payerAddress: activeWalletAddress,
              payCoin: selectedCoin.symbol,
              receiveCoin: req.receiveCoin,
              payAmount: sendAmount,
              receiveAmount: receiveAmountForQuote || undefined,
              chainId: cid,
              paymentIntentId: (req as any).paymentIntentId,
              orderId: (req as any).orderId,
              expiration: swapExpiration,
              txId: refreshTxId || undefined,
              previousQuoteUuid: refreshTxId ? quoteCapabilityUuid : undefined,
              checkoutPayload: encoded || undefined,
            }),
          });
          let quoteData: any;
          try {
            quoteData = await readPaymentApiJson<any>(quoteRes);
          } catch (error) {
            if (error instanceof PaymentApiError && error.errorCode === "payment_attempt_in_progress") {
              const existingTxId = error.existingTransactionId || "";
              if (!existingTxId) throw error;
              setTxId(existingTxId);
              throw Object.assign(new Error("Existing Sera payment is still resolving"), {
                resumeExistingSeraAttempt: true,
              });
            }
            if (refreshTxId && isQuoteStaleError(error)) quoteRefreshRefused = true;
            throw error;
          }
          quoteTransactionId = String(quoteData.txId || "");
          quoteCapabilityUuid = String(quoteData.quoteUuid || "");
          rememberSeraAttempt({
            version: 1,
            key: seraAttemptKey,
            transactionId: quoteTransactionId,
            quoteUuid: quoteCapabilityUuid,
          });
          setTxId(quoteTransactionId);
          if (quoteData.expectedReceiveAmount) swapReceiveAmountRef.current = String(quoteData.expectedReceiveAmount);
          return quoteData;
        };

        const validateSwapQuote = async (quoteData: any) => {
          const quoteTokenAddress = String(quoteData?.request?.from_token || "");
          const maximumInputRaw = String(quoteData?.quote?.route_params?.maxInputAmount ?? quoteData?.intentTypedData?.message?.maxInputAmount ?? "");
          if (!/^0x[0-9a-fA-F]{40}$/.test(quoteTokenAddress) || !/^\d+$/.test(maximumInputRaw)) {
            throw new Error("Sera returned invalid payment token or amount metadata.");
          }
          if (quoteTokenAddress.toLowerCase() !== String(selectedCoin.contractAddress || "").toLowerCase()) {
            throw new Error("This currency changed while the payment was open. Refresh the page before paying.");
          }
          const intent = quoteData?.intentTypedData?.message;
          if (fundingPayer && (quoteData.chainId !== cid || quoteData.intentTypedData?.domain?.chainId !== cid ||
              quoteData.intentTypedData?.primaryType !== "Intent" || !sameTypedData(intent, quoteData.quote?.route_params) ||
              String(quoteData.toAddress).toLowerCase() !== req.receiverAddress.toLowerCase() ||
              String(intent?.recipient).toLowerCase() !== req.receiverAddress.toLowerCase() ||
              String(intent?.taker).toLowerCase() !== activeWalletAddress ||
              String(intent?.inputToken).toLowerCase() !== quoteTokenAddress.toLowerCase() ||
              String(intent?.outputToken).toLowerCase() !== supportedCoins.find(c => c.symbol === req.receiveCoin)?.contractAddress.toLowerCase())) {
            throw new Error("The payment details changed. Reopen the signed checkout before paying.");
          }
          const deposit = String(quoteData?.quote?.route_params?.initialDepositAmount ?? "");
          if (!/^\d+$/.test(deposit) || BigInt(maximumInputRaw) <= 0n || BigInt(deposit) > BigInt(maximumInputRaw)) {
            throw new Error("Sera returned invalid wallet funding terms for this quote.");
          }
          const required = BigInt(deposit);
          if (fundingPayer && selectedCoin.symbol === "USDC" && cid === LIVE_PAYMENT_CHAIN_ID &&
              await readCheckoutBalance(fundingPayer as `0x${string}`) < required) {
            throw new FundingChanged();
          }
          // Keep the original input for retries. The quoted maximum includes gas.
          setSwapMaximum(formatUnits(BigInt(maximumInputRaw), selectedTokenDecimals));
          return { quoteTokenAddress, required };
        };

        // The permit the customer has already signed, kept across retries so a
        // re-quote that comes back with the identical permit (same value,
        // nonce and deadline) reuses the signature instead of prompting again.
        let permitSignature: string | undefined;
        let signedPermitTypedData: unknown = null;
        let signedPermitDeadline: unknown = null;

        while (true) {
          try {
            let quoteData = await createSwapQuote();
            let { quoteTokenAddress, required } = await validateSwapQuote(quoteData);

            if (quoteData.approvalRequired) {
              const spender = String(quoteData.approvalSpender || "");
              if (!/^0x[0-9a-fA-F]{40}$/.test(spender)) {
                throw new Error(`Sera did not return a valid ${selectedCoin.symbol} approval target.`);
              }
              const allowance = await getWalletTokenAllowance(provider, quoteTokenAddress, activeWalletAddress, spender);
              if (allowance < required) {
                setTxError(`${selectedCoin.symbol} does not support a gasless permit. Approve the exact Sera spend amount in your wallet to continue.`);
                try {
                  await approveWalletToken(provider, quoteTokenAddress, activeWalletAddress, spender, required, cid);
                } catch (approvalError) {
                  // Legacy tokens such as USDT require a zero allowance before
                  // replacing an existing non-zero allowance.
                  if (allowance === 0n || isWalletCancellation(approvalError)) throw approvalError;
                  await approveWalletToken(provider, quoteTokenAddress, activeWalletAddress, spender, 0n, cid);
                  await approveWalletToken(provider, quoteTokenAddress, activeWalletAddress, spender, required, cid);
                }
                quoteData = await createSwapQuote();
                ({ quoteTokenAddress, required } = await validateSwapQuote(quoteData));
                const refreshedSpender = String(quoteData.approvalSpender || spender);
                const refreshedAllowance = await getWalletTokenAllowance(provider, quoteTokenAddress, activeWalletAddress, refreshedSpender);
                if (refreshedAllowance < required) {
                  throw new Error("Your approval does not cover the updated amount. Please try again.");
                }
              }
            }

            /*
              One permit, one intent. The quote here is fresh — created a
              moment ago, or refreshed right after the approval transaction
              above — so the permit and the intent are both signed against it,
              back to back. The former re-quote BETWEEN the two prompts (to
              hand the intent a younger quote) came back with different permit
              typed data whenever the price or the deadline had moved, and the
              customer was asked to sign a second permit while the first was
              thrown away. A quote that closes during the prompts now fails at
              submit and lands in the stale retry below, whose re-quote reuses
              this permit signature when the permit it returns is unchanged.
            */
            let submitPermitSignature: string | undefined;
            let submitPermitDeadline: unknown = undefined;
            if (quoteData.permitTypedData) {
              const permitUnchanged = Boolean(permitSignature)
                && sameTypedData(quoteData.permitTypedData, signedPermitTypedData)
                && sameTypedData(quoteData.permitDeadline ?? null, signedPermitDeadline);
              if (!permitUnchanged) {
                await assertSeraSigner(provider, activeWalletAddress, cid);
                permitSignature = await provider.request({
                  method: "eth_signTypedData_v4",
                  params: [activeWalletAddress, JSON.stringify(quoteData.permitTypedData)],
                }) as string;
                signedPermitTypedData = quoteData.permitTypedData;
                signedPermitDeadline = quoteData.permitDeadline ?? null;
              }
              submitPermitSignature = permitSignature;
              submitPermitDeadline = quoteData.permitDeadline;
            }

            await assertSeraSigner(provider, activeWalletAddress, cid);
            const signature = await provider.request({
              method: "eth_signTypedData_v4",
              params: [activeWalletAddress, JSON.stringify(quoteData.intentTypedData)],
            }) as string;

            const submitPayload: NonNullable<PersistedSeraSwapAttempt["submitPayload"]> = {
              txId: quoteData.txId,
              quoteUuid: quoteData.quoteUuid,
              signature,
              ...(submitPermitSignature ? { permitSignature: submitPermitSignature } : {}),
              ...(submitPermitDeadline !== undefined ? { permitDeadline: submitPermitDeadline } : {}),
            };
            // Persist before the request leaves the browser. If the response
            // disappears after Sera accepts it, the next click/reload can
            // only replay this exact authorization, never generate payment B.
            rememberSeraAttempt({
              version: 1,
              key: seraAttemptKey,
              transactionId: String(quoteData.txId),
              quoteUuid: String(quoteData.quoteUuid),
              submitPayload,
            });

            const submitRes = await fetch("/api/payment/swap/submit", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify(submitPayload),
            });
            const submitData = await readPaymentApiJson<any>(submitRes);
            if (submitData.txHash) setTxHash(submitData.txHash);
            if (submitData.status === "confirmed") {
              rememberSeraAttempt(null);
              setPhase("success");
            } else if (submitData.status === "received") {
              setPaymentReceived(true);
            }
            return;
          } catch (error: any) {
            if (error?.resumeExistingSeraAttempt === true) return;
            const stillWithinAttemptWindow = Date.now() - attemptStartedAt < PAYMENT_ATTEMPT_MAX_MS;
            if (!isQuoteStaleError(error) || !stillWithinAttemptWindow) throw error;
            const currentAttempt = seraAttemptRef.current;
            if (
              currentAttempt
              && currentAttempt.transactionId === quoteTransactionId
              && currentAttempt.quoteUuid === quoteCapabilityUuid
            ) {
              rememberSeraAttempt({ ...currentAttempt, submitPayload: undefined });
            }
            // Stop watching the row while it is re-priced: the status poll
            // flips the page to "failed" on a row the server has failed, and
            // the submit route fails its row before answering a stale error.
            // createSwapQuote subscribes again — to the same id when the
            // refresh went through, to the new one when it did not.
            setTxId("");
            if (quoteRefreshRefused) {
              // Never replace an attempt merely because refresh lost a race.
              // It may already be accepted and reconciling; a fresh row could
              // pay the merchant twice.
              throw new Error("The existing Sera payment attempt is still resolving. Please retry this same payment shortly.");
            }
            if (quoteRetries >= MAX_SWAP_QUOTE_RETRIES) throw error;
            quoteRetries += 1;
            setTxError("Quote refreshed. Please approve the fresh request in your wallet.");
            continue;
          }
        }
      }

      const selectedTokenAddress = String(selectedCoin.contractAddress || "");
      const selectedTokenDecimals = Number(selectedCoin.decimals);
      if (!/^0x[0-9a-fA-F]{40}$/.test(selectedTokenAddress) || !Number.isInteger(selectedTokenDecimals) || selectedTokenDecimals < 0 || selectedTokenDecimals > 255) {
        throw new Error(`Sera did not return valid ${selectedCoin.symbol} token metadata for ${CHAIN_NAMES[cid] || "this network"}`);
      }
      const amountWei = parseUnits(sendAmount, selectedTokenDecimals);
      if (req.amount && amountWei !== parseUnits(req.amount, selectedTokenDecimals)) {
        throw new Error("The amount changed. Reopen the signed checkout before paying.");
      }
      const directAttemptKey = [encoded || "open", activeWalletAddress, cid, selectedCoin.symbol, sendAmount].join(":");
      if (directAttemptRef.current?.key !== directAttemptKey) {
        directAttemptRef.current = { key: directAttemptKey, id: crypto.randomUUID() };
      }

      const createRes = await fetch("/api/payment/create", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          merchantAddress: req.receiverAddress,
          coin: selectedCoin.symbol,
          amount: sendAmount,
          chainId: cid,
          orderId: (req as any).orderId,
          paymentIntentId: (req as any).paymentIntentId,
          paymentUrl: window.location.href,
          attemptId: directAttemptRef.current.id,
          checkoutPayload: encoded || undefined,
        }),
      });
      const createData = await readPaymentApiJson<any>(createRes);
      setTxId(createData.txId);

      const coinAddress = String(createData.tokenAddress || "");
      const decimals = Number(createData.tokenDecimals);
      if (!/^0x[0-9a-fA-F]{40}$/.test(coinAddress) || !Number.isInteger(decimals) || decimals < 0 || decimals > 255) {
        throw new Error(`Sera did not return valid ${selectedCoin.symbol} token metadata for ${CHAIN_NAMES[cid] || "this network"}`);
      }
      if (coinAddress.toLowerCase() !== selectedTokenAddress.toLowerCase() || decimals !== selectedTokenDecimals) {
        throw new Error("This currency changed while the payment was open. Refresh the page before paying.");
      }

      if (fundingPayer && String(createData.toAddress).toLowerCase() !== req.receiverAddress.toLowerCase()) {
        throw new Error("The merchant address changed. Reopen the signed checkout before paying.");
      }
      const selector = "0xa9059cbb";
      const paddedTo = createData.toAddress.slice(2).padStart(64, "0");
      const paddedAmount = amountWei.toString(16).padStart(64, "0");
      const transferData = selector + paddedTo + paddedAmount;

      const transaction = { from: activeWalletAddress, to: coinAddress, data: transferData, chainId: `0x${cid.toString(16)}` };
      await assertSeraSigner(provider, activeWalletAddress, cid);
      const hash = await provider.request({
        method: "eth_sendTransaction",
        params: [transaction],
      });

      setTxHash(hash as string);

      await fetch("/api/payment/notify", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ txId: createData.txId, txHash: hash, fromAddress: activeWalletAddress }),
      });

    } catch (e: any) {
      setTxError(e instanceof FundingChanged ? "Sera’s maximum changed. Review your USDC balance before signing." : paymentFailureMessage(e));
      if (e instanceof FundingChanged || isWalletCancellation(e) || e?.errorCode === "no_liquidity") {
        setTxId("");
        setPhase("select-coin");
      } else {
        setPhase("failed");
      }
    }
  }, [req, selectedCoin, supportedCoins, paymentWallet, fundingPayer, requiresSeraSwap, receiveAmount, encoded]);

  const openPrivyLogin = useCallback((loginMethods?: PaymentLoginMethod[]) => {
    try {
      if (loginMethods?.length) {
        login({ loginMethods });
        return;
      }
      login();
    } catch {}
  }, [login]);

  /*
    Express pay: a QR scanned by a wallet's own scanner opens this page inside
    that wallet's browser, with the pay token and amount preset by the
    merchant. In that context the connect tap is pure friction — the provider
    is injected and there is exactly one wallet it can be — so trigger the
    wallet connect immediately. One attempt only: if the customer dismisses
    it, the normal buttons are right there and nothing loops.
  */
  const expressConnectTriedRef = useRef(false);
  useEffect(() => {
    if (phase !== "connect" || !ready || authenticated) return;
    if (expressConnectTriedRef.current) return;
    const injected = typeof window !== "undefined" && (window as any).ethereum;
    if (!injected || !req?.payCoin) return;
    expressConnectTriedRef.current = true;
    openPrivyLogin(["wallet"]);
  }, [phase, ready, authenticated, req?.payCoin, openPrivyLogin]);

  const handleConnectWallet = useCallback(() => openPrivyLogin(["wallet"]), [openPrivyLogin]);
  const handleSeraLogin = useCallback(() => openPrivyLogin(["email", "google", "twitter"]), [openPrivyLogin]);
  const handleCopyMerchantAddress = useCallback(async () => {
    if (!req?.receiverAddress) return;
    try {
      await navigator.clipboard.writeText(req.receiverAddress);
      setAddrCopied(true);
      window.setTimeout(() => setAddrCopied(false), 2200);
    } catch {
      setAddrCopied(false);
    }
  }, [req?.receiverAddress]);

  const handlePay = useCallback(async () => {
    if (!req || !selectedCoin || !payAmount || fundingOpen) return;
    setTxError("");
    if (req.orderItems?.length && !req.amount) {
      setRateLoading(true);
      try {
        const [payTotal, receiveTotal] = await Promise.all([
          totalOrderItemsInCoin(req.orderItems, req.receiveCoin, selectedCoin.symbol, chainId),
          totalOrderItemsInCoin(req.orderItems, req.receiveCoin, req.receiveCoin, chainId),
        ]);
        const minimumPayNum = parseDisplayAmount(payTotal.amount);
        const chosenPayAmount = normalizeDecimalAmountText((payAmount || payTotal.amount).replace(/,/g, ""));
        const chosenPayNum = parseDisplayAmount(chosenPayAmount);
        if (!chosenPayAmount || !Number.isFinite(chosenPayNum) || !Number.isFinite(minimumPayNum) || chosenPayNum < minimumPayNum) {
          setAmountError(`Minimum amount is ${payTotal.amount} ${selectedCoin.symbol}`);
          return;
        }
        const finalReceiveAmount = orderReceiveTarget(chosenPayAmount, payTotal.amount,
          receiveTotal.amount, selectedCoin.symbol === req.receiveCoin);
        setOrderMinimumPayAmount(payTotal.amount);
        setPayAmount(chosenPayAmount);
        setReceiveAmount(finalReceiveAmount);
        setUnifiedAmount(`${payTotal.convertedCoins.length ? "~" : ""}${payTotal.amount}`);
        setUnifiedCoin(selectedCoin.symbol);
        setUnifiedNote(payTotal.convertedCoins.length ? `Includes ${payTotal.convertedCoins.join(", ")} converted at live rate` : null);
        await executePay(chosenPayAmount, finalReceiveAmount);
      } catch (error) {
        setTxError(seraRateErrorMessage(error));
        setPhase("failed");
      } finally {
        setRateLoading(false);
      }
      return;
    }
    // If same coin, no rate check needed
    if (selectedCoin.symbol === req.receiveCoin || !req.amount) {
      await executePay(payAmount);
      return;
    }
    // Re-fetch rate to check for changes
    setRateLoading(true);
    try {
      const res = await fetch(`/api/rates?from=${req.receiveCoin}&to=${selectedCoin.symbol}&chainId=${chainId}`);
      const data = await readPaymentApiJson<any>(res);
      if (data.rate) {
        const newConverted = parseFloat(req.amount) * data.rate;
        // This string is what executePay sends, so the rule from fetchRate
        // applies here above all: a locale formatter would give a comma-decimal
        // payer "12,34", and the comma strip in executePay would pay 1234.
        // Same digits as before, just locale-independent.
        const newFormatted = newConverted >= 1
          ? formatDecimalAmount(newConverted, 2)
          : formatDecimalAmount(newConverted);
        const oldNum = parseFloat(payAmount.replace(/,/g, ""));
        const newNum = newConverted;
        const changePct = Math.abs((newNum - oldNum) / oldNum) * 100;
        if (changePct > 0.5) {
          // Rate changed more than 0.5% — ask user
          setPendingNewAmount(newFormatted);
          setPayAmount(newFormatted);
          rateRef.current = data.rate;
          setDisplayRate(`1 ${req.receiveCoin} ≈ ${data.rate >= 1 ? data.rate.toLocaleString(undefined, { maximumFractionDigits: 4 }) : data.rate.toFixed(6)} ${selectedCoin.symbol}`);
          setRateExpiry(Date.now() + RATE_TTL_SECONDS * 1000);
          setCountdown(RATE_TTL_SECONDS);
          setShowRateChanged(true);
          setRateLoading(false);
          return;
        }
        // Rate within tolerance — proceed
        await executePay(newFormatted);
      } else {
        throw new PaymentApiError(res.status);
      }
    } catch (error) {
      setTxError(seraRateErrorMessage(error));
    } finally {
      setRateLoading(false);
    }
  }, [req, selectedCoin, payAmount, executePay, chainId, fundingOpen]);

  const handleDownloadReceipt = useCallback(async () => {
    const W = 80;
    const now = new Date();
    const dateStr = now.toLocaleDateString("en-US", { year: "numeric", month: "long", day: "numeric" });
    const timeStr = now.toLocaleTimeString("en-US", { hour: "2-digit", minute: "2-digit", second: "2-digit" });
    const invoiceId = `SP-${now.toISOString().slice(0,10).replace(/-/g,"")}${Math.random().toString(36).slice(2,8).toUpperCase()}`;
    const paidAmount = requiresSeraSwap ? swapMaximum || swapRequested || "—" : payAmount || req?.amount || "—";
    const paidCoin = selectedCoin?.symbol || req?.payCoin || req?.receiveCoin || "";
    // A swap settles in the receive coin: the link's fixed amount (the order
    // total, for a menu checkout) or, for an open-amount link, the figure the
    // quote recorded. Falling through to paidAmount would print the PAY-coin
    // number under the receive coin's name.
    const receivedAmount = requiresSeraSwap ? (swapReceiveAmountRef.current || req?.amount || null) : paidAmount;
    const receivedCoin = requiresSeraSwap ? (req?.receiveCoin || paidCoin) : paidCoin;
    const referenceAmount = !requiresSeraSwap && req?.amount && req.receiveCoin && req.receiveCoin !== paidCoin
      ? `${req.amount} ${req.receiveCoin}`
      : null;
    const chainName = CHAIN_NAMES[chainId] || "Ethereum";
    const addrShort = req?.receiverAddress ? `${req.receiverAddress.slice(0,6)}...${req.receiverAddress.slice(-4)}` : "";
    const isCrossToken = paidCoin !== receivedCoin;

    const receiptLogo = await getReceiptLogo(req?.receiverAddress, merchantLogo);
    const logoPng = await prepareReceiptLogo(receiptLogo);

    // Calculate dynamic height
    // Header(11) + logo(21) + merchant name(5) + addr(5) + divider(8) + invoice meta(18) + divider(8)
    // + conversion box(8 + boxRows*5.5 + 2) + network(10) + txHash(txHash ? 18 : 0) + divider(10) + footer(20)
    const boxRows = isCrossToken || referenceAmount ? 4 : 3;
    const boxH = 8 + boxRows * 5.5;
    const estimatedH = 11 + 21 + (addrShort ? 10 : 5) + 8 + 18 + 8 + boxH + 2 + 10 + (txHash ? 20 : 0) + 10 + 20;
    const doc = new jsPDF({ unit: "mm", format: [W, Math.max(estimatedH, 140)] });

    // ── Green header bar ──
    doc.setFillColor(0, 200, 83);
    doc.rect(0, 0, W, 11, "F");
    doc.setFont("helvetica", "bold"); doc.setFontSize(7); doc.setTextColor(255, 255, 255);
    doc.text("SERAPAY · PAYMENT RECEIPT", W / 2, 7, { align: "center" });

    // ── Merchant logo or initials avatar ──
    let y = 22;
    const logoSize = 12;
    const logoX = W / 2 - logoSize / 2;
    if (logoPng) {
      doc.addImage(logoPng, "PNG", logoX, y - logoSize / 2, logoSize, logoSize);
    } else {
      doc.setFillColor(255, 255, 255);
      doc.setDrawColor(0, 209, 160); doc.setLineWidth(0.6);
      doc.circle(W / 2, y, logoSize / 2, "FD");
      doc.setFont("helvetica", "bold"); doc.setFontSize(13); doc.setTextColor(0, 209, 160);
      doc.text(getReceiptInitial(merchantName), W / 2, y, { align: "center", baseline: "middle" });
    }
    y += logoSize / 2 + 4;

    doc.setFont("helvetica", "bold"); doc.setFontSize(11); doc.setTextColor(10, 31, 26);
    doc.text(merchantName || "Merchant", W / 2, y, { align: "center" });
    y += 5;
    if (addrShort) {
      doc.setFont("helvetica", "normal"); doc.setFontSize(7); doc.setTextColor(130, 130, 150);
      doc.text(`Wallet: ${addrShort}`, W / 2, y, { align: "center" });
      y += 5;
    }

    // ── Dashed divider ──
    doc.setDrawColor(210, 210, 220); doc.setLineDashPattern([1.2, 1.2], 0); doc.setLineWidth(0.25);
    doc.line(6, y, W - 6, y);
    doc.setLineDashPattern([], 0);
    y += 5;

    // ── Invoice meta (centered block) ──
    doc.setFont("helvetica", "bold"); doc.setFontSize(6.5); doc.setTextColor(160, 160, 180);
    doc.text(`INVOICE ${invoiceId}`, W / 2, y, { align: "center" });
    y += 4.5;
    doc.setFont("helvetica", "normal"); doc.setFontSize(8.5); doc.setTextColor(40, 40, 55);
    doc.text(dateStr, W / 2, y, { align: "center" });
    y += 4.5;
    doc.setFontSize(7); doc.setTextColor(130, 130, 150);
    doc.text(timeStr, W / 2, y, { align: "center" });
    y += 6;

    // ── Solid divider ──
    doc.setDrawColor(230, 230, 235); doc.setLineDashPattern([], 0); doc.setLineWidth(0.25);
    doc.line(6, y, W - 6, y);
    y += 5;

    // ── Currency Conversion box ──
    doc.setFillColor(242, 252, 247); doc.setDrawColor(0, 180, 100); doc.setLineWidth(0.3);
    doc.roundedRect(5, y, W - 10, boxH, 2, 2, "FD");
    y += 5;
    doc.setFont("helvetica", "bold"); doc.setFontSize(7); doc.setTextColor(0, 140, 80);
    doc.text("Payment Details", 9, y);
    y += 5.5;
    const row = (label: string, value: string, bold = false, accent = false) => {
      doc.setFont("helvetica", bold ? "bold" : "normal");
      doc.setFontSize(8);
      doc.setTextColor(accent ? 0 : 28, accent ? 140 : 28, accent ? 80 : 30);
      doc.text(label, 9, y);
      doc.text(value, W - 9, y, { align: "right" });
      y += 5.5;
    };
    row(requiresSeraSwap ? (swapMaximum ? "Maximum debit" : "Requested amount") : "Customer Paid:", `${paidAmount} ${paidCoin}`, true);
    if (receivedAmount) row("Merchant Receives:", `${receivedAmount} ${receivedCoin}`, true);
    if (referenceAmount) {
      row("Reference:", referenceAmount);
    }
    if (isCrossToken && receivedAmount && !requiresSeraSwap) {
      const rateNum = parseFloat(paidAmount) / parseFloat(receivedAmount);
      row("Rate:", `1 ${receivedCoin} = ${isNaN(rateNum) ? "—" : rateNum.toFixed(4)} ${paidCoin}`);
    }
    row("SeraPay Fee:", "$0.00 (0%)", true, true);
    y += 2;

    // ── Network info ──
    doc.setFont("helvetica", "normal"); doc.setFontSize(7); doc.setTextColor(160, 160, 180);
    doc.text(`Network: ${chainName}  ·  SeraPay Fee: $0.00`, W / 2, y, { align: "center" });
    y += 7;

    // ── TX hash ──
    if (txHash) {
      doc.setFont("helvetica", "bold"); doc.setFontSize(6.5); doc.setTextColor(160, 165, 175);
      doc.text("Transaction Hash", 6, y);
      y += 4;
      doc.setFont("courier", "normal"); doc.setFontSize(5.5); doc.setTextColor(60, 65, 80);
      const lines = doc.splitTextToSize(txHash, W - 12);
      doc.text(lines, 6, y);
      y += lines.length * 3.8 + 3;
      doc.setFont("helvetica", "bold"); doc.setFontSize(7); doc.setTextColor(0, 163, 125);
      doc.text("View on Etherscan »", W - 6, y, { align: "right" });
      y += 6;
    }

    // ── Order Items (if present) ──
    const orderItems = req?.orderItems;
    if (orderItems && orderItems.length > 0) {
      doc.setDrawColor(210, 210, 220); doc.setLineDashPattern([1.2, 1.2], 0); doc.setLineWidth(0.25);
      doc.line(6, y, W - 6, y);
      doc.setLineDashPattern([], 0);
      y += 5;

      doc.setFont("helvetica", "bold"); doc.setFontSize(7); doc.setTextColor(0, 140, 80);
      doc.text(req?.menuName ? `ORDER · ${req.menuName.toUpperCase()}` : "ORDER ITEMS", 9, y);
      y += 5;

      orderItems.forEach((oi) => {
        const lineTotal = (parseFloat(oi.p) * oi.q).toFixed(2);
        const label = oi.q > 1 ? `${oi.q}× ${oi.n}` : oi.n;
        doc.setFont("helvetica", "normal"); doc.setFontSize(7.5); doc.setTextColor(28, 28, 30);
        const labelLines = doc.splitTextToSize(label, W - 28);
        doc.text(labelLines, 9, y);
        doc.setFont("helvetica", "bold"); doc.setFontSize(7.5); doc.setTextColor(28, 28, 30);
        doc.text(`${lineTotal} ${receivedCoin}`, W - 9, y, { align: "right" });
        y += labelLines.length * 4.5;
      });

      // Subtotal line
      doc.setDrawColor(220, 220, 225); doc.setLineWidth(0.2);
      doc.line(6, y, W - 6, y);
      y += 4;
      doc.setFont("helvetica", "bold"); doc.setFontSize(8); doc.setTextColor(0, 140, 80);
      doc.text("Total", 9, y);
      doc.text(receivedAmount ? `${receivedAmount} ${receivedCoin}` : "—", W - 9, y, { align: "right" });
      y += 6;
    }

    // ── Dashed divider ──
    doc.setDrawColor(210, 210, 220); doc.setLineDashPattern([1.2, 1.2], 0); doc.setLineWidth(0.25);
    doc.line(6, y, W - 6, y);
    doc.setLineDashPattern([], 0);
    y += 6;

    // ── Footer ──
    doc.setFont("helvetica", "normal"); doc.setFontSize(8); doc.setTextColor(80, 85, 100);
    doc.text("Thank you for your purchase!", W / 2, y, { align: "center" });
    y += 5;
    doc.setFont("helvetica", "bold"); doc.setFontSize(8); doc.setTextColor(0, 140, 80);
    doc.text("Powered by SeraPay · Sera Protocol", W / 2, y, { align: "center" });
    y += 4.5;
    doc.setFont("helvetica", "normal"); doc.setFontSize(7); doc.setTextColor(160, 160, 180);
    doc.text("Zero fees · Instant settlement · Self-custody", W / 2, y, { align: "center" });

    doc.save(`serapay-receipt-${invoiceId}.pdf`);
  }, [req, txHash, payAmount, swapMaximum, swapRequested, selectedCoin, merchantName, merchantLogo, requiresSeraSwap]);

  const centredWrap: React.CSSProperties = {
    maxWidth: 480, margin: "0 auto", width: "100%",
  };

  // Countdown colour
  const countdownColor = countdown <= 10 ? "#FF3B30" : countdown <= 20 ? "#F59E0B" : "rgba(60,60,67,0.4)";

  // ── Invalid ──────────────────────────────────────────────────────────
  if (phase === "invalid") {
    return (
      <div style={{ minHeight: "100dvh", background: "#F2F2F7", fontFamily: font, display: "flex", alignItems: "center", justifyContent: "center", padding: 24 }}>
        <div style={{ background: "#fff", borderRadius: 20, padding: "32px 24px", textAlign: "center", maxWidth: 360, boxShadow: "0 2px 24px rgba(0,0,0,0.07)" }}>
          <div style={{ width: 56, height: 56, borderRadius: "50%", background: "#FFF0F0", display: "flex", alignItems: "center", justifyContent: "center", margin: "0 auto 16px" }}>
            <svg width="24" height="24" fill="none" viewBox="0 0 24 24" stroke="#FF3B30" strokeWidth={2}><path strokeLinecap="round" strokeLinejoin="round" d="M12 9v4m0 4h.01M10.29 3.86L1.82 18a2 2 0 001.71 3h16.94a2 2 0 001.71-3L13.71 3.86a2 2 0 00-3.42 0z" /></svg>
          </div>
          <h2 style={{ fontSize: 18, fontWeight: 700, color: "#1C1C1E", margin: "0 0 8px" }}>{t.invalidLink}</h2>
          <p style={{ fontSize: 14, color: "rgba(60,60,67,0.6)", margin: 0 }}>{t.invalidLinkDesc}</p>
        </div>
        <style>{`@keyframes spin { to { transform: rotate(360deg); } }`}</style>
      </div>
    );
  }

  // ── Loading ──────────────────────────────────────────────────────────
  if (phase === "loading") {
    return (
      <div style={{ minHeight: "100dvh", background: "#F2F2F7", fontFamily: font, display: "flex", alignItems: "center", justifyContent: "center" }}>
        <Spinner size={36} />
        <style>{`@keyframes spin { to { transform: rotate(360deg); } }`}</style>
      </div>
    );
  }

  // ── Success ──────────────────────────────────────────────────────────
  if (phase === "success") {
    return (
      <div style={{ minHeight: "100dvh", background: "#F2FAF6", fontFamily: font, display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", padding: 24 }}>
        <div style={{ background: "#fff", borderRadius: 24, padding: "36px 28px", textAlign: "center", maxWidth: 420, width: "100%", boxShadow: "0 4px 32px rgba(0,0,0,0.08)" }}>
          <div style={{ position: "relative", width: 80, height: 80, margin: "0 auto 20px" }}>
            {merchantLogo ? (
              <img src={merchantLogo} alt={merchantName || "Merchant"} style={{ width: 80, height: 80, borderRadius: "50%", objectFit: "cover", border: "3px solid rgba(0,209,160,0.25)", boxShadow: "0 8px 24px rgba(78,206,154,0.25)" }} />
            ) : (
              <div style={{ width: 80, height: 80, borderRadius: "50%", background: "linear-gradient(135deg, #4ECE9A22, #3AB88222)", border: "3px solid rgba(0,209,160,0.25)", display: "flex", alignItems: "center", justifyContent: "center", fontSize: 26, fontWeight: 700, color: "#00B88A" }}>
                {(merchantName || "S").split(" ").map((w: string) => w[0]).join("").slice(0, 2).toUpperCase()}
              </div>
            )}
            <div style={{ position: "absolute", bottom: 0, right: 0, width: 26, height: 26, borderRadius: "50%", background: "linear-gradient(135deg, #4ECE9A, #3AB882)", display: "flex", alignItems: "center", justifyContent: "center", boxShadow: "0 2px 8px rgba(78,206,154,0.5)", border: "2px solid #fff" }}>
              <svg width="13" height="13" fill="none" viewBox="0 0 24 24" stroke="#fff" strokeWidth={3}><path strokeLinecap="round" strokeLinejoin="round" d="M5 13l4 4L19 7" /></svg>
            </div>
          </div>
          <h2 style={{ fontSize: 22, fontWeight: 800, color: "#0A1F1A", margin: "0 0 6px", letterSpacing: "-0.5px" }}>{t.paymentSuccess}</h2>
          <p style={{ fontSize: 14, color: "rgba(60,60,67,0.6)", margin: "0 0 24px" }}>{merchantName ? `Payment to ${merchantName}` : "Your payment has been submitted on-chain."}</p>
          <div style={{ background: "#F4FBF8", borderRadius: 16, padding: "16px 20px", marginBottom: 16, border: "1px solid rgba(78,206,154,0.2)" }}>
            <p style={{ fontSize: 12, color: "rgba(60,60,67,0.4)", margin: "0 0 4px", fontWeight: 500 }}>{requiresSeraSwap ? (swapMaximum ? "MAXIMUM DEBIT" : "REQUESTED AMOUNT") : "AMOUNT SENT"}</p>
            <p style={{ fontSize: 26, fontWeight: 800, color: "#0A1F1A", margin: 0 }}>
              {requiresSeraSwap ? swapMaximum || swapRequested || "—" : payAmount || req?.amount || "—"} <span style={{ color: "#00D1A0" }}>{selectedCoin?.symbol || req?.receiveCoin}</span>
            </p>
          </div>
          {/* Itemised order */}
          {req?.orderItems && req.orderItems.length > 0 && (
            <div style={{ background: "#F9F9FB", borderRadius: 14, padding: "12px 16px", marginBottom: 16, border: "1px solid rgba(0,0,0,0.05)", textAlign: "left" }}>
              <p style={{ fontSize: 11, color: "rgba(60,60,67,0.4)", margin: "0 0 8px", fontWeight: 600, letterSpacing: "0.05em" }}>{req.menuName ? `ORDER · ${req.menuName.toUpperCase()}` : "ORDER ITEMS"}</p>
              {req.orderItems.map((oi, i) => (
                <div key={i} style={{ display: "flex", justifyContent: "space-between", alignItems: "baseline", marginBottom: 4 }}>
                  <span style={{ fontSize: 13, color: "#1C1C1E", flex: 1, paddingRight: 8 }}>{oi.q > 1 ? `${oi.q}× ` : ""}{oi.n}</span>
                  <span style={{ fontSize: 13, fontWeight: 600, color: "#1C1C1E", whiteSpace: "nowrap" }}>{(parseFloat(oi.p) * oi.q).toFixed(2)} {oi.c || req.receiveCoin}</span>
                </div>
              ))}
              <div style={{ borderTop: "1px solid rgba(0,0,0,0.06)", marginTop: 8, paddingTop: 8, display: "flex", justifyContent: "space-between" }}>
                <span style={{ fontSize: 13, fontWeight: 700, color: "#1C1C1E" }}>Total</span>
                <span style={{ fontSize: 13, fontWeight: 700, color: "#00B88A" }}>{req.amount} {req.receiveCoin}</span>
              </div>
            </div>
          )}
          {txHash && (
            <button onClick={async () => { await navigator.clipboard.writeText(txHash); setCopied(true); setTimeout(() => setCopied(false), 2000); }} style={{ width: "100%", background: "#F9F9FB", border: "1px solid rgba(0,0,0,0.06)", borderRadius: 12, padding: "10px 14px", cursor: "pointer", display: "flex", alignItems: "center", gap: 8, marginBottom: 20 }}>
              <span style={{ fontSize: 11, color: "rgba(60,60,67,0.5)", fontFamily: "monospace", flex: 1, textAlign: "left", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{txHash}</span>
              <svg width="13" height="13" fill="none" viewBox="0 0 24 24" stroke={copied ? "#00D1A0" : "rgba(60,60,67,0.3)"} strokeWidth={2}><path strokeLinecap="round" strokeLinejoin="round" d="M8 16H6a2 2 0 01-2-2V6a2 2 0 012-2h8a2 2 0 012 2v2m-6 12h8a2 2 0 002-2v-8a2 2 0 00-2-2h-8a2 2 0 00-2 2v8a2 2 0 002 2z" /></svg>
            </button>
          )}
          <button onClick={handleDownloadReceipt} className="serapay-action-primary serapay-shine-button" style={{ width: "100%", height: 52, borderRadius: 14, background: "linear-gradient(135deg, #4ECE9A, #3AB882)", border: "none", color: "#fff", fontSize: 15, fontWeight: 700, cursor: "pointer", display: "flex", alignItems: "center", justifyContent: "center", gap: 8, boxShadow: "0 6px 20px rgba(78,206,154,0.28)" }}>
            <svg width="16" height="16" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}><path strokeLinecap="round" strokeLinejoin="round" d="M4 16v1a3 3 0 003 3h10a3 3 0 003-3v-1m-4-4l-4 4m0 0l-4-4m4 4V4" /></svg>
            Download Receipt (PDF)
          </button>
          <button onClick={() => { window.location.assign(buildClientAppUrl("/")); }} style={{ width: "100%", height: 48, borderRadius: 14, background: "#fff", border: "1px solid rgba(0,0,0,0.08)", color: "#0A1F1A", fontSize: 14, fontWeight: 700, cursor: "pointer", display: "flex", alignItems: "center", justifyContent: "center", gap: 8, marginTop: 10 }}>
            Return to SeraPay
          </button>
          {txHash && <a href={`${chainId === TEST_PAYMENT_CHAIN_ID ? "https://sepolia.etherscan.io" : "https://etherscan.io"}/tx/${txHash}`} target="_blank" rel="noreferrer" style={{ display: "block", marginTop: 12, fontSize: 12, color: "#00B88A", textDecoration: "none", fontWeight: 500 }}>View on Etherscan →</a>}
          {activeWalletAddress && (
            <a href={`/wallet/history/${activeWalletAddress}`} style={{ display: "block", marginTop: 8, fontSize: 12, color: "rgba(60,60,67,0.4)", textDecoration: "none", fontWeight: 500 }}>View all my payments →</a>
          )}
        </div>
        <style>{`@keyframes spin { to { transform: rotate(360deg); } }`}</style>
      </div>
    );
  }

  // ── Failed ───────────────────────────────────────────────────────────
  if (phase === "failed") {
    return (
      <div style={{ minHeight: "100dvh", background: "#F2F2F7", fontFamily: font, display: "flex", alignItems: "center", justifyContent: "center", padding: 24 }}>
        <div style={{ background: "#fff", borderRadius: 24, padding: "32px 24px", textAlign: "center", maxWidth: 360, width: "100%", boxShadow: "0 2px 24px rgba(0,0,0,0.07)" }}>
          <div style={{ width: 64, height: 64, borderRadius: "50%", background: "#FFF0F0", display: "flex", alignItems: "center", justifyContent: "center", margin: "0 auto 16px" }}>
            <svg width="28" height="28" fill="none" viewBox="0 0 24 24" stroke="#FF3B30" strokeWidth={2.5}><path strokeLinecap="round" strokeLinejoin="round" d="M6 18L18 6M6 6l12 12" /></svg>
          </div>
          <h2 style={{ fontSize: 20, fontWeight: 700, color: "#1C1C1E", margin: "0 0 8px" }}>{t.paymentFailed}</h2>
          <p style={{ fontSize: 13, color: "rgba(60,60,67,0.6)", margin: "0 0 20px", lineHeight: 1.5 }}>{txError || "Something went wrong."}</p>
          <button onClick={() => { setPhase("select-coin"); setTxError(""); }} style={{ width: "100%", height: 50, borderRadius: 14, background: "#FF3B30", border: "none", color: "#fff", fontSize: 15, fontWeight: 700, cursor: "pointer" }}>{t.tryAgain}</button>
        </div>
        <style>{`@keyframes spin { to { transform: rotate(360deg); } }`}</style>
      </div>
    );
  }

  const activePaymentCoin = selectedCoin?.symbol || req?.payCoin || req?.receiveCoin;
  const crossCurrencyReceiveLabel = getCrossCurrencyReceiveLabel(activePaymentCoin, req?.receiveCoin, req?.amount, requiresSeraSwap);
  const isSameCoin = Boolean(activePaymentCoin && req?.receiveCoin && activePaymentCoin.toUpperCase() === req.receiveCoin.toUpperCase());
  const showCountdown = !!rateExpiry && !!selectedCoin && (hasOrderItems || (!isSameCoin && !!req?.amount));
  const paymentAmountReady = Boolean(payAmount && Number.isFinite(parseDisplayAmount(payAmount)) && parseDisplayAmount(payAmount) > 0);
  const isPaymentTestnet = chainId === 11155111;
  const returnToOrder = () => {
    if (req?.menuSlug) {
      window.location.href = `/menu/${req.menuSlug}?chainId=${chainId}`;
      return;
    }
    if (window.history.length > 1) {
      window.history.back();
      return;
    }
    window.location.href = "/menu";
  };
  const payOptionStyle: React.CSSProperties = {
    width: "100%",
    minHeight: 58,
    borderRadius: 14,
    border: "1px solid rgba(0,0,0,0.07)",
    background: "#fff",
    color: "#1C1C1E",
    cursor: "pointer",
    display: "flex",
    alignItems: "center",
    gap: 12,
    padding: "10px 12px",
    textAlign: "left",
  };
  return (
    <div dir={isRTL ? "rtl" : "ltr"} lang={locale} style={{ minHeight: "100dvh", background: "#F2F2F7", fontFamily: font }}>
      {/* Header */}
      <SeraPayHeader
        maxWidth={1240}
        compact
        afterLogoContent={<HeaderNetworkBadge isTestnet={isPaymentTestnet} />}
        walletAddress={activeWalletAddress || ""}
      />

      <div style={{ ...centredWrap, padding: "16px 16px 40px" }}>
        {/* Merchant info */}
        {req && (
          <div style={{ textAlign: "center", marginBottom: 16, padding: "4px 0 8px" }}>
            <div style={{ display: "flex", justifyContent: "center", marginBottom: 10 }}>
              {merchantLogo ? (
                <img src={merchantLogo} alt={merchantName || "Merchant"} style={{ width: 64, height: 64, borderRadius: "50%", objectFit: "cover", border: "2px solid rgba(0,209,160,0.2)", boxShadow: "0 2px 12px rgba(0,0,0,0.08)" }} />
              ) : merchantName ? (
                <div style={{ width: 64, height: 64, borderRadius: "50%", background: "linear-gradient(135deg, #4ECE9A22, #3AB88222)", border: "2px solid rgba(0,209,160,0.25)", display: "flex", alignItems: "center", justifyContent: "center", fontSize: 22, fontWeight: 700, color: "#00B88A" }}>
                  {merchantName.split(" ").map((w: string) => w[0]).join("").slice(0, 2).toUpperCase()}
                </div>
              ) : null}
            </div>
            {merchantName && (
              <p style={{ fontSize: 16, fontWeight: 700, color: "#1C1C1E", margin: 0 }}>{merchantName}</p>
            )}
            <div style={{ display: "flex", alignItems: "center", justifyContent: "center", gap: 6, marginTop: merchantName ? 6 : 0, minWidth: 0 }}>
              <span
                title={req.receiverAddress}
                style={{ minWidth: 0, maxWidth: "calc(100% - 34px)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", color: "rgba(60,60,67,0.48)", fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace", fontSize: 11 }}
              >
                {`${req.receiverAddress.slice(0, 6)}...${req.receiverAddress.slice(-6)}`}
              </span>
              <button
                type="button"
                onClick={handleCopyMerchantAddress}
                aria-label={addrCopied ? "Merchant wallet address copied" : "Copy merchant wallet address"}
                title={addrCopied ? "Copied" : "Copy wallet address"}
                style={{ width: 26, height: 26, borderRadius: 9, border: "1px solid rgba(0,0,0,0.06)", background: addrCopied ? "#E6FAF5" : "#fff", color: addrCopied ? "#00A87A" : "#8A9E98", display: "inline-flex", alignItems: "center", justifyContent: "center", cursor: "pointer", flexShrink: 0 }}
              >
                {addrCopied
                  ? <svg width="13" height="13" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2.5}><path strokeLinecap="round" strokeLinejoin="round" d="M5 13l4 4L19 7" /></svg>
                  : <svg width="13" height="13" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}><path strokeLinecap="round" strokeLinejoin="round" d="M8 16H6a2 2 0 01-2-2V6a2 2 0 012-2h8a2 2 0 012 2v2m-6 12h8a2 2 0 002-2v-8a2 2 0 00-2-2h-8a2 2 0 00-2 2v8a2 2 0 002 2z" /></svg>
                }
              </button>
            </div>
            {crossCurrencyReceiveLabel && (
              <p style={{ fontSize: 11, color: "rgba(60,60,67,0.48)", margin: "4px 0 0", fontWeight: 600 }}>
                {crossCurrencyReceiveLabel}
              </p>
            )}
          </div>
        )}

        {/* Description from payment request — only show if no structured order items */}
        {req?.description && !(req?.orderItems && req.orderItems.length > 0) && (
          <div style={{ background: "rgba(0,209,160,0.06)", borderRadius: 12, padding: "10px 14px", marginBottom: 12, border: "1px solid rgba(0,209,160,0.15)", textAlign: "center" }}>
            <p style={{ fontSize: 13, color: "#1C1C1E", margin: 0, lineHeight: 1.5 }}>{req.description}</p>
          </div>
        )}

        {/* Amount card */}
        {req && (
          <div style={{ background: "#fff", borderRadius: 20, padding: "20px", marginBottom: 12, boxShadow: "0 1px 8px rgba(0,0,0,0.07)", textAlign: "center" }}>
            {(rateLoading || unifiedLoading) ? (
              <div style={{ display: "flex", alignItems: "center", justifyContent: "center", gap: 10, padding: "8px 0" }}>
                <Spinner size={20} />
                <span style={{ fontSize: 13, color: "rgba(60,60,67,0.4)" }}>{t.calculating}</span>
              </div>
            ) : (
              <>
                <p style={{ fontSize: 11, fontWeight: 600, color: "rgba(60,60,67,0.4)", textTransform: "uppercase", letterSpacing: "0.08em", margin: "0 0 8px" }}>
                  {payAmount || req.amount || unifiedAmount ? "Amount Due" : "Open Amount"}
                </p>
                {showEditableAmount ? (
                  // Open-amount: always show the editable input — never replace it with static display
                  <>
                    <div style={{ display: "flex", alignItems: "center", justifyContent: "center", gap: 8, flexWrap: "wrap" }}>
                      <input
                        type="text"
                        inputMode="decimal"
                        placeholder="0.00"
                        value={payAmount ?? ""}
                        disabled={fundingOpen}
                        autoFocus
                        onChange={e => {
                          const clean = limitDecimalPlaces(e.target.value);
                          setPayAmount(clean || null);
                        }}
                        onKeyDown={e => {
                          // Prevent Enter from bubbling to any parent handler
                          if (e.key === "Enter") e.preventDefault();
                        }}
                        aria-label="Enter payment amount"
                        style={{ fontSize: 36, fontWeight: 800, color: amountError ? "#FF3B30" : "#0A1F1A", border: "none", borderBottom: `2px solid ${amountError ? "#FF3B30" : "rgba(0,209,160,0.4)"}`, outline: "none", background: "transparent", width: 160, textAlign: "right", fontFamily: font, letterSpacing: "-0.5px" }}
                      />
                      <button disabled={fundingOpen} onClick={() => setShowCoinSheet(true)} aria-label="Select payment coin" style={{ background: "none", border: "none", padding: 0, cursor: "pointer", color: "#00D1A0", fontSize: 32, fontWeight: 800, letterSpacing: "-0.5px", display: "inline-flex", alignItems: "center", gap: 4 }}>
                        {selectedCoin?.symbol ?? req.payCoin ?? req.receiveCoin ?? "USDT"}
                        <ChevronDown size={16} strokeWidth={2.6} style={{ marginTop: -2 }} />
                      </button>
                    </div>
                    {amountError && <p style={{ fontSize: 11, color: "#FF3B30", margin: "6px 0 0", fontWeight: 500 }}>{amountError}</p>}
                  </>
                ) : unifiedAmount && unifiedCoin ? (
                  // Itemised order: show the recalculated amount in the selected payment coin.
                  <>
                    <p style={{ display: "flex", alignItems: "baseline", justifyContent: "center", gap: 8, flexWrap: "wrap", fontSize: 32, fontWeight: 800, color: "#0A1F1A", margin: "0 0 4px", letterSpacing: "-0.5px" }}>
                      <span>{unifiedAmount}</span>
                      <button disabled={fundingOpen} onClick={() => setShowCoinSheet(true)} style={{ background: "none", border: "none", padding: 0, cursor: "pointer", color: "#00D1A0", fontSize: 32, fontWeight: 800, letterSpacing: "-0.5px", display: "inline-flex", alignItems: "center", gap: 4 }}>
                        {selectedCoin?.symbol ?? unifiedCoin}
                        <ChevronDown size={16} strokeWidth={2.6} style={{ marginTop: -2 }} />
                      </button>
                    </p>
                    {unifiedNote && (
                      <p style={{ fontSize: 11, color: "rgba(60,60,67,0.45)", margin: "0 0 2px", lineHeight: 1.4 }}>{unifiedNote}</p>
                    )}
                    {displayRate && (
                      <p style={{ fontSize: 11, color: "rgba(60,60,67,0.35)", margin: 0 }}>{displayRate}</p>
                    )}
                  </>
                ) : payAmount ? (
                  // Fixed-amount with calculated pay amount
                  <>
                    <p style={{ display: "flex", alignItems: "baseline", justifyContent: "center", gap: 8, flexWrap: "wrap", fontSize: 32, fontWeight: 800, color: "#0A1F1A", margin: "0 0 4px", letterSpacing: "-0.5px" }}>
                      <span>{payAmount}</span>
                      <button disabled={fundingOpen} onClick={() => setShowCoinSheet(true)} style={{ background: "none", border: "none", padding: 0, cursor: "pointer", color: "#00D1A0", fontSize: 32, fontWeight: 800, letterSpacing: "-0.5px", display: "inline-flex", alignItems: "center", gap: 4 }}>
                        {selectedCoin?.symbol ?? req.payCoin ?? req.receiveCoin}
                        <ChevronDown size={16} strokeWidth={2.6} style={{ marginTop: -2 }} />
                      </button>
                    </p>
                    {!isSameCoin && req.amount && req.receiveCoin && (
                      <p style={{ fontSize: 12, color: "rgba(60,60,67,0.4)", margin: "0 0 4px" }}>
                        {requiresSeraSwap
                          ? `Merchant receives ${req.amount} ${req.receiveCoin}`
                          : `Direct payment equivalent to ${req.amount} ${req.receiveCoin}`}
                      </p>
                    )}
                    {displayRate && (
                      <p style={{ fontSize: 11, color: "rgba(60,60,67,0.35)", margin: 0 }}>{displayRate}</p>
                    )}
                  </>
                ) : req.amount ? (
                  // Fixed-amount, no pay coin selected yet — show receive amount
                  <p style={{ display: "flex", alignItems: "baseline", justifyContent: "center", gap: 8, flexWrap: "wrap", fontSize: 32, fontWeight: 800, color: "#0A1F1A", margin: 0, letterSpacing: "-0.5px" }}>
                    <span>{req.amount}</span>
                    <button disabled={fundingOpen} onClick={() => setShowCoinSheet(true)} style={{ background: "none", border: "none", padding: 0, cursor: "pointer", color: "#00D1A0", fontSize: 32, fontWeight: 800, letterSpacing: "-0.5px", display: "inline-flex", alignItems: "center", gap: 4 }}>
                      {selectedCoin?.symbol ?? req.payCoin ?? req.receiveCoin}
                      <ChevronDown size={16} strokeWidth={2.6} style={{ marginTop: -2 }} />
                    </button>
                  </p>
                ) : null}
                {/* Countdown timer */}
                {showCountdown && (
                  <div style={{ display: "flex", alignItems: "center", justifyContent: "center", gap: 4, marginTop: 10 }}>
                    <svg width="11" height="11" fill="none" viewBox="0 0 24 24" stroke={countdownColor} strokeWidth={2}><circle cx="12" cy="12" r="10" /><path strokeLinecap="round" d="M12 6v6l4 2" /></svg>
                    <span style={{ fontSize: 11, color: countdownColor, fontVariantNumeric: "tabular-nums" }}>
                      Rate refreshes in {countdown}s
                    </span>
                  </div>
                )}
                {/* Connected wallet's balance of the selected coin. Turns red
                    when it cannot cover the amount due, so a wrong active
                    account is visible before the wallet rejects the payment. */}
                {walletBalance !== null && selectedCoin ? (
                  <p style={{
                    fontSize: 11,
                    margin: "8px 0 0",
                    fontVariantNumeric: "tabular-nums",
                    color: Number(walletBalance) < Number(String(payAmount ?? "").replace(/,/g, "") || 0)
                      ? "#B42318"
                      : "rgba(60,60,67,0.35)",
                  }}>
                    Balance: {walletBalance} {selectedCoin.symbol}
                  </p>
                ) : null}
              </>
            )}
          </div>
        )}

        {/* Collapsible order items — shown below amount card when order has items */}
        {req?.orderItems && req.orderItems.length > 0 && (
          <div style={{ background: "#fff", borderRadius: 16, marginBottom: 12, boxShadow: "0 1px 6px rgba(0,0,0,0.06)", overflow: "hidden" }}>
            <button
              onClick={() => setOrderItemsExpanded(v => !v)}
              style={{ width: "100%", display: "flex", alignItems: "center", justifyContent: "space-between", padding: "12px 16px", background: "none", border: "none", cursor: "pointer" }}
            >
              <span style={{ fontSize: 13, fontWeight: 600, color: "#1C1C1E" }}>
                {req.menuName ? `${req.menuName} · ` : ""}{req.orderItems.length} item{req.orderItems.length !== 1 ? "s" : ""}
              </span>
              <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                <span style={{ fontSize: 13, fontWeight: 700, color: "#00B88A" }}>
                  {unifiedAmount && unifiedCoin ? `${unifiedAmount} ${unifiedCoin}` : `${req.amount} ${req.receiveCoin}`}
                </span>
                <svg width="14" height="14" fill="none" viewBox="0 0 24 24" stroke="rgba(60,60,67,0.4)" strokeWidth={2.5} style={{ transform: orderItemsExpanded ? "rotate(180deg)" : "none", transition: "transform 0.2s" }}><path strokeLinecap="round" strokeLinejoin="round" d="M19 9l-7 7-7-7" /></svg>
              </div>
            </button>
            {orderItemsExpanded && (() => {
              // Compute per-currency totals for the expanded view
              const itemCoinTotals: Record<string, number> = {};
              for (const oi of req.orderItems!) {
                const c = oi.c || req.receiveCoin;
                itemCoinTotals[c] = (itemCoinTotals[c] || 0) + parseFloat(oi.p) * oi.q;
              }
              const itemCoinEntries = Object.entries(itemCoinTotals);
              return (
                <div style={{ padding: "0 16px 12px", borderTop: "1px solid rgba(0,0,0,0.05)" }}>
                  {req.orderItems!.map((oi, i) => (
                    <div key={i} style={{ display: "flex", justifyContent: "space-between", alignItems: "baseline", padding: "6px 0", borderBottom: i < req.orderItems!.length - 1 ? "1px solid rgba(0,0,0,0.04)" : "none" }}>
                      <span style={{ fontSize: 13, color: "#1C1C1E", flex: 1, paddingRight: 8 }}>{oi.q > 1 ? `${oi.q}× ` : ""}{oi.n}</span>
                      <span style={{ fontSize: 13, fontWeight: 600, color: "#1C1C1E", whiteSpace: "nowrap" }}>{(parseFloat(oi.p) * oi.q).toFixed(2)} {oi.c || req.receiveCoin}</span>
                    </div>
                  ))}
                  {itemCoinEntries.map(([c, amt]) => (
                    <div key={c} style={{ display: "flex", justifyContent: "space-between", paddingTop: 8, marginTop: 4, borderTop: "1px solid rgba(0,0,0,0.08)" }}>
                      <span style={{ fontSize: 13, fontWeight: 700, color: "#1C1C1E" }}>{itemCoinEntries.length > 1 ? `Total ${c}` : "Total"}</span>
                      <span style={{ fontSize: 13, fontWeight: 700, color: "#00B88A" }}>{amt.toFixed(2)} {c}</span>
                    </div>
                  ))}
                </div>
              );
            })()}
          </div>
        )}

        {/* Connect wallet */}
        {phase === "connect" && (
          <div style={{ background: "#fff", borderRadius: 20, padding: "24px", boxShadow: "0 1px 8px rgba(0,0,0,0.07)" }}>
            <h3 style={{ fontSize: 16, fontWeight: 700, color: "#1C1C1E", margin: "0 0 8px" }}>Pay with</h3>
            <div style={{ display: "grid", gap: 10 }}>
              <button onClick={handleConnectWallet} style={{ ...payOptionStyle, borderColor: "rgba(0,168,122,0.28)", background: "#F4FBF8" }}>
                <span style={{ width: 36, height: 36, borderRadius: 12, background: "#E6FAF5", color: "#00A87A", display: "flex", alignItems: "center", justifyContent: "center", flex: "0 0 auto" }}><Wallet size={18} /></span>
                <span style={{ flex: 1, minWidth: 0 }}>
                  <span style={{ display: "block", fontSize: 14, fontWeight: 750 }}>Connect existing wallet</span>
                  <span style={{ display: "block", fontSize: 12, color: "rgba(60,60,67,0.5)", marginTop: 2 }}>Use an EVM wallet to sign and pay</span>
                </span>
                <ChevronRight size={18} color="rgba(60,60,67,0.35)" />
              </button>
              <button onClick={handleSeraLogin} style={payOptionStyle}>
                <span style={{ width: 36, height: 36, borderRadius: 12, background: "#F4FBF8", display: "flex", alignItems: "center", justifyContent: "center", flex: "0 0 auto", overflow: "hidden" }}><img src="/apple-icon-180x180.png" alt="" style={{ width: 28, height: 28, borderRadius: "50%", display: "block" }} /></span>
                <span style={{ flex: 1, minWidth: 0 }}>
                  <img src="/sera-logo.svg" alt="Sera.cx" style={{ display: "block", height: 14, width: 82, objectFit: "contain", objectPosition: "left center" }} />
                  <span style={{ display: "block", fontSize: 12, color: "rgba(60,60,67,0.5)", marginTop: 2 }}>Sign in with Sera</span>
                </span>
                <ChevronRight size={18} color="rgba(60,60,67,0.35)" />
              </button>
            </div>
            {hasOrderItems ? (
              <button type="button" onClick={() => setShowLeaveCheckout(true)} className="serapay-back-link" style={{ display: "block", width: "100%", marginTop: 12, textAlign: "center", color: "rgba(60,60,67,0.46)", fontSize: 13, fontWeight: 700, textDecoration: "none", background: "none", border: "none", cursor: "pointer" }}>
                Back to order
              </button>
            ) : null}
          </div>
        )}

        {/* Pay action — single card: shows Confirm & Pay once coin selected, or prompt to tap coin */}
        {phase === "select-coin" && req && (
          <div style={{ background: "#fff", borderRadius: 20, padding: "20px", boxShadow: "0 1px 8px rgba(0,0,0,0.07)" }}>
            {/* Fee / network info */}
            {selectedCoin && (
              <div style={{ background: "#F9F9FB", borderRadius: 14, padding: "12px 16px", marginBottom: 16 }}>
                <div style={{ display: "flex", justifyContent: "space-between", marginBottom: 6 }}>
                  <span style={{ fontSize: 12, color: "rgba(60,60,67,0.5)" }}>SeraPay Fee</span>
                  <span style={{ fontSize: 12, fontWeight: 600, color: "#00B88A" }}>0%</span>
                </div>
                <div style={{ display: "flex", justifyContent: "space-between" }}>
                  <span style={{ fontSize: 12, color: "rgba(60,60,67,0.5)" }}>Network</span>
                  <span style={{ fontSize: 12, fontWeight: 600, color: "#1C1C1E" }}>{CHAIN_NAMES[chainId] || "Ethereum"}</span>
                </div>
              </div>
            )}
            {!selectedCoin && (
              <button disabled={registryLoading || supportedCoins.length === 0} onClick={() => setShowCoinSheet(true)} style={{ width: "100%", display: "flex", alignItems: "center", gap: 12, background: "#F9F9FB", border: "1px solid rgba(0,0,0,0.06)", borderRadius: 14, padding: "14px 16px", cursor: registryLoading || supportedCoins.length === 0 ? "not-allowed" : "pointer", marginBottom: 16 }}>
                <span style={{ fontSize: 14, color: "rgba(60,60,67,0.4)", flex: 1, textAlign: "left" }}>{registryLoading ? "Loading currencies from Sera…" : "Choose a supported payment coin"}</span>
                <svg width="16" height="16" fill="none" viewBox="0 0 24 24" stroke="rgba(60,60,67,0.3)" strokeWidth={2.5}><path strokeLinecap="round" strokeLinejoin="round" d="M19 9l-7 7-7-7" /></svg>
              </button>
            )}
            {/* Memo / reference field */}
            <div style={{ marginBottom: 12 }}>
              <input
                type="text"
                placeholder="Add a note or reference (optional)"
                value={memo}
                onChange={e => setMemo(e.target.value.slice(0, 100))}
                maxLength={100}
                aria-label="Payment memo or reference"
                style={{ width: "100%", height: 44, padding: "0 14px", fontSize: 13, color: "#1C1C1E", background: "#F9F9FB", border: "1px solid rgba(0,0,0,0.06)", borderRadius: 12, outline: "none", fontFamily: font, boxSizing: "border-box" }}
              />
            </div>
            {/* Warn if selected coin has no contract on this chain */}
            {selectedCoin && !selectedCoinSupported && (
              <p style={{ fontSize: 12, color: "#FF3B30", textAlign: "center", margin: "0 0 8px", fontWeight: 500 }}>
                {selectedCoin.symbol} is not supported on {CHAIN_NAMES[chainId] || "this network"}. Please choose a different coin.
              </p>
            )}
            {registryError && (
              <p style={{ fontSize: 12, color: "#FF3B30", textAlign: "center", margin: "0 0 8px", fontWeight: 500 }}>
                {registryError}. This checkout will not substitute another currency.
              </p>
            )}
            {txError && (
              <div style={{ borderRadius: 12, background: "#FFF8E6", border: "1px solid rgba(245,158,11,0.26)", color: "#9A5B00", fontSize: 12, lineHeight: 1.45, fontWeight: 600, padding: "10px 12px", marginBottom: 12, textAlign: "left" }}>
                {txError}
              </div>
            )}
            {walletsReady && !paymentWallet && <p role="status" className="mb-3 text-sm text-gray-600">
              {fundingPayer ? "Reconnect the wallet that received your funding." : "Connect a wallet linked to your signed-in account."}
            </p>}
            <CheckoutFunding
              encoded={encoded || ""} chainId={chainId} payer={activeWalletAddress || ""}
              coins={supportedCoins}
              onSelect={coin => { setSelectedCoin(coin); setTxError(""); }}
              receiveAmount={req.amount || receiveAmount || undefined}
              refreshQuote={unsignedQuoteFor(seraAttemptRef.current, encoded, activeWalletAddress, req.receiveCoin)}
              verifyAccess={req.orderItems?.length && !req.amount ? async () => {
                if (!req.orderItems || !selectedCoin || !payAmount) throw new Error("Sera could not verify this order.");
                const [payment, receipt] = await Promise.all([
                  totalOrderItemsInCoin(req.orderItems, req.receiveCoin, selectedCoin.symbol, chainId),
                  totalOrderItemsInCoin(req.orderItems, req.receiveCoin, req.receiveCoin, chainId),
                ]);
                return { maximumPayAmount: payAmount, receiveAmount: orderReceiveTarget(payAmount,
                  payment.amount, receipt.amount, selectedCoin.symbol === req.receiveCoin) };
              } : undefined}
              coin={selectedCoin} amount={payAmount} balance={walletBalance} conversion={requiresSeraSwap}
              disabled={registryLoading || !!registryError || rateLoading || unifiedLoading || !!amountError || !selectedCoinSupported ||
                showRateChanged || !!seraAttemptRef.current?.submitPayload || !!(req.expiresAt && Date.now() >= req.expiresAt)}
              retainPayer={setFundingPayer} onOpenChange={setFundingOpen}
              onRefresh={() => {
                setBalanceRefresh(value => value + 1);
                if (hasOrderItems && !req.amount) setRateRefreshKey(value => value + 1);
                else if (req.amount && selectedCoin) void fetchRate(req.receiveCoin, selectedCoin.symbol, req.amount, chainId);
              }}
            />
            <button
              onClick={handlePay}
              className="serapay-action-primary serapay-shine-button"
              disabled={fundingOpen || !paymentWallet || !walletsReady || !selectedCoin || registryLoading || !!registryError || rateLoading || !paymentAmountReady || !!amountError || !selectedCoinSupported}
              style={{
                width: "100%", height: 54, borderRadius: 14, border: "none",
                background: (!fundingOpen && paymentWallet && walletsReady && selectedCoin && !rateLoading && paymentAmountReady && !amountError && selectedCoinSupported) ? "linear-gradient(135deg, #4ECE9A, #3AB882)" : "rgba(0,0,0,0.08)",
                color: (!fundingOpen && paymentWallet && walletsReady && selectedCoin && !rateLoading && paymentAmountReady && !amountError && selectedCoinSupported) ? "#fff" : "rgba(60,60,67,0.3)",
                fontSize: 15, fontWeight: 700,
                cursor: (!fundingOpen && paymentWallet && walletsReady && selectedCoin && !rateLoading && paymentAmountReady && !amountError && selectedCoinSupported) ? "pointer" : "not-allowed",
              }}
            >
              {rateLoading ? t.calculating : t.confirmAndPay}
            </button>
            {hasOrderItems ? (
              <button type="button" onClick={() => setShowLeaveCheckout(true)} className="serapay-back-link" style={{ display: "block", width: "100%", marginTop: 12, textAlign: "center", color: "rgba(60,60,67,0.46)", fontSize: 13, fontWeight: 700, textDecoration: "none", background: "none", border: "none", cursor: "pointer" }}>
                Back to order
              </button>
            ) : null}
          </div>
        )}

        {/* Paying */}
        {phase === "paying" && (
          <div style={{ background: "#fff", borderRadius: 20, padding: "40px 24px", boxShadow: "0 1px 8px rgba(0,0,0,0.07)", textAlign: "center" }}>
            <div style={{ display: "flex", justifyContent: "center", marginBottom: 20 }}><Spinner size={48} /></div>
            <h3 style={{ fontSize: 17, fontWeight: 700, color: "#1C1C1E", margin: "0 0 8px" }}>
              {paymentReceived ? "Payment Received" : "Processing Payment…"}
            </h3>
            <p style={{ fontSize: 13, color: "rgba(60,60,67,0.5)", margin: 0 }}>
              {paymentReceived
                ? "The swap is on-chain. Final network verification is continuing automatically."
                : "Please confirm in your wallet and wait for on-chain confirmation."}
            </p>
          </div>
        )}
      </div>

      {showCoinSheet && (
        <CoinSheet
          onClose={() => setShowCoinSheet(false)}
          onSelect={(coin) => {
            setSelectedCoin(coin);
            setRegistryError("");
            setTxError("");
          }}
          selectedSymbol={selectedCoin?.symbol}
          receiveCoin={req?.receiveCoin}
          supportedCoins={supportedCoins}
          searchPlaceholder={t.searchCoins}
          settlesViaSwap={requiresSeraSwap}
        />
      )}

      {showRateChanged && selectedCoin && payAmount && pendingNewAmount && (
        <RateChangedModal
          oldAmount={payAmount}
          newAmount={pendingNewAmount}
          coin={selectedCoin.symbol}
          onAccept={async () => {
            setShowRateChanged(false);
            await executePay(pendingNewAmount);
          }}
          onCancel={() => {
            setShowRateChanged(false);
            setPhase("select-coin");
          }}
        />
      )}

      {showLeaveCheckout && hasOrderItems && (
        <LeaveCheckoutModal
          onCancel={() => setShowLeaveCheckout(false)}
          onConfirm={returnToOrder}
        />
      )}

      <style>{`@keyframes spin { to { transform: rotate(360deg); } }`}</style>
    </div>
  );
}
