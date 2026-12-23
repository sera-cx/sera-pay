import { CheckoutFunding } from "@/components/CheckoutFunding";
import { assertSeraSigner, selectSeraChain } from "@/lib/sera-signer";
import React, { useState, useEffect, useLayoutEffect, useRef, useCallback } from "react";
import { useParams } from "wouter";
import { useQueryClient } from "@tanstack/react-query";
import { directCheckoutLimitMessage, exceedsDirectCheckoutLimit } from "@shared/demo/gateway";
import type { CheckoutLinkStatus } from "@shared/demo/gateway";
import { publicMerchantName } from "@shared/merchant-name";
import { useWidgetSession } from "../WidgetSession";
import { formatUnits, getTypesForEIP712Domain, serializeTypedData, type TypedDataDefinition } from "viem";
import { prepareSeraAllowanceChange, prepareSeraApproval, signAndSubmitSeraTransaction } from "@/lib/sera-transaction";
import { BalanceAmount } from "../TokenBalance";
import { prepareTransfer } from "../widget-api";
import { WalletBalanceNotice } from "@/components/WalletBalanceNotice";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { useSeraBalances } from "@/lib/sera-balances";
import { ChevronDown, Clock3, Wallet } from "lucide-react";
import { type Stablecoin } from "./stablecoins";
import { verifyCheckoutLink, decodeCheckoutPayload, swapWalletDeposit, getCrossCurrencyReceiveLabel, isQuoteStaleError, LIVE_PAYMENT_CHAIN_ID, parseAmountToRaw, PaymentApiError, paymentFailureMessage, readPaymentApiJson, seraRateErrorMessage, TEST_PAYMENT_CHAIN_ID, type PaymentRequest } from "./payment";
import { buildClientAppUrl } from "@/lib/app-url";
import { getCurrencyRate, getPaymentEstimate, loadSeraCurrencies, type SeraCurrency } from "./currencyCalculator";
import { verifyDemoFunding } from "./funding";
import { formatDecimalAmount, limitDecimalPlaces, normalizeDecimalAmountText } from "@/lib/decimalInput";
import { SeraPayHeader } from "@/components/SeraPayHeader";
import { StablecoinLogo } from "../StablecoinLogo";
import { detectLocale, getTranslations, RTL_LOCALES } from "@/lib/i18n";
import { hasReceiptDetails, PaymentReceipt, type ReceiptTransaction } from "./PaymentReceipt";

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

function parseDisplayAmount(value?: string | null) {
  const parsed = Number(String(value ?? "").replace(/[~,]/g, ""));
  return Number.isFinite(parsed) ? parsed : NaN;
}

function serializeCheckoutTypedData(typed: TypedDataDefinition) {
  // V4 wallets use the wire schema to hash the domain, including chain and contract.
  return serializeTypedData({
    ...typed, types: { ...typed.types, EIP712Domain: getTypesForEIP712Domain({ domain: typed.domain }) },
  });
}

async function switchPaymentChain(provider: any, chainId: number) {
  try {
    await selectSeraChain(provider, chainId);
  } catch (switchErr: any) {
    if (switchErr?.code === 4902) {
      throw new Error(`Enable ${CHAIN_NAMES[chainId] || "the payment network"} in your wallet, then try again.`);
    }
    throw switchErr;
  }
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

async function getActiveWalletAddress(provider: any) {
  const accounts = await provider.request({ method: "eth_requestAccounts" }).catch(async () => {
    return provider.request({ method: "eth_accounts" }).catch(() => []);
  });
  const address = Array.isArray(accounts) && accounts[0] ? String(accounts[0]) : "";
  if (!/^0x[0-9a-fA-F]{40}$/.test(address)) throw new Error("No wallet account selected");
  return address.toLowerCase();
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
  target: Stablecoin,
  chainId: number,
  signal?: AbortSignal,
) {
  let total = 0;
  const convertedCoins = new Set<string>();
  const rateCache = new Map<string, number>();
  for (const item of items) {
    const sourceCoin = (item.c || fallbackCoin).toUpperCase();
    const lineTotal = Number(item.p) * item.q;
    if (!Number.isFinite(lineTotal)) throw new Error("Invalid order total");
    if (sourceCoin === target.symbol) {
      total += lineTotal;
      continue;
    }
    const pair = `${sourceCoin}:${target.symbol}`;
    let rate = rateCache.get(pair);
    if (!rate) {
      rate = (await getCurrencyRate(sourceCoin, target.symbol, chainId, signal)).rate;
      rateCache.set(pair, rate);
    }
    total += lineTotal * rate;
    convertedCoins.add(sourceCoin);
  }
  const amount = formatDecimalAmount(total, Math.min(6, target.decimals));
  if (!amount || Number(amount) <= 0) throw new PaymentApiError(422, "amount_below_min");
  return { amount, convertedCoins: Array.from(convertedCoins) };
}

async function estimateOrderPayment(
  items: Array<{ p: string; q: number; c?: string }>, receive: Stablecoin, pay: Stablecoin, chainId: number,
) {
  // First value the items in the invoice denomination, then quote the actual payer's whole basket.
  const receiveTotal = await totalOrderItemsInCoin(items, receive.symbol, receive, chainId);
  if (pay.symbol === receive.symbol) return { receiveTotal, payTotal: receiveTotal, quotedInput: receiveTotal.amount };
  const estimate = await getPaymentEstimate(pay.symbol, receive.symbol, "receive", receiveTotal.amount, chainId);
  const convertedCoins = Array.from(new Set([...receiveTotal.convertedCoins, receive.symbol]));
  return { receiveTotal, payTotal: { amount: estimate.maximumPayAmount, convertedCoins }, quotedInput: estimate.payAmount };
}

function TokenIcon({ symbol, size = 36 }: { symbol: string; size?: number }) {
  return (
    <StablecoinLogo
      symbol={symbol}
      style={{ width: size, height: size, borderRadius: "50%", objectFit: "contain", background: "rgba(0,0,0,0.05)", flexShrink: 0 }}
      fallbackClassName="inline-flex items-center justify-center bg-gray-100 text-[10px] font-bold text-gray-600"
    />
  );
}

function Spinner({ size = 32, color = "#00D1A0" }: { size?: number; color?: string }) {
  return <div style={{ width: size, height: size, border: `3px solid ${color}22`, borderTop: `3px solid ${color}`, borderRadius: "50%", animation: "spin 0.8s linear infinite" }} />;
}

function CoinSheet({ onClose, onSelect, selectedSymbol, receiveCoin, supportedCoins, searchPlaceholder, settlesViaSwap, holdings }: {
  onClose: () => void; onSelect: (c: Stablecoin) => void; selectedSymbol?: string; receiveCoin?: string; supportedCoins: Stablecoin[]; searchPlaceholder?: string; settlesViaSwap?: boolean; holdings: ReturnType<typeof useSeraBalances>;
}) {
  const [query, setQuery] = useState("");
  const [focusIdx, setFocusIdx] = useState(-1);
  const listRef = React.useRef<HTMLDivElement>(null);
  const dialogRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const openerRef = useRef<HTMLElement | null>(null);
  const filtered = query
    ? supportedCoins.filter(c => c.symbol.toLowerCase().includes(query.toLowerCase()) || c.name.toLowerCase().includes(query.toLowerCase()))
    : supportedCoins;

  // Keyboard navigation
  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.target !== searchRef.current || e.nativeEvent.isComposing) return;
    if (e.key === "ArrowDown") {
      e.preventDefault();
      setFocusIdx(prev => Math.min(prev + 1, filtered.length - 1));
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setFocusIdx(prev => Math.max(prev - 1, 0));
    } else if (e.key === "Enter" && focusIdx >= 0 && filtered[focusIdx]) {
      e.preventDefault();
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
    <Dialog open onOpenChange={open => { if (!open) onClose(); }}>
      <DialogContent
        ref={dialogRef}
        className="flex max-h-[min(80dvh,40rem)] w-[calc(100%-2rem)] max-w-[480px] flex-col gap-0 overflow-hidden rounded-[20px] border-0 bg-white p-0 sm:max-w-[480px] motion-reduce:animate-none"
        overlayClassName="bg-black/40 backdrop-blur-sm"
        showCloseButton={false}
        aria-describedby={undefined}
        onOpenAutoFocus={event => {
          event.preventDefault();
          openerRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
          // Touch users can browse the list before opening the on-screen keyboard.
          const initialFocus = window.matchMedia("(pointer: coarse)").matches ? dialogRef.current : searchRef.current;
          initialFocus?.focus({ preventScroll: true });
        }}
        onCloseAutoFocus={event => {
          event.preventDefault();
          openerRef.current?.focus({ preventScroll: true });
        }}
        onKeyDown={handleKeyDown}
      >
        <div style={{ padding: "16px 20px 12px", display: "flex", alignItems: "center", justifyContent: "space-between" }}>
          <DialogTitle style={{ fontSize: 17, fontWeight: 700, color: "#1C1C1E", margin: 0 }}>Pay With</DialogTitle>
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
            ref={searchRef}
            className="text-base pointer-fine:text-sm"
            style={{ width: "100%", height: 38, padding: "0 14px", background: "#F2F2F7", border: "none", borderRadius: 12, outline: "none", boxSizing: "border-box", color: "#1C1C1E", fontFamily: font }}
          />
        </div>
        <div ref={listRef} role="listbox" aria-label="Payment coins" className="min-h-0 overflow-y-auto overscroll-contain pb-3">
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
              <TokenIcon symbol={c.symbol} size={36} />
              <div style={{ flex: 1, textAlign: "left" }}>
                <div style={{ fontSize: 14, fontWeight: 600, color: "#1C1C1E" }}>{c.symbol}</div>
                <div style={{ fontSize: 12, color: "rgba(60,60,67,0.5)" }}>{c.name}</div>
              </div>
              {holdings.status !== "guest" && (
                <span style={{ fontSize: 12, color: "#52615C", fontVariantNumeric: "tabular-nums" }}>
                  <BalanceAmount token={c} raw={holdings.balances.get(c.contractAddress.toLowerCase())} status={holdings.status} label="Your wallet balance" />
                </span>
              )}
              {selectedSymbol === c.symbol && <svg width="16" height="16" fill="none" viewBox="0 0 24 24" stroke="#00D1A0" strokeWidth={2.5}><path strokeLinecap="round" strokeLinejoin="round" d="M5 13l4 4L19 7" /></svg>}
            </button>
          ))}
        </div>
      </DialogContent>
    </Dialog>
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
            The estimated cost changed. Review the current conversion quote to see the maximum you can spend.
          </p>
          <div style={{ background: "#F9F9FB", borderRadius: 12, padding: "12px 16px", marginBottom: 20 }}>
            <div style={{ display: "flex", justifyContent: "space-between", marginBottom: 6 }}>
              <span style={{ fontSize: 12, color: "rgba(60,60,67,0.5)" }}>Previous estimate</span>
              <span style={{ fontSize: 12, fontWeight: 600, color: "rgba(60,60,67,0.5)", textDecoration: "line-through" }}>{oldAmount} {coin}</span>
            </div>
            <div style={{ display: "flex", justifyContent: "space-between" }}>
              <span style={{ fontSize: 12, color: "rgba(60,60,67,0.5)" }}>Updated estimate</span>
              <span style={{ fontSize: 13, fontWeight: 700, color: "#1C1C1E" }}>{newAmount} {coin}</span>
            </div>
          </div>
          <button onClick={onAccept} className="serapay-action-primary serapay-shine-button" style={{ width: "100%", height: 50, borderRadius: 14, background: "linear-gradient(135deg, #4ECE9A, #3AB882)", border: "none", color: "#fff", fontSize: 15, fontWeight: 700, cursor: "pointer", marginBottom: 10 }}>
            Review conversion quote
          </button>
          <button onClick={onCancel} style={{ width: "100%", height: 44, borderRadius: 14, background: "none", border: "none", color: "rgba(60,60,67,0.5)", fontSize: 14, cursor: "pointer" }}>
            Cancel
          </button>
        </div>
      </div>
    </>
  );
}

type ConversionReview = {
  estimate: string;
  maximum: string;
  minimum: string;
  expiresAt: number;
  decide: (accepted: boolean) => void;
};

function ConversionReviewCard({ review }: { review: ConversionReview }) {
  const [expired, setExpired] = useState(() => Date.now() >= review.expiresAt);
  useEffect(() => {
    const timer = setTimeout(() => setExpired(true), Math.max(0, review.expiresAt - Date.now()));
    return () => clearTimeout(timer);
  }, [review.expiresAt]);
  return (
    <section role="group" aria-label="Review conversion quote" className="rounded-2xl bg-white p-5 shadow-sm">
      <h2 className="mb-4 text-lg font-bold">Review conversion quote</h2>
      <dl className="grid gap-3 text-sm">
        {[
          ["Earlier estimate", review.estimate],
          ["Maximum you pay", review.maximum],
          ["Merchant receives at least", review.minimum],
        ].map(([label, amount]) => <div key={label} className="flex flex-wrap justify-between gap-x-2">
          <dt>{label}</dt><dd className="break-all font-bold">{amount}</dd>
        </div>)}
      </dl>
      <p role="status" className="my-4 text-sm text-gray-600">
        {expired ? "This quote expired. Review a fresh quote before signing." : "Your wallet will ask you to sign after you confirm this maximum."}
      </p>
      <button type="button" className="serapay-action-primary w-full rounded-xl bg-emerald-700 p-3 font-bold text-white" onClick={() => review.decide(true)}>
        {expired ? "Refresh quote" : "Confirm maximum and continue"}
      </button>
      <button type="button" className="mt-2 w-full rounded-xl border p-3 font-semibold" onClick={() => review.decide(false)}>Cancel</button>
    </section>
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

type Phase = "loading" | "connect" | "select-coin" | "paying" | "submitted" | "success" | "failed" | "canceled" | "link-closed" | "invalid";

type PersistedSeraSwapAttempt = {
  version: 1;
  key: string;
  transactionId: string;
  quoteUuid: string;
  checkStatusFirst?: true;
  submitPayload?: {
    txId: string;
    quoteUuid: string;
    signature: string;
    permitSignature?: string;
    permitDeadline?: unknown;
  };
};

function directSubmissionKey(link: string, payer: string) {
  return "serapay:direct-submission:" + payer.toLowerCase() + ":" + link;
}

function readDirectSubmission(link: string, payer?: string | null) {
  if (!payer) return null;
  try {
    const value = sessionStorage.getItem(directSubmissionKey(link, payer));
    if (!value) return null;
    const record = JSON.parse(value);
    return typeof record?.hash === "string" && /^0x[0-9a-f]{64}$/i.test(record.hash)
      && typeof record.acknowledged === "boolean" ? { hash: String(record.hash), acknowledged: Boolean(record.acknowledged), txId: String(record.txId || "") } : null;
  } catch { return null; }
}

const SERA_SWAP_ATTEMPT_STORAGE_KEY = "serapay:demo:active-sera-swap-attempt:v1";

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

function trackedSwapForCheckout(attempt: PersistedSeraSwapAttempt | null, encoded: string, request: PaymentRequest) {
  if (!attempt || (!attempt.submitPayload && attempt.checkStatusFirst !== true)) return null;
  const [link, payer, chain, payCoin, receiveCoin, amount] = attempt.key.split(":");
  if (link !== encoded || chain !== String(request.chainId ?? LIVE_PAYMENT_CHAIN_ID) ||
      !/^0x[0-9a-f]{40}$/i.test(payer) || receiveCoin !== request.receiveCoin ||
      !payCoin || payCoin === receiveCoin || !normalizeDecimalAmountText(amount || "")) return null;
  return { id: attempt.transactionId, payer: payer.toLowerCase(), payCoin, amount, request, checkStatusFirst: attempt.checkStatusFirst === true };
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

function estimateRateLabel(receiveCoin: string, payCoin: string, received: string, maximumPaid: string) {
  const rate = Number(maximumPaid) / Number(received);
  return `1 ${receiveCoin} ≈ ${rate.toLocaleString(undefined, { maximumSignificantDigits: 6 })} ${payCoin}`;
}

function matchesCheckoutToken(coin: Stablecoin, pin?: PaymentRequest["receiveToken"]) {
  return !pin || (coin.contractAddress.toLowerCase() === pin.address.toLowerCase() && coin.decimals === pin.decimals);
}

const closedLinkTitles: Record<Exclude<CheckoutLinkStatus, "open">, string> = {
  canceled: "Payment link canceled",
  expired: "Payment link expired",
  paid: "Payment link already paid",
  "replace-legacy": "A new payment link is needed",
  processing: "Payment in progress",
};

export default function PayPage({ linkStatus: verifiedLinkStatus = "open", checkingLink = false, onCheckLink }: {
  linkStatus?: CheckoutLinkStatus;
  checkingLink?: boolean;
  onCheckLink?: () => void;
} = {}) {
  const { encoded } = useParams<{ encoded: string }>();
  const queryClient = useQueryClient();
  const session = useWidgetSession();
  const { ready, authenticated, login, walletAddress: activeWalletAddress, getWalletProvider, getAccessToken } = session;
  const isConnected = authenticated;
  const [expiredOnSubmission, setExpiredOnSubmission] = useState(false);
  const linkStatus = expiredOnSubmission ? "expired" : verifiedLinkStatus;
  const linkEnd = useCallback((request: PaymentRequest | null) => {
    if (linkStatus !== "open" || (request?.expiresAt && Date.now() >= request.expiresAt)) return "link-closed";
    return null;
  }, [linkStatus]);

  // Creating a Privy wallet briefly clears walletsReady. Keep the same SDK
  // form mounted during that transition, but never authorize another payer.
  const [fundingPayer, setFundingPayer] = useState<string | null>(null);
  const fundingOpen = !!fundingPayer;
  const livePayer = useRef<string | null>(null);
  useLayoutEffect(() => {
    livePayer.current = ready && authenticated && getWalletProvider ? activeWalletAddress : null;
    return () => { livePayer.current = null; };
  }, [ready, authenticated, activeWalletAddress, getWalletProvider]);
  const onFundingChange = useCallback((open: boolean) => {
    setFundingPayer(open ? livePayer.current : null);
  }, []);
  const [phase, setPhase] = useState<Phase>("loading");
  const [req, setReq] = useState<PaymentRequest | null>(null);
  const [selectedCoin, setSelectedCoin] = useState<Stablecoin | null>(null);
  const [supportedCoins, setSupportedCoins] = useState<SeraCurrency[]>([]);
  const [registryLoading, setRegistryLoading] = useState(true);
  const [registryError, setRegistryError] = useState("");
  const [registryReload, setRegistryReload] = useState(0);
  const [showCoinSheet, setShowCoinSheet] = useState(false);
  const [showLeaveCheckout, setShowLeaveCheckout] = useState(false);
  const [txHash, setTxHash] = useState("");
  const [directAcknowledged, setDirectAcknowledged] = useState(false);
  const [txId, setTxId] = useState("");
  const [restoredSwap, setRestoredSwap] = useState<ReturnType<typeof trackedSwapForCheckout>>(null);
  const [txError, setTxError] = useState("");
  const [conversionReview, setConversionReview] = useState<ConversionReview | null>(null);
  const reviewSession = useRef<AbortController | null>(null);
  useEffect(() => () => reviewSession.current?.abort(), [encoded, activeWalletAddress]);
  const [statusIssue, setStatusIssue] = useState("");
  const [merchantName, setMerchantName] = useState("");
  const [merchantLogo, setMerchantLogo] = useState("");
  const [copied, setCopied] = useState(false);
  const [addrCopied, setAddrCopied] = useState(false);

  // Live FX state
  const [payAmount, setPayAmount] = useState<string | null>(null);
  const [receiveAmount, setReceiveAmount] = useState<string | null>(null);
  const [displayRate, setDisplayRate] = useState<string | null>(null); // e.g. "1 XSGD ≈ 3.52 MYRT"
  const [rateLoading, setRateLoading] = useState(false);
  const [rateError, setRateError] = useState("");
  const [rateExpiry, setRateExpiry] = useState<number | null>(null); // timestamp ms when rate expires
  const [countdown, setCountdown] = useState(RATE_TTL_SECONDS);
  const payRateRequestRef = useRef(0);
  const registryRequestKeyRef = useRef("");
  const orderPaymentCoinRef = useRef<string | null>(null);
  const [receipt, setReceipt] = useState<ReceiptTransaction | null>(null);
  const submittingRef = useRef(false);
  const directAttemptRef = useRef<{ key: string; id: string } | null>(null);
  const seraAttemptRef = useRef<PersistedSeraSwapAttempt | null>(null);
  const seraAttemptHydratedRef = useRef(false);
  if (!seraAttemptHydratedRef.current) {
    seraAttemptRef.current = readPersistedSeraSwapAttempt();
    seraAttemptHydratedRef.current = true;
  }

  // Rate-changed confirmation
  const [changedRate, setChangedRate] = useState<{ previous: string; current: string; quotedInput: string; coin: string } | null>(null);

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
  const isMenuOrder = Boolean(req?.orderId || req?.menuSlug || req?.menuName);
  const receiveToken = supportedCoins.find(coin => coin.symbol === req?.receiveCoin);

  // Compute itemised order total in the currently selected payment coin.
  useEffect(() => {
    if (!req?.orderItems || req.orderItems.length === 0 || !selectedCoin || !receiveToken) {
      setUnifiedLoading(false);
      setUnifiedAmount(null); setUnifiedCoin(null); setUnifiedNote(null); setReceiveAmount(null);
      setOrderMinimumPayAmount(null);
      orderPaymentCoinRef.current = null;
      return;
    }
    const orderItems = req.orderItems;
    setUnifiedLoading(true);
    setRateError("");
    let cancelled = false;
    (async () => {
      try {
        const targetCoin = selectedCoin.symbol;
        const { payTotal, receiveTotal } = await estimateOrderPayment(orderItems, receiveToken, selectedCoin, chainId);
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
        if (cancelled) return;
        setPayAmount(null);
        setUnifiedAmount(null); setUnifiedCoin(null); setUnifiedNote(null); setReceiveAmount(req.amount || null);
        setOrderMinimumPayAmount(null);
        setRateExpiry(null);
        setCountdown(0);
        setRateError(seraRateErrorMessage(error));
      } finally {
        if (!cancelled) setUnifiedLoading(false);
      }
    })();
    return () => { cancelled = true; };
  }, [req, selectedCoin, receiveToken, rateRefreshKey, chainId]);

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
  const fixedAboveDirectLimit = exceedsDirectCheckoutLimit(req?.amount);
  const directLimit = Boolean(req && selectedCoin?.symbol === req.receiveCoin &&
    (fixedAboveDirectLimit || exceedsDirectCheckoutLimit(payAmount)));
  const selectedCoinSupported = Boolean(selectedCoin && supportedCoins.some((coin) => coin.symbol === selectedCoin.symbol));
  // True when the payment request has no fixed amount — customer types their own amount
  const isOpenAmount = !!req && !hasOrderItems && !req.orderId && req.amount === undefined;
  const showEditableAmount = isOpenAmount || hasOrderItems;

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
    } else if (isOpenAmount) {
      if (amountNum < 0.01) {
        setAmountError("Minimum amount is 0.01");
        return;
      }
      if (payAmount.split(".")[0].length > 18) {
        setAmountError("Enter at most 18 digits before the decimal point.");
        return;
      }
    }
    setAmountError("");
  }, [hasOrderItems, isOpenAmount, orderMinimumPayAmount, payAmount, selectedCoin?.symbol, unifiedCoin]);

  const linkClosed = phase === "invalid" || phase === "link-closed";
  const balanceNetwork = !linkClosed && req && (selectedCoin || restoredSwap)
    ? (chainId === LIVE_PAYMENT_CHAIN_ID ? "live" : chainId === TEST_PAYMENT_CHAIN_ID ? "sepolia" : null)
    : null;
  const holdings = useSeraBalances(balanceNetwork, session);
  const selectedUnits = selectedCoin && holdings.balances.get(selectedCoin.contractAddress.toLowerCase());
  const walletBalance = selectedUnits != null && selectedCoin
    ? formatUnits(selectedUnits, selectedCoin.decimals)
    : null;
  let insufficientDirectBalance = false;
  let directAmountError = "";
  if (!requiresSeraSwap && selectedCoin && payAmount) {
    try {
      const units = parseAmountToRaw(payAmount.replace(/,/g, "").replace(/\.$/, ""), selectedCoin.decimals);
      insufficientDirectBalance = selectedUnits != null && selectedUnits < units;
    } catch (error) {
      directAmountError = error instanceof Error ? error.message : "Enter an amount this token supports.";
    }
  }

  useEffect(() => {
    if (fundingOpen) return;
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
      const profileWallet = decoded.merchantWallet || decoded.receiverAddress;
      setMerchantName(publicMerchantName(decoded.merchantName, profileWallet, decoded.merchantNameIsCustom === true));
      setMerchantLogo("");
      setReceipt(null);
      setReq(decoded);
      setTxId("");
      setRestoredSwap(null);
      const saved = trackedSwapForCheckout(seraAttemptRef.current, encoded, decoded);
      if (saved && (!ready || !isConnected || saved.payer === activeWalletAddress?.toLowerCase())) {
        // A link may expire after the payer signs. Its existing payment can still settle.
        if (!ready || !isConnected) { setPhase(ready ? "connect" : "loading"); return; }
        setRestoredSwap(saved);
        setTxId(saved.id);
        setPhase("paying");
        return;
      }
      const submittedHash = ready && isConnected && readDirectSubmission(encoded, activeWalletAddress);
      if (submittedHash) {
        setTxHash(submittedHash.hash);
        setDirectAcknowledged(submittedHash.acknowledged);
        setPhase("submitted");
        return;
      }
      const closed = linkEnd(decoded);
      if (closed) { setPhase(closed); return; }
      const profile = new AbortController();
      fetch(`/api/integration-demo/merchant/public/${encodeURIComponent(profileWallet)}`, { signal: profile.signal })
        .then(r => r.ok ? r.json() : null)
        .then(d => {
          if (!d || profile.signal.aborted) return;
          if (typeof d.name === "string" || d.name === null) {
            setMerchantName(publicMerchantName(d.name, profileWallet, d.nameIsCustom === true));
          }
          if (d.logoData) setMerchantLogo(d.logoData);
        })
        .catch(() => {});
      setPhase((ready && isConnected) ? "select-coin" : "connect");
      return () => profile.abort();
    } catch { setPhase("invalid"); }
  }, [encoded, ready, isConnected, activeWalletAddress, linkEnd, fundingOpen]);

  useEffect(() => {
    if (!req?.expiresAt || (phase !== "connect" && phase !== "select-coin" && !conversionReview) ||
        trackedSwapForCheckout(seraAttemptRef.current, encoded, req)) return;
    const expiresAt = req.expiresAt;
    let timer: ReturnType<typeof setTimeout>;
    const check = () => {
      const remaining = expiresAt - Date.now();
      if (remaining <= 0) {
        if (fundingOpen) { setExpiredOnSubmission(true); return; }
        if (conversionReview) reviewSession.current?.abort();
        setPhase("link-closed");
      } else timer = setTimeout(check, Math.min(remaining, 2_147_483_647));
    };
    check();
    return () => clearTimeout(timer);
  }, [req, phase, encoded, conversionReview, fundingOpen]);

  useEffect(() => {
    if (!req || linkClosed) return;
    let active = true;
    setRegistryLoading(true);
    setRegistryError("");
    loadSeraCurrencies(chainId)
      .then((registry) => {
        if (!active) return;
        const networkName = CHAIN_NAMES[chainId] || "this network";
        const coins = registry.filter(coin =>
          (coin.symbol !== req.receiveCoin.toUpperCase() || matchesCheckoutToken(coin, req.receiveToken)) &&
          (coin.symbol !== req.payCoin?.toUpperCase() || matchesCheckoutToken(coin, req.payToken)));
        if (!coins.some(coin => coin.symbol === req.receiveCoin.toUpperCase())) {
          setSupportedCoins([]);
          setSelectedCoin(null);
          setRegistryError(`The receiving token ${req.receiveCoin} is unavailable on ${networkName}. Ask the merchant to review this link.`);
          return;
        }
        setSupportedCoins(coins);
        const preferredSymbol = String(restoredSwap?.payCoin || req.payCoin || req.receiveCoin).toUpperCase();
        const skipDirect = fixedAboveDirectLimit && preferredSymbol === req.receiveCoin.toUpperCase();
        const preferred = skipDirect ? null : coins.find((coin) => coin.symbol === preferredSymbol) ?? null;
        const requestKey = `${encoded || ""}:${chainId}`;
        const sameRequest = registryRequestKeyRef.current === requestKey;
        registryRequestKeyRef.current = requestKey;
        setSelectedCoin((current) => {
          const retained = sameRequest && current && !(fixedAboveDirectLimit && current.symbol === req.receiveCoin)
            ? coins.find((coin) => coin.symbol === current.symbol) ?? null : null;
          return retained ?? preferred;
        });
        if (!skipDirect && !preferred && (!sameRequest || !selectedCoin || !coins.some(coin => coin.symbol === selectedCoin.symbol))) {
          setRegistryError(`${preferredSymbol} is unavailable for this checkout on ${networkName}. Choose another payment token.`);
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
  }, [chainId, req, restoredSwap?.payCoin, registryReload, linkClosed, fixedAboveDirectLimit]);

  // Fetch FX rate
  const fetchRate = useCallback(async (receiveCoin: string, payCoin: string, amount: string, rateChainId: number) => {
    const requestId = ++payRateRequestRef.current;
    setRateError("");
    if (payCoin === receiveCoin) {
      setRateLoading(false);
      setPayAmount(amount);
      setDisplayRate(null);
      setRateExpiry(null);
      return;
    }
    setRateLoading(true);
    try {
      const estimate = await getPaymentEstimate(payCoin, receiveCoin, "receive", amount, rateChainId);
      if (requestId !== payRateRequestRef.current) return;
      setPayAmount(estimate.maximumPayAmount);
      setDisplayRate(estimateRateLabel(receiveCoin, payCoin, amount, estimate.maximumPayAmount));
      setRateExpiry(Date.now() + RATE_TTL_SECONDS * 1000);
      setCountdown(RATE_TTL_SECONDS);
    } catch (error) {
      if (requestId !== payRateRequestRef.current) return;
      setPayAmount(null);
      setDisplayRate(null);
      setRateExpiry(null);
      setCountdown(0);
      setRateError(seraRateErrorMessage(error));
    } finally {
      if (requestId === payRateRequestRef.current) setRateLoading(false);
    }
  }, []);

  const paySymbol = selectedCoin?.symbol;
  const payDecimals = selectedCoin?.decimals;
  const payContract = selectedCoin?.contractAddress;
  const merchantCoin = req?.receiveCoin;
  const merchantAmount = req?.amount;
  useEffect(() => {
    setChangedRate(null);
    setDisplayRate(null);
    setRateError("");
    setRateLoading(false);
    setRateExpiry(null);
    if (!hasOrderItems) {
      setPayAmount(null);
      if (merchantAmount && merchantCoin && paySymbol && payDecimals !== undefined) {
        void fetchRate(merchantCoin, paySymbol, merchantAmount, chainId);
      }
    }
    return () => { payRateRequestRef.current++; };
  }, [encoded, hasOrderItems, merchantAmount, merchantCoin, paySymbol, payDecimals, payContract, fetchRate, chainId]);

  useEffect(() => {
    if (!rateExpiry || changedRate || rateLoading || (phase !== "connect" && phase !== "select-coin")) return;
    const interval = setInterval(() => {
      const remaining = Math.max(0, Math.round((rateExpiry - Date.now()) / 1000));
      setCountdown(remaining);
      if (remaining > 0) return;
      clearInterval(interval);
      if (req?.orderItems?.length && selectedCoin) {
        setRateRefreshKey(value => value + 1);
      } else if (req?.receiveCoin && selectedCoin && req.amount) {
        void fetchRate(req.receiveCoin, selectedCoin.symbol, req.amount, chainId);
      }
    }, 1000);
    return () => clearInterval(interval);
  }, [rateExpiry, changedRate, rateLoading, phase, req, selectedCoin, fetchRate, chainId]);

  // SSE listener + polling fallback for payment confirmation
  useEffect(() => {
    if (!txId || (!requiresSeraSwap && !restoredSwap) || (restoredSwap && restoredSwap.id !== txId)) return;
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

    setStatusIssue("");
    const controller = new AbortController();
    const es = restoredSwap ? null : new EventSource(`/api/integration-demo/payment/events/${txId}`);
    let checking = false;
    let nextCheckAt = 0;
    const poll = async () => {
      if (closed || checking || Date.now() < nextCheckAt) return;
      checking = true;
      try {
        const res = await fetch(`/api/integration-demo/payment/status/${txId}`, {
          credentials: "same-origin", cache: "no-store", signal: controller.signal,
        });
        if (closed) return;
        if (!res.ok) {
          if (res.status === 429) {
            const seconds = Number(res.headers.get("Retry-After"));
            nextCheckAt = Date.now() + 1000 * (seconds > 0 && Number.isFinite(seconds) ? seconds : 15);
            setStatusIssue("Status checks are temporarily limited. This page will check again.");
          } else {
            setStatusIssue("Payment status is temporarily unavailable. This page will check again.");
          }
          return;
        }
        const data = await res.json();
        if (closed) return;
        if (data?.txId !== txId) {
          setStatusIssue("SeraPay could not match this status to your payment. Keep this checkout open.");
          return;
        }
        setStatusIssue("");
        if (restoredSwap) {
          const request = restoredSwap.request;
          const matches = data.txId === txId && data.chainId === (request.chainId ?? LIVE_PAYMENT_CHAIN_ID) &&
            data.fromAddress?.toLowerCase() === restoredSwap.payer &&
            data.toAddress?.toLowerCase() === request.receiverAddress.toLowerCase() &&
            data.payCoin === restoredSwap.payCoin && data.coin === request.receiveCoin;
          if (!matches) {
            setStatusIssue("The saved payment could not be matched to this checkout. This page will check again.");
            return;
          }
          if (data.status === "pending" && !restoredSwap.checkStatusFirst) {
            // The server has not accepted the signed attempt. Keep its payload for explicit retry.
            closed = true;
            setTxId("");
            setRestoredSwap(null);
            setPhase(linkEnd(request) ?? "select-coin");
            return;
          }
        }
        if (data.status === "canceled" && req) {
          const attempt = restoredSwap ?? trackedSwapForCheckout(seraAttemptRef.current, encoded, req);
          if (!attempt || data.txId !== attempt.id || data.chainId !== (req.chainId ?? LIVE_PAYMENT_CHAIN_ID) ||
              data.fromAddress?.toLowerCase() !== attempt.payer || data.toAddress?.toLowerCase() !== req.receiverAddress.toLowerCase() ||
              data.payCoin !== attempt.payCoin || data.coin !== req.receiveCoin || data.verified !== false || data.txHash !== null) {
            setStatusIssue("SeraPay could not verify the cancellation. This page will check again.");
            return;
          }
          // A reusable link can reopen after an unsubmitted quote is canceled.
          // An invoice can close with its attempt. Recheck the signed link before offering another payment.
          const currentLink = await verifyCheckoutLink(encoded, controller.signal);
          if (closed) return;
          closed = true;
          seraAttemptRef.current = null;
          writePersistedSeraSwapAttempt(null);
          setTxId("");
          setRestoredSwap(null);
          queryClient.setQueryData(["verify-demo-checkout-link", encoded], currentLink);
          if (currentLink === "open") {
            setTxError("The previous quote was canceled. Review a fresh quote to pay.");
            setPhase(req.expiresAt && Date.now() >= req.expiresAt ? "link-closed" : "select-coin");
          } else {
            setPhase(currentLink ? "link-closed" : "invalid");
          }
          return;
        }
        if (data.txHash) setTxHash(String(data.txHash));
        if (data.status === "confirmed" && data.verified === true) {
          const payer = restoredSwap?.payer || activeWalletAddress;
          const payCoin = restoredSwap?.payCoin || selectedCoin?.symbol;
          if (!req || !payer || data.chainId !== (req.chainId ?? LIVE_PAYMENT_CHAIN_ID) ||
              data.fromAddress?.toLowerCase() !== payer.toLowerCase() || data.toAddress?.toLowerCase() !== req.receiverAddress.toLowerCase() ||
              data.payCoin !== payCoin || data.coin !== req.receiveCoin || !hasReceiptDetails(data) || !data.payAmount) {
            setStatusIssue("Sera confirmed the payment. Waiting for the receipt details.");
            return;
          }
          setReceipt(data);
          es?.close();
          handleConfirmed();
        }
        if (data.status === "failed" || data.status === "canceled") {
          closed = true;
          seraAttemptRef.current = null;
          writePersistedSeraSwapAttempt(null);
          clearInterval(pollInterval!);
          es?.close();
          setPhase(data.status === "canceled" ? "canceled" : "failed");
          setTxError(paymentFailureMessage({
            message: data.failureReason || data.memo || (data.status === "canceled"
              ? "This payment was canceled. Check the link before trying again."
              : "Payment verification failed. Please contact the merchant."),
            errorCode: data.errorCode,
          }));
        }
      } catch {
        if (!closed) setStatusIssue("Payment status is temporarily unavailable. This page will check again.");
      } finally {
        checking = false;
      }
    };
    if (es) es.onmessage = (event) => {
      try {
        const data = JSON.parse(event.data);
        if (["confirmed", "failed", "canceled"].includes(data.status)) void poll();
      } catch { /* The status endpoint also runs on a timer. */ }
    };
    pollInterval = setInterval(poll, 5000);
    if (restoredSwap) void poll();

    return () => {
      closed = true;
      controller.abort();
      es?.close();
      if (pollInterval) clearInterval(pollInterval);
    };
  }, [txId, requiresSeraSwap, restoredSwap, holdings.status, linkEnd, req, encoded, queryClient, activeWalletAddress, selectedCoin?.symbol]);

  const executePay = useCallback(async (finalPayAmount: string, finalReceiveAmount?: string) => {
    if (!req || !selectedCoin || submittingRef.current) return;
    if (!requiresSeraSwap && (exceedsDirectCheckoutLimit(req.amount) || exceedsDirectCheckoutLimit(finalPayAmount))) {
      setTxError(directCheckoutLimitMessage);
      return;
    }
    const closed = linkEnd(req);
    if (closed && !trackedSwapForCheckout(seraAttemptRef.current, encoded, req)) {
      setPhase(closed);
      return;
    }
    submittingRef.current = true;
    const reviewController = new AbortController();
    if (requiresSeraSwap) reviewSession.current = reviewController;
    setPhase("paying");
    setTxError("");
    try {
      const expectedWalletAddress = session.walletAddress;
      if (!getWalletProvider || !expectedWalletAddress) throw new Error("Reconnect the signed-in wallet before paying.");
      const cid = req.chainId ?? LIVE_PAYMENT_CHAIN_ID;
      const provider = await getWalletProvider(cid);

      await switchPaymentChain(provider, cid);
      const activeWalletAddress = await getActiveWalletAddress(provider);
      if (expectedWalletAddress.toLowerCase() !== activeWalletAddress) {
        throw new Error("Select the signed-in wallet before paying.");
      }
      const bearer = await getAccessToken?.();
      if (!bearer) throw new Error("Log in again before paying.");
      const paymentHeaders = { "Content-Type": "application/json", Authorization: "Bearer " + bearer };
      const requirePayerAccess = async () => {
        const result = await holdings.refetch();
        if (result.isError) throw new Error("Sera could not verify your wallet access. Try again.");
        if (!result.data) throw new Error("Enable Sera wallet access for this network before paying.");
        return result.data;
      };

      const sendAmount = normalizeDecimalAmountText(finalPayAmount.replace(/,/g, ""));
      // What the merchant must receive, in the RECEIVE coin: the order total
      // (finalReceiveAmount / receiveAmount) or the link's fixed amount. An
      // open-amount link has neither — the customer typed a PAY-coin figure
      // and nothing here can convert it (fetchRate never runs without
      // req.amount). This used to fall back to the pay
      // amount itself, sending e.g. "100000" IDRT as "100000 USDC", and the
      // server scaled maxInputAmount to deliver that many receive-coin units
      // — off by the exchange rate, not by rounding. Send nothing instead:
      // /payment/swap/quote treats a missing receiveAmount as null and
      // records the quote's own minOutputAmount as what the merchant receives.
      const receiveAmountForQuote = isOpenAmount ? "" : normalizeDecimalAmountText((finalReceiveAmount || receiveAmount || req.amount || "").replace(/,/g, ""));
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
        const previous = seraAttemptRef.current;
        const editingOpenQuote = isOpenAmount && !!encoded && previous && !previous.checkStatusFirst && !previous.submitPayload &&
          previous.key.startsWith([encoded, activeWalletAddress, cid, ""].join(":"));
        const refreshable = previous?.key === seraAttemptKey || editingOpenQuote ? previous : null;
        let quoteTransactionId = refreshable?.transactionId ?? "";
        // The quote UUID is also the unlisted capability required to refresh
        // this exact pending attempt. A public transaction ID alone is not
        // enough to replace the payer's signed route.
        let quoteCapabilityUuid = refreshable?.quoteUuid ?? "";
        // A refused refresh may race a submission from another tab. Only the
        // server's owner-bound status can release this checkout for a new order.
        const watchExistingAttempt = (id: string) => {
          const attempt: PersistedSeraSwapAttempt = {
            version: 1, key: seraAttemptKey, transactionId: id, quoteUuid: quoteCapabilityUuid,
            ...(seraAttemptRef.current?.transactionId === id ? seraAttemptRef.current : {}),
            checkStatusFirst: true,
          };
          const tracking = trackedSwapForCheckout(attempt, encoded, req);
          if (!tracking) throw new Error("Could not verify the original checkout.");
          rememberSeraAttempt(attempt);
          setRestoredSwap(tracking);
          setTxId(id);
          setTxError("");
        };

        // A POST /swap response can be lost after Sera accepted the signed
        // Intent. Recover that exact attempt before creating or signing any
        // new one. The server's submit claim is idempotent for this tx/quote;
        // sessionStorage keeps the same authorization across a page reload.
        const priorStoredAttempt = seraAttemptRef.current;
        if ((priorStoredAttempt?.submitPayload || priorStoredAttempt?.checkStatusFirst) && priorStoredAttempt.key !== seraAttemptKey) {
          let priorStatus: any = null;
          try {
            const statusRes = await fetch(`/api/integration-demo/payment/status/${encodeURIComponent(priorStoredAttempt.transactionId)}`, {
              credentials: "same-origin",
              cache: "no-store",
            });
            if (statusRes.ok) priorStatus = await statusRes.json();
          } catch {
            // A missing status response cannot prove the earlier signed Intent
            // is safe to replace with a payment for this different checkout.
          }
          if (priorStatus?.txId === priorStoredAttempt.transactionId && ["confirmed", "failed", "canceled"].includes(String(priorStatus.status))) {
            // The previous checkout is terminal. Clear its recovery record,
            // but never render that outcome as success for the current one.
            rememberSeraAttempt(null);
          } else {
            throw new PaymentApiError(409, "previous_payment_pending");
          }
        }

        const storedAttempt = seraAttemptRef.current;
        if (storedAttempt?.checkStatusFirst && storedAttempt.key === seraAttemptKey) {
          watchExistingAttempt(storedAttempt.transactionId);
          return;
        }
        if (storedAttempt?.submitPayload) {
          setTxId(storedAttempt.transactionId);
          let storedStatus: any = null;
          try {
            const statusRes = await fetch(`/api/integration-demo/payment/status/${encodeURIComponent(storedAttempt.transactionId)}`, {
              credentials: "same-origin",
              cache: "no-store",
            });
            if (statusRes.ok) storedStatus = await statusRes.json();
          } catch {
            // Re-submitting the same immutable authorization is safe even if
            // the status read is unavailable.
          }
          if (storedStatus?.status === "confirmed" && storedStatus.verified === true) {
            // The status listener verifies this checkout and renders its settled amounts.
            if (storedStatus.txHash) setTxHash(String(storedStatus.txHash));
            return;
          }
          if (storedStatus?.status === "confirming" || storedStatus?.status === "received") {
            if (storedStatus.txHash) setTxHash(String(storedStatus.txHash));
            return;
          }
          if (storedStatus?.status === "canceled") {
            watchExistingAttempt(storedAttempt.transactionId);
            return;
          }
          if (storedStatus?.status === "failed") {
            rememberSeraAttempt(null);
            throw new PaymentApiError(409, storedStatus.errorCode || storedStatus.status);
          }

          try {
            const recoveryRes = await fetch("/api/integration-demo/payment/swap/submit", {
              method: "POST",
              headers: paymentHeaders,
              body: JSON.stringify(storedAttempt.submitPayload),
            });
            const recovery = await readPaymentApiJson<any>(recoveryRes);
            if (recovery.txHash) setTxHash(String(recovery.txHash));
            return;
          } catch (recoveryError) {
            if (isQuoteStaleError(recoveryError) && storedAttempt.key === seraAttemptKey) {
              // QUOTE_STALE is the one response for which the server reopens
              // this exact transaction for an in-place refresh.
              quoteTransactionId = storedAttempt.transactionId;
              quoteCapabilityUuid = storedAttempt.quoteUuid;
              rememberSeraAttempt({ ...storedAttempt, submitPayload: undefined });
              setTxId("");
            } else {
              // Ambiguous errors deliberately retain the signed payload. A
              // retry or reload will query/resubmit this same attempt again.
              throw recoveryError;
            }
          }
        } else if (storedAttempt && storedAttempt.key !== seraAttemptKey && !editingOpenQuote) {
          // An unsigned quote cannot move funds and is safe to abandon when
          // the payer changes checkout details.
          rememberSeraAttempt(null);
        }

        await requirePayerAccess();
        const createSwapQuote = async () => {
          reviewController.signal.throwIfAborted();
          const refreshTxId = quoteTransactionId;
          const quoteRes = await fetch("/api/integration-demo/payment/swap/quote", {
            method: "POST",
            signal: reviewController.signal,
            headers: paymentHeaders,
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
            reviewController.signal.throwIfAborted();
            if (error instanceof PaymentApiError && error.errorCode === "payment_attempt_in_progress") {
              const existingTxId = error.existingTransactionId || "";
              if (!existingTxId) throw error;
              watchExistingAttempt(existingTxId);
              throw Object.assign(new Error("Existing Sera payment is still resolving"), {
                resumeExistingSeraAttempt: true,
              });
            }
            if (refreshTxId && isQuoteStaleError(error)) {
              watchExistingAttempt(refreshTxId);
              throw Object.assign(new Error("Checking the original payment"), { resumeExistingSeraAttempt: true });
            }
            throw error;
          }
          reviewController.signal.throwIfAborted();
          quoteTransactionId = String(quoteData.txId || "");
          quoteCapabilityUuid = String(quoteData.quoteUuid || "");
          rememberSeraAttempt({
            version: 1,
            key: seraAttemptKey,
            transactionId: quoteTransactionId,
            quoteUuid: quoteCapabilityUuid,
          });
          return quoteData;
        };

        const validateSwapQuote = (quoteData: any) => {
          const quoteTokenAddress = String(quoteData?.request?.from_token || "");
          const route = quoteData?.intentTypedData?.message;
          if (!/^0x[0-9a-fA-F]{40}$/.test(quoteTokenAddress)) {
            throw new Error("Sera returned invalid payment token or amount metadata.");
          }
          if (quoteTokenAddress.toLowerCase() !== String(selectedCoin.contractAddress || "").toLowerCase()) {
            throw new Error("This currency changed while the payment was open. Refresh the page before paying.");
          }
          if (!receiveToken || quoteData.chainId !== cid || quoteData.intentTypedData?.domain?.chainId !== cid
            || quoteData.intentTypedData?.primaryType !== "Intent" || !sameTypedData(route, quoteData.quote?.route_params)
            || String(route?.taker).toLowerCase() !== activeWalletAddress
            || String(route?.recipient).toLowerCase() !== req.receiverAddress.toLowerCase()
            || String(route?.inputToken).toLowerCase() !== quoteTokenAddress.toLowerCase()
            || String(route?.outputToken).toLowerCase() !== receiveToken.contractAddress.toLowerCase()
            || (isOpenAmount && (quoteData.request.gas_mode !== "receive_less" ||
              String(route.maxInputAmount) !== parseAmountToRaw(sendAmount, selectedTokenDecimals).toString()))
            || !/^[1-9]\d{0,77}$/.test(String(route?.minOutputAmount))
            || (receiveAmountForQuote && BigInt(route.minOutputAmount) < parseAmountToRaw(receiveAmountForQuote, receiveToken.decimals))
            || !Number.isSafeInteger(quoteData.quoteExpiresAt) || quoteData.quoteExpiresAt <= 0
            || quoteData.quoteExpiresAt !== quoteData.quote?.expires_at
            || !Number.isSafeInteger(Number(route.deadline)) || quoteData.quoteExpiresAt > Number(route.deadline)) {
            throw new PaymentApiError(502, "invalid_quote");
          }
          const required = swapWalletDeposit(route.maxInputAmount, route.initialDepositAmount);
          const permit = quoteData.permitTypedData;
          if (permit && (permit.primaryType !== "Permit" || permit.domain?.chainId !== cid
            || String(permit.domain?.verifyingContract).toLowerCase() !== quoteTokenAddress.toLowerCase()
            || String(permit.message?.owner).toLowerCase() !== activeWalletAddress
            || !/^[1-9]\d{0,77}$/.test(String(permit.message?.value))
            || BigInt(permit.message.value) < required || BigInt(permit.message.value) > BigInt(route.maxInputAmount))) {
            throw new PaymentApiError(502, "invalid_quote");
          }
          const expiresAt = Math.min(quoteData.quoteExpiresAt * 1000, req.expiresAt ?? Infinity);
          return { quoteTokenAddress, required, expiresAt,
            maximum: formatUnits(BigInt(route.maxInputAmount), selectedTokenDecimals) + " " + selectedCoin.symbol,
            minimum: formatUnits(BigInt(route.minOutputAmount), receiveToken.decimals) + " " + receiveToken.symbol };
        };
        const requireFresh = (expiresAt: number) => {
          reviewController.signal.throwIfAborted();
          if (Date.now() >= expiresAt) throw new PaymentApiError(410, "quote_stale");
        };
        const reviewQuote = async (terms: ReturnType<typeof validateSwapQuote>) => {
          requireFresh(terms.expiresAt);
          const accepted = await new Promise<boolean>(resolve => {
            const cancel = () => decide(false);
            const decide = (value: boolean) => {
              reviewController.signal.removeEventListener("abort", cancel);
              setConversionReview(null);
              resolve(value);
            };
            reviewController.signal.addEventListener("abort", cancel, { once: true });
            setConversionReview({ ...terms, estimate: sendAmount + " " + selectedCoin.symbol, decide });
          });
          reviewController.signal.throwIfAborted();
          if (!accepted) {
            setTxError("");
            setTxId("");
            setPhase(linkEnd(req) ?? "select-coin");
            return false;
          }
          requireFresh(terms.expiresAt);
          setTxError(t.reviewConversionInWallet);
          return true;
        };

        // The permit the customer has already signed, kept across retries so a
        // re-quote that comes back with the identical permit (same value,
        // nonce and deadline) reuses the signature instead of prompting again.
        let permitSignature: string | undefined;
        let signedPermitTypedData: unknown = null;
        let signedPermitDeadline: unknown = null;

        while (true) {
          try {
            setTxError("Getting the current Sera conversion quote.");
            let quoteData = await createSwapQuote();
            let terms = validateSwapQuote(quoteData);
            if (!await reviewQuote(terms)) return;
            const { quoteTokenAddress, required } = terms;

            if (quoteData.approvalRequired) {
              const spender = String(quoteData.approvalSpender || "");
              const allowanceForPayer = (quote: any) => {
                const authorization = quote?.quote?.permit;
                const allowance = String(authorization?.current_allowance_raw ?? "");
                if (!/^0x[0-9a-f]{40}$/i.test(spender)
                  || String(authorization?.spender).toLowerCase() !== spender.toLowerCase()
                  || String(authorization?.owner).toLowerCase() !== activeWalletAddress
                  || String(authorization?.token).toLowerCase() !== quoteTokenAddress.toLowerCase()
                  || !/^\d+$/.test(allowance)) {
                  throw new Error("Sera could not verify the token approval details for your wallet.");
                }
                return BigInt(allowance);
              };
              const allowance = allowanceForPayer(quoteData);
              const waitForSeraAllowance = async (reset: boolean) => {
                for (let attempt = 0; attempt < 8; attempt++) {
                  await new Promise(resolve => setTimeout(resolve, 2500));
                  const refreshed = await createSwapQuote();
                  const { required: latestRequired } = validateSwapQuote(refreshed);
                  if (!refreshed.approvalRequired) return refreshed;
                  const available = allowanceForPayer(refreshed);
                  if (reset ? available === 0n : available >= latestRequired) return refreshed;
                }
                throw new Error("Approval submitted. Check your wallet and wait for Sera to see the updated allowance before retrying.");
              };
              if (allowance < required) {
                if (!balanceNetwork) throw new Error("Unsupported payment network.");
                const { reset, transaction } = allowance > 0n
                  ? await prepareSeraAllowanceChange(balanceNetwork, activeWalletAddress, quoteTokenAddress, spender, required, bearer)
                  : { reset: false, transaction: await prepareSeraApproval(balanceNetwork, activeWalletAddress, quoteTokenAddress, spender, required, bearer) };
                const feeCap = formatUnits(BigInt(transaction.gas) * BigInt(transaction.maxFeePerGas), 18);
                const approvalAmount = formatUnits(reset ? 0n : required, selectedCoin.decimals);
                setTxError(`Review the ${approvalAmount} ${selectedCoin.symbol} allowance in your wallet. Maximum network fee is ${feeCap} ETH.`);
                let signedApproval = false;
                try {
                  requireFresh(terms.expiresAt);
                  await signAndSubmitSeraTransaction({
                    network: balanceNetwork, kind: "approval", transaction, owner: activeWalletAddress, provider, bearer,
                    onSigned: () => { signedApproval = true; setTxError("Waiting for Sera to acknowledge the signed approval."); },
                  });
                } catch (error) {
                  if (signedApproval) throw new Error("The signed approval may have been submitted. Check your wallet before approving again.");
                  throw error;
                }
                setTxError("Approval submitted. Waiting for Sera to see your allowance.");
                quoteData = await waitForSeraAllowance(reset);
                if (reset) continue;
                setTxError("");
                terms = validateSwapQuote(quoteData);
                if (!await reviewQuote(terms)) return;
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
                requireFresh(terms.expiresAt);
                permitSignature = await provider.request({
                  method: "eth_signTypedData_v4",
                  params: [activeWalletAddress, serializeCheckoutTypedData(quoteData.permitTypedData)],
                }) as string;
                signedPermitTypedData = quoteData.permitTypedData;
                signedPermitDeadline = quoteData.permitDeadline ?? null;
              }
              submitPermitSignature = permitSignature;
              submitPermitDeadline = quoteData.permitDeadline;
            }

            await assertSeraSigner(provider, activeWalletAddress, cid);
            requireFresh(terms.expiresAt);
            const signature = await provider.request({
              method: "eth_signTypedData_v4",
              params: [activeWalletAddress, serializeCheckoutTypedData(quoteData.intentTypedData)],
            }) as string;

            await assertSeraSigner(provider, activeWalletAddress, cid);
            reviewController.signal.throwIfAborted();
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
            setTxId(quoteTransactionId);

            const submitRes = await fetch("/api/integration-demo/payment/swap/submit", {
              method: "POST",
              headers: paymentHeaders,
              body: JSON.stringify(submitPayload),
            });
            const submitData = await readPaymentApiJson<any>(submitRes);
            if (submitData.txHash) setTxHash(submitData.txHash);
            return;
          } catch (error: any) {
            if (error?.resumeExistingSeraAttempt === true) return;
            if (reviewController.signal.aborted) return;
            if (linkEnd(req)) throw error;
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
            // Resume watching once the customer authorizes the refreshed quote.
            setTxId("");
            if (quoteRetries >= MAX_SWAP_QUOTE_RETRIES) throw error;
            quoteRetries += 1;
            continue;
          }
        }
      }

      const selectedTokenAddress = String(selectedCoin.contractAddress || "");
      const selectedTokenDecimals = Number(selectedCoin.decimals);
      if (!/^0x[0-9a-fA-F]{40}$/.test(selectedTokenAddress) || !Number.isInteger(selectedTokenDecimals) || selectedTokenDecimals < 0 || selectedTokenDecimals > 255) {
        throw new Error(`Sera did not return valid ${selectedCoin.symbol} token metadata for ${CHAIN_NAMES[cid] || "this network"}`);
      }
      const snapshot = await requirePayerAccess();
      const available = snapshot.wallet.get(selectedTokenAddress.toLowerCase());
      if (available !== undefined && available < parseAmountToRaw(sendAmount, selectedTokenDecimals)) {
        setPhase("select-coin");
        return;
      }
      if (!balanceNetwork || !encoded) throw new Error("Unsupported payment network.");
      const directAttemptKey = [encoded || "open", activeWalletAddress, cid, selectedCoin.symbol, sendAmount].join(":");
      if (directAttemptRef.current?.key !== directAttemptKey) {
        directAttemptRef.current = { key: directAttemptKey, id: crypto.randomUUID() };
      }

      const createRes = await fetch("/api/integration-demo/payment/create", {
        method: "POST", headers: paymentHeaders,
        body: JSON.stringify({
          payerAddress: activeWalletAddress,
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


      if (typeof createData.transferAuthorization !== "string" || !createData.txId) {
        throw new Error("The checkout could not authorize this transfer.");
      }
      const coinAddress = String(createData.tokenAddress || "");
      const decimals = Number(createData.tokenDecimals);
      if (!/^0x[0-9a-fA-F]{40}$/.test(coinAddress) || !Number.isInteger(decimals) || decimals < 0 || decimals > 255) {
        throw new Error(`Sera did not return valid ${selectedCoin.symbol} token metadata for ${CHAIN_NAMES[cid] || "this network"}`);
      }
      if (coinAddress.toLowerCase() !== selectedTokenAddress.toLowerCase() || decimals !== selectedTokenDecimals) {
        throw new Error("This currency changed while the payment was open. Refresh the page before paying.");
      }

      if (String(createData.toAddress).toLowerCase() !== req.receiverAddress.toLowerCase()) {
        throw new Error("The transfer recipient differs from the merchant on this link.");
      }
      const prepared = await prepareTransfer(balanceNetwork, { address: coinAddress, decimals },
        sendAmount, createData.toAddress, activeWalletAddress, bearer, AbortSignal.timeout(20000),
        { txId: createData.txId, authorization: createData.transferAuthorization });
      if (linkEnd(req)) { setPhase("link-closed"); return; }
      if (!prepared.built) throw new Error("Enable Sera wallet access for this network before paying.");
      let signed = false;
      const remember = (hash: string, acknowledged: boolean) => {
        const record = { hash, acknowledged, txId: createData.txId };
        // The expectation is durable before any bytes are handed to the relay.
        try { sessionStorage.setItem(directSubmissionKey(encoded, activeWalletAddress), JSON.stringify(record)); }
        catch { throw new Error("Enable browser session storage to submit a payment safely."); }
        setTxHash(hash);
        setDirectAcknowledged(acknowledged);
        setPhase("submitted");
      };
      let hash: string;
      try {
        hash = await signAndSubmitSeraTransaction({network:balanceNetwork,kind:"transfer",transaction:prepared.transaction,
          checkout: {txId:createData.txId, authorization:createData.transferAuthorization},
          owner:activeWalletAddress, provider, bearer, onSigned: expected => { remember(expected, false); signed = true; }});
      } catch (error) {
        if (error instanceof PaymentApiError && error.errorCode === "checkout_link_expired") {
          sessionStorage.removeItem(directSubmissionKey(encoded, activeWalletAddress));
          setTxHash("");
          throw error;
        }
        if (signed) return;
        throw error;
      }
      try { remember(hash, true); }
      catch { setDirectAcknowledged(true); }
    } catch (e: any) {
      if (reviewController.signal.aborted) return;
      if (e instanceof PaymentApiError && e.errorCode === "checkout_link_expired") {
        if (requiresSeraSwap) {
          seraAttemptRef.current = null;
          writePersistedSeraSwapAttempt(null);
        }
        setRestoredSwap(null);
        setTxId("");
        setExpiredOnSubmission(true);
        queryClient.setQueryData(["verify-demo-checkout-link", encoded], "expired");
        setPhase("link-closed");
        return;
      }
      const saved = trackedSwapForCheckout(seraAttemptRef.current, encoded, req);
      if (saved && saved.payer === session.walletAddress?.toLowerCase()) {
        setRestoredSwap(saved);
        setTxId(saved.id);
        setTxError("");
        setPhase("paying");
        return;
      }
      if (linkEnd(req)) { setPhase("link-closed"); return; }
      const message = paymentFailureMessage(e);
      setTxError(message);
      if (isWalletCancellation(e) || isQuoteStaleError(e) || e?.errorCode === "no_liquidity" || e?.errorCode === "previous_payment_pending") {
        setTxId("");
        setPhase("select-coin");
      } else {
        setPhase("failed");
      }
    } finally {
      submittingRef.current = false;
      if (reviewSession.current === reviewController) reviewSession.current = null;
    }
  }, [req, selectedCoin, receiveToken, session.walletAddress, getWalletProvider, requiresSeraSwap, isOpenAmount, receiveAmount, encoded, getAccessToken, holdings.refetch, balanceNetwork, linkEnd, queryClient, t.reviewConversionInWallet]);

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
    if (!req || !selectedCoin || !payAmount || !receiveToken || insufficientDirectBalance || directAmountError) return;
    setTxError("");
    if (req.orderItems?.length) {
      const requestId = ++payRateRequestRef.current;
      setRateLoading(true);
      try {
        const { payTotal, receiveTotal, quotedInput } = await estimateOrderPayment(req.orderItems, receiveToken, selectedCoin, chainId);
        if (requestId !== payRateRequestRef.current) return;
        const minimumPayNum = parseDisplayAmount(payTotal.amount);
        const chosenPayAmount = normalizeDecimalAmountText((payAmount || payTotal.amount).replace(/,/g, ""));
        const chosenPayNum = parseDisplayAmount(chosenPayAmount);
        if (!chosenPayAmount || !Number.isFinite(chosenPayNum) || !Number.isFinite(minimumPayNum) || chosenPayNum < minimumPayNum) {
          setAmountError(`Minimum amount is ${payTotal.amount} ${selectedCoin.symbol}`);
          return;
        }
        let finalReceiveAmount = receiveTotal.amount;
        let input = quotedInput;
        if (chosenPayNum > minimumPayNum) {
          if (selectedCoin.symbol === receiveToken.symbol) {
            input = finalReceiveAmount = chosenPayAmount;
          } else {
            const tip = await getPaymentEstimate(selectedCoin.symbol, receiveToken.symbol, "pay", chosenPayAmount, chainId);
            const review = await getPaymentEstimate(selectedCoin.symbol, receiveToken.symbol, "receive", tip.receiveAmount, chainId);
            if (requestId !== payRateRequestRef.current) return;
            if (Number(review.maximumPayAmount) > chosenPayNum || Number(review.receiveAmount) < Number(receiveTotal.amount)) {
              throw new PaymentApiError(409, "quote_expired");
            }
            input = review.payAmount;
            finalReceiveAmount = review.receiveAmount;
          }
        }
        setOrderMinimumPayAmount(payTotal.amount);
        setPayAmount(chosenPayAmount);
        setReceiveAmount(finalReceiveAmount);
        setUnifiedAmount(`${payTotal.convertedCoins.length ? "~" : ""}${payTotal.amount}`);
        setUnifiedCoin(selectedCoin.symbol);
        setUnifiedNote(payTotal.convertedCoins.length ? `Includes ${payTotal.convertedCoins.join(", ")} converted at live rate` : null);
        await executePay(input, finalReceiveAmount);
      } catch (error) {
        if (requestId !== payRateRequestRef.current) return;
        setRateError(seraRateErrorMessage(error));
        setRateExpiry(null);
      } finally {
        if (requestId === payRateRequestRef.current) setRateLoading(false);
      }
      return;
    }
    // If same coin, no rate check needed
    if (selectedCoin.symbol === req.receiveCoin || !req.amount) {
      await executePay(payAmount);
      return;
    }
    const requestId = ++payRateRequestRef.current;
    setRateLoading(true);
    setRateError("");
    try {
      const estimate = await getPaymentEstimate(selectedCoin.symbol, req.receiveCoin, "receive", req.amount, chainId);
      if (requestId !== payRateRequestRef.current) return;
      const current = estimate.maximumPayAmount;
      const previous = Number(payAmount);
      const changePct = Math.abs((Number(current) - previous) / previous) * 100;
      if (changePct > 0.5) {
        setChangedRate({ previous: payAmount, current, quotedInput: estimate.payAmount, coin: selectedCoin.symbol });
        setPayAmount(current);
        setDisplayRate(estimateRateLabel(req.receiveCoin, selectedCoin.symbol, req.amount, current));
        setRateExpiry(Date.now() + RATE_TTL_SECONDS * 1000);
        setCountdown(RATE_TTL_SECONDS);
        return;
      }
      await executePay(estimate.payAmount);
    } catch (error) {
      if (requestId !== payRateRequestRef.current) return;
      setPayAmount(null);
      setRateExpiry(null);
      setDisplayRate(null);
      setRateError(seraRateErrorMessage(error));
    } finally {
      if (requestId === payRateRequestRef.current) setRateLoading(false);
    }
  }, [req, selectedCoin, receiveToken, payAmount, executePay, chainId, insufficientDirectBalance, directAmountError]);

  const centredWrap: React.CSSProperties = {
    maxWidth: 480, margin: "0 auto", width: "100%",
  };

  // Countdown colour
  const countdownColor = countdown <= 10 ? "#FF3B30" : countdown <= 20 ? "#F59E0B" : "rgba(60,60,67,0.4)";

  // ── Invalid ──────────────────────────────────────────────────────────
  if (linkClosed) {
    const status = phase === "invalid" ? "invalid" : linkStatus === "open" ? "expired" : linkStatus;
    const expired = status === "expired";
    const processing = status === "processing";
    const title = status === "invalid" ? t.invalidLink : closedLinkTitles[status];
    const detail = status === "invalid" ? t.invalidLinkDesc : processing
      ? "A payer has started this single-use payment. Check the link status before making another payment."
      : "Ask the merchant for a new payment link.";
    const deadline = req?.expiresAt;
    const expiredAt = expired && typeof deadline === "number" && deadline > 0 && deadline <= Date.now()
      ? new Date(deadline) : null;
    const reference = (expired || status === "canceled") && !isMenuOrder ? req?.description : undefined;
    return (
      <main aria-labelledby="closed-checkout-title" style={{ minHeight: "100dvh", background: "#F2F2F7", fontFamily: font, display: "flex", alignItems: "center", justifyContent: "center", padding: 24 }}>
        <section className="w-full max-w-sm rounded-[20px] bg-white px-6 py-8 text-center shadow-sm">
          <div aria-hidden="true" style={{ width: 56, height: 56, borderRadius: "50%", background: expired ? "#F2F2F7" : "#FFF0F0", display: "flex", alignItems: "center", justifyContent: "center", margin: "0 auto 16px" }}>
            {expired ? <Clock3 size={24} color="#59685F" /> :
            <svg width="24" height="24" fill="none" viewBox="0 0 24 24" stroke="#FF3B30" strokeWidth={2}><path strokeLinecap="round" strokeLinejoin="round" d="M12 9v4m0 4h.01M10.29 3.86L1.82 18a2 2 0 001.71 3h16.94a2 2 0 001.71-3L13.71 3.86a2 2 0 00-3.42 0z" /></svg>
            }
          </div>
          <h1 id="closed-checkout-title" aria-live="polite" className="mb-2 text-xl font-bold text-zinc-900">{title}</h1>
          <p className="text-sm text-zinc-600">{detail}</p>
          {(expiredAt || reference) && (
            <dl className="mt-5 grid gap-2 border-t border-zinc-100 pt-4 text-left text-sm">
              {reference && (
                <div className="flex items-baseline justify-between gap-3">
                  <dt className="text-zinc-600">Reference</dt>
                  <dd className="text-right font-semibold text-zinc-900 [overflow-wrap:anywhere]">{reference}</dd>
                </div>
              )}
              {expiredAt && (
                <div className="flex items-baseline justify-between gap-3">
                  <dt className="text-zinc-600">Expired</dt>
                  <dd className="text-right text-zinc-900">
                    <time dateTime={expiredAt.toISOString()}>
                      {expiredAt.toLocaleString(undefined, { month: "short", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit", timeZoneName: "short" })}
                    </time>
                  </dd>
                </div>
              )}
            </dl>
          )}
          {processing && onCheckLink && <button type="button" disabled={checkingLink} className="si-button mt-4"
            onClick={onCheckLink}>{checkingLink ? "Checking link…" : "Check link status"}</button>}
        </section>
      </main>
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

  if (phase === "submitted") {
    return (
      <main style={{ minHeight: "100dvh", background: "#F2F2F7", fontFamily: font, display: "grid", placeItems: "center", padding: 24 }}>
        <section style={{ background: "#fff", borderRadius: 20, padding: 28, maxWidth: 420 }}>
          <h1 style={{ fontSize: 21 }}>{directAcknowledged ? "Transfer submitted" : "Submission unconfirmed"}</h1>
          <p>{directAcknowledged ? "Sera returned the signed transfer’s hash." : "The transfer was signed. Sera’s broadcast acknowledgment is unavailable."} Sera cannot confirm delivery or issue a verified receipt. Check the status in your wallet before sending again.</p>
          <p style={{ color: "#51625E", fontSize: 12, overflowWrap: "anywhere" }}>Transaction hash<br />{txHash}</p>
        </section>
      </main>
    );
  }

  // ── Success ──────────────────────────────────────────────────────────
  if (phase === "success" && receipt && receipt.txId === txId) {
    return (
      <PaymentReceipt key={txId} tx={receipt} checkout={req} heading={t.paymentSuccess}>
        <nav aria-label="Receipt actions" className="flex flex-col items-center gap-3 text-sm font-medium text-[#00795C]">
          <a href={`/pay/demo/receipt/${encodeURIComponent(txId)}`}>Open receipt</a>
          {receipt.txHash && <button type="button" onClick={async () => {
            try {
              await navigator.clipboard.writeText(receipt.txHash!);
              setCopied(true);
            } catch {
              setCopied(false);
            }
          }}>{copied ? "Transaction hash copied" : "Copy transaction hash"}</button>}
          {activeWalletAddress && <a href={`/pay/demo/history/${activeWalletAddress}`}>View all my payments</a>}
          <a href={buildClientAppUrl("/")}>Return to SeraPay</a>
        </nav>
      </PaymentReceipt>
    );
  }

  // ── Failed ───────────────────────────────────────────────────────────
  if (phase === "failed" || phase === "canceled") {
    return (
      <div style={{ minHeight: "100dvh", background: "#F2F2F7", fontFamily: font, display: "flex", alignItems: "center", justifyContent: "center", padding: 24 }}>
        <div style={{ background: "#fff", borderRadius: 24, padding: "32px 24px", textAlign: "center", maxWidth: 360, width: "100%", boxShadow: "0 2px 24px rgba(0,0,0,0.07)" }}>
          <div style={{ width: 64, height: 64, borderRadius: "50%", background: "#FFF0F0", display: "flex", alignItems: "center", justifyContent: "center", margin: "0 auto 16px" }}>
            <svg width="28" height="28" fill="none" viewBox="0 0 24 24" stroke="#FF3B30" strokeWidth={2.5}><path strokeLinecap="round" strokeLinejoin="round" d="M6 18L18 6M6 6l12 12" /></svg>
          </div>
          <h2 style={{ fontSize: 20, fontWeight: 700, color: "#1C1C1E", margin: "0 0 8px" }}>{phase === "canceled" ? "Payment canceled" : t.paymentFailed}</h2>
          <p style={{ fontSize: 13, color: "rgba(60,60,67,0.6)", margin: "0 0 20px", lineHeight: 1.5 }}>{txError || "Something went wrong."}</p>
          <button onClick={() => { setPhase(linkEnd(req) ?? "select-coin"); setTxError(""); }} style={{ width: "100%", height: 50, borderRadius: 14, background: "#FF3B30", border: "none", color: "#fff", fontSize: 15, fontWeight: 700, cursor: "pointer" }}>{t.tryAgain}</button>
        </div>
        <style>{`@keyframes spin { to { transform: rotate(360deg); } }`}</style>
      </div>
    );
  }

  const activePaymentCoin = selectedCoin?.symbol || req?.payCoin || req?.receiveCoin;
  const crossCurrencyReceiveLabel = getCrossCurrencyReceiveLabel(selectedCoin?.symbol, req?.receiveCoin, req?.amount, requiresSeraSwap);
  const isSameCoin = Boolean(activePaymentCoin && req?.receiveCoin && activePaymentCoin.toUpperCase() === req.receiveCoin.toUpperCase());
  const showCountdown = !!rateExpiry && !!selectedCoin && (hasOrderItems || (!isSameCoin && !!req?.amount));
  const paymentAmountReady = Boolean(payAmount && Number.isFinite(parseDisplayAmount(payAmount)) && parseDisplayAmount(payAmount) > 0);
  const checkingConversion = Boolean(restoredSwap || (requiresSeraSwap && txId));
  const needsWalletAccess = holdings.status === "credential-required" && !seraAttemptRef.current?.submitPayload;
  const demoPayer = fundingPayer || activeWalletAddress;
  const fundingReceiveAmount = isOpenAmount ? undefined : receiveAmount || req?.amount;
  const rawWallet = session.walletChoices?.find(wallet => wallet.supportsRawSigning);
  const needsRawWallet = chainId === LIVE_PAYMENT_CHAIN_ID && req?.receiveCoin === "USDC" &&
    !session.supportsRawSigning && !fixedAboveDirectLimit && !fundingOpen;
  const canPay = !fundingOpen && ready && authenticated && !!getWalletProvider && !!activeWalletAddress && selectedCoin && !needsWalletAccess && !registryLoading && !registryError && !rateLoading && !rateError && !unifiedLoading &&
    paymentAmountReady && !amountError && !directAmountError && !directLimit && !insufficientDirectBalance && selectedCoinSupported;
  const showRateIssue = !registryError && !!rateError;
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
            {(merchantLogo || merchantName) && <div style={{ display: "flex", justifyContent: "center", marginBottom: 10 }}>
              {merchantLogo ? (
                <img src={merchantLogo} alt={merchantName || "Merchant"} style={{ width: 64, height: 64, borderRadius: "50%", objectFit: "cover", border: "2px solid rgba(0,209,160,0.2)", boxShadow: "0 2px 12px rgba(0,0,0,0.08)" }} />
              ) : merchantName ? (
                <div style={{ width: 64, height: 64, borderRadius: "50%", background: "linear-gradient(135deg, #4ECE9A22, #3AB88222)", border: "2px solid rgba(0,209,160,0.25)", display: "flex", alignItems: "center", justifyContent: "center", fontSize: 22, fontWeight: 700, color: "#00B88A" }}>
                  {merchantName.split(/\s+/u).slice(0, 2).map(word => Array.from(word)[0]).join("").toUpperCase()}
                </div>
              ) : null}
            </div>}
            {merchantName && (
              <p style={{ fontSize: 16, fontWeight: 700, color: "#1C1C1E", margin: 0 }}>{merchantName}</p>
            )}
            <div style={{ display: "flex", alignItems: "center", justifyContent: "center", gap: 6, marginTop: merchantName ? 6 : 0, minWidth: 0 }}>
              <span
                title={req.receiverAddress}
                style={{ minWidth: 0, maxWidth: "calc(100% - 34px)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", color: merchantName ? "rgba(60,60,67,0.62)" : "#14342B", fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace", fontSize: merchantName ? 11 : 16, fontWeight: merchantName ? 400 : 650 }}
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

        {req?.description && (!isMenuOrder || !hasOrderItems) && (
          <dl className="mb-3 rounded-xl border border-emerald-100 bg-emerald-50 px-3.5 py-2.5 text-center">
            <dt className="text-xs font-semibold text-emerald-900">{isMenuOrder ? "Description" : "Reference"}</dt>
            <dd className="mt-1 whitespace-pre-wrap text-[13px] leading-normal text-zinc-900 [overflow-wrap:anywhere]">{req.description}</dd>
          </dl>
        )}

        {/* Amount card */}
        {req && !(phase === "paying" && requiresSeraSwap) && (
          <div style={{ background: "#fff", borderRadius: 20, padding: "20px", marginBottom: 12, boxShadow: "0 1px 8px rgba(0,0,0,0.07)", textAlign: "center" }}>
            {(rateLoading || unifiedLoading) ? (
              <div style={{ display: "flex", alignItems: "center", justifyContent: "center", gap: 10, padding: "8px 0" }}>
                <Spinner size={20} />
                <span style={{ fontSize: 13, color: "rgba(60,60,67,0.4)" }}>{t.calculating}</span>
              </div>
            ) : (
              <>
                <p style={{ fontSize: 11, fontWeight: 600, color: "rgba(60,60,67,0.4)", textTransform: "uppercase", letterSpacing: "0.08em", margin: "0 0 8px" }}>
                  {isOpenAmount ? "Your payment amount" : !payAmount && !isSameCoin && req.amount ? "Merchant requests" : requiresSeraSwap && payAmount ? "Estimated payment" : "Amount Due"}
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
                        onChange={e => {
                          const clean = limitDecimalPlaces(e.target.value, Math.min(6, selectedCoin?.decimals ?? 6));
                          setPayAmount(clean || null);
                        }}
                        onKeyDown={e => {
                          // Prevent Enter from bubbling to any parent handler
                          if (e.key === "Enter") e.preventDefault();
                        }}
                        aria-label="Enter payment amount"
                        disabled={fundingOpen || !selectedCoin}
                        style={{ fontSize: 36, fontWeight: 800, color: amountError ? "#FF3B30" : "#0A1F1A", border: "none", borderBottom: `2px solid ${amountError ? "#FF3B30" : "rgba(0,209,160,0.4)"}`, outline: "none", background: "transparent", width: 160, textAlign: "right", fontFamily: font, letterSpacing: "-0.5px" }}
                      />
                      <button onClick={() => setShowCoinSheet(true)} disabled={fundingOpen || !supportedCoins.length} aria-label="Select payment coin" style={{ background: "none", border: "none", padding: 0, cursor: supportedCoins.length ? "pointer" : "default", color: "#00D1A0", fontSize: 32, fontWeight: 800, letterSpacing: "-0.5px", display: "inline-flex", alignItems: "center", gap: 4 }}>
                        {selectedCoin?.symbol ?? "Choose token"}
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
                  <>
                    <p className="text-3xl font-bold text-[#0A1F1A]">{req.amount} {req.receiveCoin}</p>
                    <button disabled={fundingOpen} type="button" className="si-button mt-2" onClick={() => setShowCoinSheet(true)}>
                      {fixedAboveDirectLimit && !selectedCoin ? "Choose a conversion token" : `Pay with ${selectedCoin?.symbol ?? req.payCoin ?? req.receiveCoin}`}
                    </button>
                  </>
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
                    color: insufficientDirectBalance
                      ? "#B42318"
                      : "rgba(60,60,67,0.35)",
                  }}>
                    Balance: {walletBalance} {selectedCoin.symbol}
                  </p>
                ) : authenticated && activeWalletAddress && selectedCoin && (
                  holdings.status === "ready"
                ) ? <p style={{ fontSize: 11, margin: "8px 0 0", color: "#66716a" }}>Wallet balance unavailable</p> : null}
                {insufficientDirectBalance && <button type="button" className="si-button mt-2"
                  disabled={holdings.fetching} onClick={() => void holdings.refetch()}>
                  {holdings.fetching ? "Refreshing balance…" : "Refresh balance"}
                </button>}
              </>
            )}
          </div>
        )}

        {registryError && <div className="mb-3 text-center text-sm" role="status">
          <p>{registryError}</p>
          <button type="button" className="si-button mt-2" onClick={() => setRegistryReload(value => value + 1)}>Retry currencies</button>
        </div>}
        {showRateIssue && <div className="mb-3 text-center text-sm" role="status">
          <p>{rateError}</p>
          <button type="button" className="si-button mt-2" onClick={() => {
            if (hasOrderItems) setRateRefreshKey(value => value + 1);
            else if (req?.amount && selectedCoin) void fetchRate(req.receiveCoin, selectedCoin.symbol, req.amount, chainId);
          }}>Retry estimate</button>
        </div>}
        {(directLimit || (fixedAboveDirectLimit && !selectedCoin)) &&
          <p role="status" className="mb-3 text-sm text-amber-800">{directCheckoutLimitMessage}</p>}
        {directAmountError && <p role="status" className="mb-3 text-sm text-amber-800">{directAmountError}</p>}
        <WalletBalanceNotice holdings={holdings} />
        {needsWalletAccess && phase === "select-coin" && <p className="mb-3 text-center text-xs text-gray-600">
          {requiresSeraSwap
            ? "This checkout uses wallet access to verify the conversion and issue your receipt."
            : "Sera requires wallet access to broadcast your signed transfer."}
        </p>}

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
          <div>
            <button
              type="button"
              disabled={!ready || !login}
              onClick={() => login?.(["wallet"])}
              style={{
                width: "100%", minHeight: 58, borderRadius: 14, border: "1px solid rgba(0,168,122,0.28)",
                background: "#F4FBF8", color: "#14342B", cursor: ready && login ? "pointer" : "default",
                display: "flex", alignItems: "center", justifyContent: "center", gap: 8,
                padding: "12px 16px", fontSize: 15, fontWeight: 750,
              }}
            >
              <Wallet size={18} aria-hidden="true" />
              <span>Connect existing wallet</span>
            </button>
            {(!login || !ready || session.error) && <p role="status" className="mt-3 text-sm text-gray-600">
              {session.error || (login ? "Preparing wallet connection…" : "Wallet connection is temporarily unavailable. You can still review this payment.")}
            </p>}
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
                  <span style={{ fontSize: 12, fontWeight: 600, color: "#1C1C1E" }}>{CHAIN_NAMES[chainId] || "Unknown network"}</span>
                </div>
              </div>
            )}
            {!selectedCoin && (
              <button disabled={registryLoading || supportedCoins.length === 0} onClick={() => setShowCoinSheet(true)} style={{ width: "100%", display: "flex", alignItems: "center", gap: 12, background: "#F9F9FB", border: "1px solid rgba(0,0,0,0.06)", borderRadius: 14, padding: "14px 16px", cursor: registryLoading || supportedCoins.length === 0 ? "not-allowed" : "pointer", marginBottom: 16 }}>
                <span style={{ fontSize: 14, color: "rgba(60,60,67,0.4)", flex: 1, textAlign: "left" }}>{registryLoading ? "Loading currencies from Sera…" : "Choose a supported payment coin"}</span>
                <svg width="16" height="16" fill="none" viewBox="0 0 24 24" stroke="rgba(60,60,67,0.3)" strokeWidth={2.5}><path strokeLinecap="round" strokeLinejoin="round" d="M19 9l-7 7-7-7" /></svg>
              </button>
            )}
            {selectedCoin && !requiresSeraSwap && (
              <p style={{ fontSize: 13, color: "#465651", lineHeight: 1.45 }}>
                This sends the token directly to the merchant. Your wallet must support raw transaction signing, and you pay the network fee. Sera cannot confirm delivery or issue a verified receipt for a direct transfer.
              </p>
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
            {!getWalletProvider && <p role="status" className="mb-3 text-center text-sm text-gray-600">
              Reconnect your signed-in Ethereum wallet to pay.
            </p>}
            {txError && (
              <div style={{ borderRadius: 12, background: "#FFF8E6", border: "1px solid rgba(245,158,11,0.26)", color: "#9A5B00", fontSize: 12, lineHeight: 1.45, fontWeight: 600, padding: "10px 12px", marginBottom: 12, textAlign: "left" }}>
                {txError}
              </div>
            )}
            {needsRawWallet && selectedCoin?.symbol === "USDC" && (walletBalance == null || insufficientDirectBalance) && (
              <div className="mb-3 text-sm text-gray-600">
                Spice Flow requires a wallet with verified raw signing support for this direct transfer.
                {rawWallet && <button type="button" onClick={rawWallet.select} className="block break-all text-left font-semibold underline">
                  Use embedded wallet {rawWallet.address}
                </button>}
              </div>
            )}
            {fundingOpen && linkStatus !== "open" && <p role="status" className="mb-3 text-sm">
              This payment link is closed. You can still check funding already in progress.
            </p>}
            {fundingOpen && demoPayer !== activeWalletAddress && <p role="status" className="mb-3 text-sm">
              Reconnect the wallet shown below to continue funding.
            </p>}
            {!needsRawWallet && <CheckoutFunding
              encoded={encoded || ""} demo chainId={chainId} payer={demoPayer || ""}
              supportsRawSigning={session.supportsRawSigning}
              coins={fixedAboveDirectLimit ? supportedCoins.filter(coin => coin.symbol !== req.receiveCoin) : supportedCoins}
              onSelect={coin => { setSelectedCoin(coin); setTxError(""); }}
              coin={selectedCoin} amount={payAmount} receiveAmount={fundingReceiveAmount}
              balance={walletBalance} conversion={requiresSeraSwap}
              verifyAccess={async () => {
                if (!demoPayer || !selectedCoin || !payAmount || !receiveToken || linkEnd(req) ||
                    holdings.owner !== demoPayer || holdings.network !== "live") {
                  throw new Error("Sera could not verify the payment. Reopen checkout.");
                }
                return verifyDemoFunding({
                  payer: demoPayer, currentPayer: () => livePayer.current,
                  refetch: holdings.refetch, supportsRawSigning: !!session.supportsRawSigning,
                  expiresAt: req.expiresAt, payCoin: selectedCoin, payAmount: normalizeDecimalAmountText(payAmount),
                  receiveCoin: req.receiveCoin,
                  receiveAmount: fundingReceiveAmount,
                  refreshMenu: req.orderItems?.length ? async signal =>
                    (await totalOrderItemsInCoin(req.orderItems!, req.receiveCoin, receiveToken, chainId, signal)).amount : undefined,
                });
              }}
              disabled={registryLoading || !!registryError || rateLoading || unifiedLoading || !!amountError || !selectedCoinSupported ||
                !ready || !authenticated || activeWalletAddress !== demoPayer || holdings.hasWalletAccess !== true ||
                !!rateError || !!directAmountError || directLimit || checkingConversion || checkingLink || needsWalletAccess || !getWalletProvider || linkStatus !== "open" || !!conversionReview || !!changedRate}
              onOpenChange={onFundingChange}
              onRefresh={() => {
                if (linkEnd(req)) return;
                void holdings.refetch();
                if (hasOrderItems) setRateRefreshKey(value => value + 1);
                else if (req.amount && selectedCoin) void fetchRate(req.receiveCoin, selectedCoin.symbol, req.amount, chainId);
              }}
            />}
            <button
              onClick={handlePay}
              className="serapay-action-primary serapay-shine-button"
              disabled={!canPay}
              style={{
                width: "100%", height: 54, borderRadius: 14, border: "none",
                background: canPay ? "linear-gradient(135deg, #4ECE9A, #3AB882)" : "rgba(0,0,0,0.08)",
                color: canPay ? "#fff" : "rgba(60,60,67,0.3)",
                fontSize: 15, fontWeight: 700,
                cursor: canPay ? "pointer" : "not-allowed",
              }}
            >
              {rateLoading ? t.calculating : needsWalletAccess ? "Enable wallet access to pay" : insufficientDirectBalance ? `Insufficient ${selectedCoin?.symbol} balance` : requiresSeraSwap ? "Review conversion" : t.confirmAndPay}
            </button>
            {hasOrderItems ? (
              <button type="button" onClick={() => setShowLeaveCheckout(true)} className="serapay-back-link" style={{ display: "block", width: "100%", marginTop: 12, textAlign: "center", color: "rgba(60,60,67,0.46)", fontSize: 13, fontWeight: 700, textDecoration: "none", background: "none", border: "none", cursor: "pointer" }}>
                Back to order
              </button>
            ) : null}
          </div>
        )}

        {/* Paying */}
        {phase === "paying" && conversionReview && (
          <ConversionReviewCard key={conversionReview.expiresAt} review={conversionReview} />
        )}
        {phase === "paying" && !conversionReview && (
          <div style={{ background: "#fff", borderRadius: 20, padding: "40px 24px", boxShadow: "0 1px 8px rgba(0,0,0,0.07)", textAlign: "center" }}>
            <div style={{ display: "flex", justifyContent: "center", marginBottom: 20 }}><Spinner size={48} /></div>
            <h3 style={{ fontSize: 17, fontWeight: 700, color: "#1C1C1E", margin: "0 0 8px" }}>
              {checkingConversion ? t.checkingConversion : requiresSeraSwap ? "Processing conversion" : "Waiting for payment approval"}
            </h3>
            <p style={{ fontSize: 13, color: "rgba(60,60,67,0.5)", margin: 0 }}>
              {checkingConversion ? t.checkingConversionDesc : txError || (requiresSeraSwap ? "Follow any requests in your wallet. Sera will report the order status." : "Review the transfer in your wallet.")}
            </p>
            {statusIssue && <p role="status" className="mt-3 text-sm text-amber-800">{statusIssue}</p>}
            {checkingConversion && txId && (
              <a href={`/pay/demo/receipt/${encodeURIComponent(txId)}`} target="_blank" rel="noopener noreferrer" className="mt-3 inline-block text-sm font-semibold text-[#00795C] underline">
                {t.viewPaymentStatus}
              </a>
            )}
          </div>
        )}
      </div>

      {showCoinSheet && (
        <CoinSheet
          holdings={holdings}
          onClose={() => setShowCoinSheet(false)}
          onSelect={(coin) => {
            setSelectedCoin(coin);
            setRegistryError("");
            setTxError("");
          }}
          selectedSymbol={selectedCoin?.symbol}
          receiveCoin={req?.receiveCoin}
          supportedCoins={fixedAboveDirectLimit ? supportedCoins.filter(coin => coin.symbol !== req?.receiveCoin) : supportedCoins}
          searchPlaceholder={t.searchCoins}
          settlesViaSwap={requiresSeraSwap}
        />
      )}

      {changedRate && changedRate.coin === selectedCoin?.symbol && (
        <RateChangedModal
          oldAmount={changedRate.previous}
          newAmount={changedRate.current}
          coin={changedRate.coin}
          onAccept={async () => {
            setChangedRate(null);
            if (rateExpiry && Date.now() < rateExpiry) await executePay(changedRate.quotedInput);
            else await handlePay();
          }}
          onCancel={() => {
            setChangedRate(null);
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
