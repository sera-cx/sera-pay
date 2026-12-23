import { formatDecimalAmount } from "./decimalInput";

// Reconcile Sera's existing transaction before reusing or retiring an
// unsigned quote. A lost status response cannot authorize a replacement.
export function checkoutAttemptStatus(
  record: { txId?: string; status?: string; fromAddress?: string; toAddress?: string;
    coin?: string; chainId?: number; amount?: string; txHash?: string } | null,
  expected: { id: string; payer: string; recipient: string; chainId: number; receiveCoin: string },
) {
  if (!record || record.txId !== expected.id || record.chainId !== expected.chainId ||
      record.fromAddress?.toLowerCase() !== expected.payer.toLowerCase() ||
      record.toAddress?.toLowerCase() !== expected.recipient.toLowerCase() ||
      record.coin !== expected.receiveCoin) return null;
  const amount = typeof record.amount === "string" && /^\d+(?:\.\d+)?$/.test(record.amount) ? record.amount : null;
  switch (record.status) {
    case "failed": case "canceled": return { next: "clear" } as const;
    case "pending": return { next: "refresh" } as const;
    case "received": case "confirming": case "confirmed":
      return { next: "watch", status: record.status, amount, hash: record.txHash } as const;
    default: return null;
  }
}

export function originalSwapInput(key: string) {
  const input = key.split(":").at(-2);
  return input && /^\d+(?:\.\d+)?$/.test(input) ? input : undefined;
}

export function orderReceiveTarget(pay: string, minimum: string, receive: string, direct: boolean) {
  const paid = Number(pay);
  const base = Number(minimum);
  const output = Number(receive);
  if (!Number.isFinite(paid) || !Number.isFinite(base) || !Number.isFinite(output) ||
      paid < base || base <= 0 || output <= 0) throw new Error("Sera order total changed. Refresh checkout.");
  if (direct) return pay;
  return paid > base ? formatDecimalAmount((paid / base) * output) || receive : receive;
}
