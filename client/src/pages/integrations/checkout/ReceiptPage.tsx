import { useEffect, useState } from "react";
import { useParams } from "wouter";
import { hasReceiptDetails, PaymentReceipt, type ReceiptTransaction } from "./PaymentReceipt";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { transactionExplorerUrl } from "./receipt-network";

class ReceiptStatusError extends Error {}

export default function ReceiptPage() {
  const { txId } = useParams<{ txId: string }>();
  const [tx, setTx] = useState<ReceiptTransaction | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [refresh, setRefresh] = useState(0);
  useEffect(() => {
    if (!txId) {
      setError("Check the receipt link and open it again.");
      setLoading(false);
      return;
    }
    const controller = new AbortController();
    setLoading(true);
    setTx(null);
    setError("");
    fetch(`/api/integration-demo/payment/status/${encodeURIComponent(txId)}`, { signal: controller.signal, cache: "no-store" })
      .then(r => {
        if (r.status === 404) throw new ReceiptStatusError("Payment not found. Check the receipt link.");
        if (r.status === 429) throw new ReceiptStatusError("Too many status checks. Wait a moment and try again.");
        if (!r.ok) throw new ReceiptStatusError("Payment status is temporarily unavailable. Try again.");
        return r.json();
      })
      .then(data => {
        if (data?.txId !== txId || typeof data.status !== "string") throw new ReceiptStatusError("Payment details could not be verified. Check the receipt link.");
        if (data.status === "confirmed" && data.verified === true && !hasReceiptDetails(data)) {
          throw new ReceiptStatusError("Payment receipt details are incomplete. Check again shortly.");
        }
        if (!controller.signal.aborted) setTx(data);
      })
      .catch((failure: unknown) => {
        if (!controller.signal.aborted) {
          setError(failure instanceof ReceiptStatusError
            ? failure.message : "Payment status is temporarily unavailable. Try again.");
        }
      })
      .finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [txId, refresh]);

  if (loading || (tx && tx.txId !== txId && !error)) {
    return (
      <main className="min-h-screen bg-[#F2FAF6] px-4 py-10">
        <div role="status" aria-label="Checking receipt" className="mx-auto max-w-sm space-y-4 rounded-2xl bg-white p-5">
          <Skeleton className="mx-auto size-12 rounded-full" />
          <Skeleton className="mx-auto h-4 w-32" />
          <div className="space-y-3 border-y border-dashed py-5">
            <Skeleton className="h-4 w-full" /><Skeleton className="h-4 w-2/3" />
          </div>
          <Skeleton className="h-9 w-full" />
        </div>
      </main>
    );
  }

  if (error || !tx) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-[#F2FAF6] px-4">
        <div className="w-full max-w-sm rounded-2xl bg-white p-6 text-center shadow-sm">
          <p role="alert" className="text-sm text-gray-500">{error || "Receipt not found"}</p>
          {txId && <Button variant="outline" className="mt-3" onClick={() => setRefresh(value => value + 1)}>Check again</Button>}
        </div>
      </div>
    );
  }

  if (tx.status !== "confirmed" || tx.verified !== true) {
    const ended = tx.status === "failed" || tx.status === "canceled";
    const direct = tx.confirmationAvailable === false;
    let title = "Payment unconfirmed";
    let detail = "A receipt will be available once Sera confirms settlement.";
    if (ended) {
      title = tx.status === "failed" ? "Payment failed" : "Payment canceled";
      detail = "Ask the merchant for a new payment link if you still need to pay.";
    } else if (direct) {
      title = tx.txHash ? "Direct transfer unconfirmed" : "Awaiting payment";
      detail = "Check the receiving wallet for the expected token and amount on the payment network.";
    } else if (tx.status === "confirming" || tx.status === "received") {
      title = "Payment settlement pending";
    }
    const explorer = transactionExplorerUrl(tx.chainId, tx.txHash);
    return (
      <main className="flex min-h-screen items-center justify-center bg-[#F2FAF6] px-4">
        <div className="w-full max-w-sm space-y-3 rounded-2xl bg-white p-6 text-center shadow-sm">
          <h1 className="text-lg font-bold text-[#0A1F1A]">{title}</h1>
          <p className="text-sm text-gray-600">{detail}</p>
          {tx.txHash && <p className="break-all font-mono text-xs text-gray-500">{tx.txHash}</p>}
          {explorer && <a href={explorer} target="_blank" rel="noreferrer" className="block text-sm font-medium text-[#00795C]">View transaction</a>}
          {!ended && !direct && <Button variant="outline" onClick={() => setRefresh(value => value + 1)}>Check status</Button>}
        </div>
      </main>
    );
  }

  return <PaymentReceipt key={tx.txId} tx={tx} />;
}
