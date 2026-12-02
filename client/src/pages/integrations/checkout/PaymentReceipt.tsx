import { useRef, useState, type ReactNode } from "react";
import { Download, ExternalLink } from "lucide-react";
import { Button } from "@/components/ui/button";
import { SeraLogo } from "@/components/SeraPayHeader";
import { ReceiptMerchantLogo } from "@/components/ReceiptMerchantLogo";
import { paymentNetworkLabel, transactionExplorerUrl } from "./receipt-network";
import type { PaymentRequest } from "./payment";
export { hasReceiptDetails } from "@shared/receipt-details";

export type ReceiptTransaction = {
  txId: string;
  status: string;
  verified: boolean;
  confirmationAvailable?: boolean;
  payCoin?: string;
  payAmount?: string;
  txHash: string | null;
  coin: string;
  amount: string;
  toAddress: string;
  fromAddress: string | null;
  createdAt: string;
  chainId?: number;
  merchantName?: string | null;
  merchantLogo?: string | null;
  merchantDescription?: string | null;
};

function shortAddress(address?: string | null) {
  if (!address) return "-";
  return `${address.slice(0, 6)}...${address.slice(-4)}`;
}

export function PaymentReceipt({ tx, checkout, heading, children }: {
  tx: ReceiptTransaction;
  checkout?: Pick<PaymentRequest, "menuName" | "orderItems" | "receiveCoin" | "amount"> | null;
  heading?: string;
  children?: ReactNode;
}) {
  const receiptRef = useRef<HTMLDivElement>(null);
  const exportInProgress = useRef(false);
  const [exporting, setExporting] = useState(false);
  const [exportError, setExportError] = useState("");

  const downloadPdf = async () => {
    const receipt = receiptRef.current;
    if (!receipt || exportInProgress.current || tx.status !== "confirmed" || tx.verified !== true) return;
    exportInProgress.current = true;
    setExporting(true);
    setExportError("");
    try {
      const { createReceiptPdf } = await import("./receipt-pdf");
      const pdf = await createReceiptPdf(receipt);
      if (receiptRef.current === receipt) await pdf.save(`serapay-receipt-${tx.txId.slice(0, 8)}.pdf`, { returnPromise: true });
    } catch {
      if (receiptRef.current === receipt) setExportError("The PDF could not be downloaded. Try again.");
    } finally {
      exportInProgress.current = false;
      setExporting(false);
    }
  };

  const date = new Date(tx.createdAt);
  const invoiceId = `SP-${date.toISOString().slice(0, 10).replace(/-/g, "")}-${tx.txId.slice(0, 6).toUpperCase()}`;
  const dateStr = date.toLocaleDateString("en-US", { year: "numeric", month: "long", day: "numeric", timeZone: "UTC" });
  const timeStr = date.toLocaleTimeString("en-US", { hour: "2-digit", minute: "2-digit", second: "2-digit", timeZone: "UTC", timeZoneName: "short" });
  const explorer = transactionExplorerUrl(tx.chainId, tx.txHash);
  const merchantName = tx.merchantName?.trim();

  return (
    <div className="min-h-screen bg-[#F2FAF6] px-4 py-10">
      <div className="mx-auto w-full max-w-sm space-y-5">
        <div className="flex justify-center">
          <SeraLogo size={36} />
        </div>

        {heading && <p role="status" className="text-center text-xl font-bold text-[#0A1F1A]">{heading}</p>}
        <div ref={receiptRef} className="overflow-hidden rounded-lg border border-gray-200 bg-white shadow-[0_2px_16px_rgba(10,31,26,0.08)]">
          <div className="bg-[#00D1A0] py-3 text-center text-[11px] font-bold uppercase tracking-[0.18em] text-white">
            SeraPay - Payment Receipt
          </div>
          <div className="px-5 py-4 text-center">
            {(merchantName || tx.merchantLogo) && <ReceiptMerchantLogo name={merchantName} logo={tx.merchantLogo} />}
            <h1 className="wrap-anywhere text-base font-bold text-[#0A1F1A]">{merchantName || shortAddress(tx.toAddress)}</h1>
            {tx.merchantDescription ? <p className="mt-1 wrap-anywhere text-xs text-gray-500">{tx.merchantDescription}</p> : null}
            {merchantName && <p className="mt-1 font-mono text-[10px] text-gray-400">Wallet: {shortAddress(tx.toAddress)}</p>}
          </div>

          <div className="mx-4 border-t border-dashed border-gray-300" />
          <div className="px-5 py-3 text-center">
            <p className="text-[10px] font-bold uppercase tracking-[0.14em] text-gray-400">Invoice {invoiceId}</p>
            <p className="mt-1 text-xs text-gray-700">{dateStr}</p>
            <p className="mt-0.5 text-[11px] text-gray-500">{timeStr}</p>
          </div>

          <div className="mx-4 border-t border-gray-200" />
          <div className="mx-4 my-3 rounded border border-[#00795C] bg-[#F0FAF6] px-3 py-2">
            <p className="mb-2 text-[11px] font-bold text-[#00795C]">Payment Summary</p>
            <div className="space-y-1.5 text-xs">
              <div className="flex justify-between gap-3"><span className="text-gray-600">Customer Paid:</span><strong>{tx.payAmount ?? tx.amount} {tx.payCoin ?? tx.coin}</strong></div>
              <div className="flex justify-between gap-3"><span className="text-gray-600">Merchant Receives:</span><strong>{tx.amount} {tx.coin}</strong></div>
            </div>
          </div>

          {checkout?.orderItems?.length ? (
            <section aria-label="Menu on this checkout link" className="space-y-2 px-5 py-3 text-xs text-gray-700">
              <h2 className="wrap-anywhere font-bold text-[#00795C]">{checkout.menuName || "Menu"} · Checkout items</h2>
              <ul className="space-y-1">
                {checkout.orderItems.map((item, i) => (
                  <li key={i} className="flex justify-between gap-3">
                    <span className="min-w-0 wrap-anywhere">{item.q} × {item.n}</span>
                    <span className="shrink-0">{item.p} {item.c || checkout.receiveCoin} each</span>
                  </li>
                ))}
              </ul>
              {checkout.amount && <p className="font-semibold">Menu total · {checkout.amount} {checkout.receiveCoin}</p>}
            </section>
          ) : null}
          <p className="px-5 text-center text-[10px] text-gray-400">Network: {paymentNetworkLabel(tx.chainId)} - Self-custody settlement</p>

          {tx.txHash ? (
            <div className="px-4 py-3">
              <p className="mb-1 text-[10px] font-bold text-gray-400">Transaction Hash</p>
              <p className="break-all font-mono text-[9px] leading-relaxed text-gray-700">{tx.txHash}</p>
              {explorer && <a href={explorer} target="_blank" rel="noreferrer" className="mt-2 flex items-center justify-end gap-1 text-[11px] font-bold text-[#00A37D]">
                View on Explorer <ExternalLink className="h-3 w-3" />
              </a>}
            </div>
          ) : null}

          <div className="mx-4 border-t border-dashed border-gray-300" />
          <div className="px-5 py-4 text-center">
            <p className="text-xs text-gray-700">Thank you for your purchase!</p>
            <p className="mt-1 text-xs font-bold text-[#00795C]">Powered by SeraPay · Sera Protocol</p>
          </div>
        </div>

        <Button onClick={downloadPdf} disabled={exporting} aria-busy={exporting} className="serapay-green-button h-12 w-full bg-gradient-to-r from-[#00D1A0] to-[#00B88A] text-white">
          <Download className="h-4 w-4" />
          {exporting ? "Preparing receipt…" : "Download Receipt as PDF"}
        </Button>
        {exportError && <p role="alert" className="text-center text-sm text-red-700">{exportError}</p>}
        {children}
      </div>
    </div>
  );
}
