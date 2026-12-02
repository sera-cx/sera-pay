import React, { useState } from "react";
import { useLogin, usePrivy } from "@privy-io/react-auth";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useParams } from "wouter";
import { paymentNetworkLabel, shortenAddress, transactionExplorerUrl } from "./receipt-network";
import { getOwnedWalletSelection } from "@/lib/owned-wallet";
import { clearSeraWalletSession } from "@/lib/sera-wallet-access";

type Payment = {
  id: string;
  txHash: string | null;
  payCoin: string;
  payAmount: string | null;
  hasSettledPayAmount: boolean;
  conversion: boolean;
  status: "pending" | "confirming" | "confirmed" | "failed" | "canceled" | "unverified";
  verified: boolean;
  merchantName: string;
  toAddress: string;
  memo: string | null;
  chainId: number | null;
  createdAt: number;
};

function paymentStatus(payment: Payment) {
  if (payment.status === "confirmed" && payment.verified) return "Confirmed";
  if (payment.status === "failed") return "Failed";
  if (payment.status === "canceled") return "Canceled";
  if (payment.status === "pending") return "Awaiting payment";
  if (payment.status === "confirming" && payment.conversion) return "Confirming conversion";
  if (payment.txHash) return "Submitted · delivery unverified";
  if (payment.status === "confirming") return "Submission unconfirmed";
  return "Unverified";
}

const card = "rounded-2xl bg-white p-5 shadow-sm";
const button = "mt-4 rounded-xl border border-emerald-800/20 px-4 py-2 text-sm font-semibold text-emerald-800";

function HistorySkeleton() {
  return <div role="status" aria-label="Loading payment history" className={card}>
    {[0, 1, 2].map(i => <div key={i} aria-hidden="true" className="my-3 h-9 animate-pulse rounded-lg bg-slate-100" />)}
  </div>;
}

export default function PayerHistoryPage() {
  const { address: rawAddress } = useParams<{ address: string }>();
  const address = rawAddress?.toLowerCase() ?? "";
  const valid = /^0x[0-9a-f]{40}$/.test(address) && !/^0x0{40}$/.test(address);
  const { user, ready, authenticated, getAccessToken, logout } = usePrivy();
  const queryClient = useQueryClient();
  const [authError, setAuthError] = useState("");
  const [switching, setSwitching] = useState(false);
  const [copied, setCopied] = useState("");
  const { login } = useLogin({
    onComplete: () => setAuthError(""),
    onError: code => { if (code !== "exited_auth_flow") setAuthError("Sign-in failed. Try again."); },
  });
  // Reading history needs a linked Ethereum address, including an offline wallet.
  const ownsAddress = getOwnedWalletSelection(user, []).choices.some(wallet => wallet.address === address);
  const canRead = valid && ready && authenticated && Boolean(user?.id) && ownsAddress && !switching;
  const history = useQuery({
    queryKey: ["demo-payer-history", canRead ? user?.id : null, address],
    enabled: canRead, gcTime: 0, retry: false,
    queryFn: async ({ signal }) => {
      for (let attempt = 0; attempt < 2; attempt++) {
        const token = await getAccessToken();
        if (!token) break;
        const response = await fetch(`/api/integration-demo/payer/history?address=${address}`, {
          headers: { Authorization: `Bearer ${token}` }, cache: "no-store", credentials: "omit", signal,
        });
        if (response.status === 401) continue;
        if (response.status === 403) return { state: "wrong-wallet" } as const;
        if (!response.ok) throw new Error("Payment history is temporarily unavailable.");
        const payments: unknown = await response.json();
        if (!Array.isArray(payments)) throw new Error("Payment history is temporarily unavailable.");
        return { state: "ready", payments: payments as Payment[] } as const;
      }
      return { state: "expired" } as const;
    },
  });

  async function changeAccount() {
    setSwitching(true);
    setAuthError("");
    try {
      await queryClient.cancelQueries({ queryKey: ["demo-payer-history"] });
      queryClient.removeQueries({ queryKey: ["demo-payer-history"] });
      void clearSeraWalletSession().catch(() => undefined);
      await logout();
    } catch {
      setAuthError("Could not switch accounts. Try again.");
    } finally {
      setSwitching(false);
    }
  }

  async function copy(value: string) {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(value);
    } catch {
      setCopied("");
    }
  }

  let content;
  if (!valid) {
    content = <p className={card}>Invalid wallet address.</p>;
  } else if (!ready || switching) {
    content = <HistorySkeleton />;
  } else if (!authenticated) {
    content = <section className={card}><h2 className="font-semibold">Sign in to view your payments</h2>
      <p className="mt-1 text-sm text-slate-600">Use the wallet or social account linked to this address.</p>
      <button className={button} onClick={() => { setAuthError(""); login(); }}>Sign in</button></section>;
  } else if (!canRead || history.data?.state === "wrong-wallet" || history.data?.state === "expired") {
    content = <section className={card}><p>{history.data?.state === "expired" ? "Your session expired. Sign in again to view your payments." : "This address is not linked to your current account. Switch to its linked account to view payments."}</p>
      <button className={button} onClick={changeAccount}>Switch account</button></section>;
  } else if (history.isError) {
    content = <section className={card} role="alert"><p>Payment history is temporarily unavailable.</p>
      <button className={button} onClick={() => void history.refetch()} disabled={history.isFetching}>Try again</button></section>;
  } else if (history.data?.state !== "ready") {
    content = <HistorySkeleton />;
  } else if (!history.data.payments.length) {
    content = <section className={card}><h2 className="font-semibold">No payments yet</h2><p className="mt-1 text-sm text-slate-600">SeraPay payments from this wallet will appear here.</p></section>;
  } else {
    const payments = history.data.payments;
    const confirmed = payments.filter(p => p.status === "confirmed" && p.verified).length;
    content = <section aria-label="Recent payments">
      <p className="mb-3 text-sm text-slate-600">{payments.length} recent {payments.length === 1 ? "payment" : "payments"} · {confirmed} confirmed</p>
      <ul className="space-y-3">{payments.map(payment => {
        const explorer = transactionExplorerUrl(payment.chainId, payment.txHash);
        const status = paymentStatus(payment);
        const amount = payment.payAmount?.replace(/(\.\d*?[1-9])0+$|\.0+$/, "$1");
        const amountLabel = status === "Confirmed" && (payment.hasSettledPayAmount || !payment.conversion)
          ? "Paid" : payment.conversion ? "Quoted" : "Requested";
        return <li key={payment.id} className={card}>
          <div className="flex flex-wrap justify-between gap-2">
            <div><h3 className="font-semibold">{payment.merchantName || shortenAddress(payment.toAddress)}</h3>
              <p className="text-xs text-slate-600">{payment.merchantName && `${shortenAddress(payment.toAddress)} · `}{paymentNetworkLabel(payment.chainId)}</p></div>
            <p className="text-sm font-semibold">{amount ? `${amountLabel} ${amount} ${payment.payCoin}` : "Payer amount unavailable"}</p>
          </div>
          <p className={`mt-3 text-sm font-medium ${status === "Confirmed" ? "text-emerald-700" : "text-slate-700"}`}>{status}</p>
          <time className="text-xs text-slate-600" dateTime={new Date(payment.createdAt).toISOString()}>{new Date(payment.createdAt).toLocaleString()}</time>
          {payment.memo && <p className="mt-2 break-words text-sm text-slate-700">{payment.memo}</p>}
          <div className="mt-2 flex flex-wrap gap-4 text-sm font-medium text-emerald-800">
            {status === "Confirmed" && <Link href={`/pay/demo/receipt/${encodeURIComponent(payment.id)}`}>View receipt</Link>}
            {explorer && <a href={explorer} target="_blank" rel="noreferrer">View transaction ↗</a>}
            {payment.txHash && <button onClick={() => void copy(payment.txHash!)}>{copied === payment.txHash ? "Copied" : "Copy hash"}</button>}
          </div>
        </li>;
      })}</ul></section>;
  }

  return <main className="min-h-dvh bg-[#F2F2F7] text-[#142e25]">
    <header className="border-b border-black/5 bg-white"><div className="mx-auto flex max-w-xl items-center gap-3 px-4 py-3">
      <Link href="/" aria-label="SeraPay home"><img src="/icon-512.png" alt="" className="h-7 w-7" /></Link>
      <h1 className="text-base font-semibold">Payment history</h1></div></header>
    <div className="mx-auto max-w-xl space-y-4 px-4 py-6">
      {valid && <div className={card}><p className="text-xs font-semibold text-slate-600">Payer wallet</p>
        <div className="mt-1 flex items-center gap-3"><p className="min-w-0 flex-1 break-all font-mono text-sm">{address}</p>
        <button className="text-xs font-semibold text-emerald-800" onClick={() => void copy(address)}>{copied === address ? "Copied" : "Copy address"}</button></div></div>}
      {content}{authError && <p role="alert" className="text-sm text-red-700">{authError}</p>}
    </div>
  </main>;
}
