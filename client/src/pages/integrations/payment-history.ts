import { z } from "zod";
import { evmAddressSchema } from "@shared/demo/gateway";
import type { WidgetNetwork } from "@shared/integration-widget";
import { merchantPaymentPageSchema, merchantPaymentPageSize, type merchantPaymentSchema } from "@shared/merchant-payment-history";
import { HistoryReadError, type HistoryRow } from "./transaction-history-types";

const transferSchema = z.object({
  hash: z.string().regex(/^0x[0-9a-fA-F]{64}$/).transform(s => s.toLowerCase()),
  receiver: evmAddressSchema,
  token: evmAddressSchema.optional(),
  amount: z.string().max(320).regex(/^\d+(?:\.\d+)? [^\s\u0000-\u001f]{1,32}$/),
  accepted: z.boolean(),
  attemptId: z.string().uuid().optional(),
  at: z.string().datetime().nullable().default(null),
});
export type BrowserTransfer = z.infer<typeof transferSchema>;
type Transfer = BrowserTransfer;
const transferLimit = 100;
export const transferHistoryPrefix = (network: WidgetNetwork, owner: string) =>
  `sera:transfer-history:${network}:${owner.toLowerCase()}:`;

function parseTransfer(raw: string | null) {
  try {
    const value = transferSchema.safeParse(JSON.parse(raw ?? "null"));
    return value.success ? value.data : null;
  } catch {
    return null;
  }
}

function storageFor(kind: "localStorage" | "sessionStorage") {
  try { return window[kind]; } catch { return undefined; }
}

function guardKeys(store: Storage, network: WidgetNetwork, owner: string) {
  const canonical = `sera:submitted-transfer:${network}:${owner.toLowerCase()}`;
  const keys = [canonical];
  for (let i = 0; i < store.length; i++) {
    const key = store.key(i);
    if (key && key !== canonical && key.toLowerCase() === canonical) keys.push(key);
  }
  return keys;
}

export function readTransferGuard(network: WidgetNetwork, owner: string) {
  let current: Transfer | null = null;
  for (const kind of ["sessionStorage", "localStorage"] as const) {
    try {
      const store = storageFor(kind);
      if (!store) continue;
      for (const key of guardKeys(store, network, owner)) {
        const row = parseTransfer(store.getItem(key));
        if (!current && row) current = row;
        else if (current && row?.hash === current.hash && row.accepted) current.accepted = true;
      }
    } catch { /* Continue to the other store when access has been disabled. */ }
  }
  return current;
}

export function saveTransferGuard(network: WidgetNetwork, owner: string, transfer: Transfer) {
  const key = `sera:submitted-transfer:${network}:${owner.toLowerCase()}`;
  for (const kind of ["sessionStorage", "localStorage"] as const) {
    try {
      const store = storageFor(kind);
      if (!store) continue;
      store.setItem(key, JSON.stringify(transferSchema.parse(transfer)));
      return true;
    } catch { /* Use browser storage when tab storage is unavailable. */ }
  }
  return false;
}

export function clearTransferGuard(network: WidgetNetwork, owner: string) {
  for (const kind of ["sessionStorage", "localStorage"] as const) {
    try {
      const store = storageFor(kind);
      if (store) for (const key of guardKeys(store, network, owner)) {
        const old = parseTransfer(store.getItem(key));
        if (old) rememberTransfer(network, owner, old, old.at);
        store.removeItem(key);
      }
    } catch { /* A remaining recovery record will be available when storage is enabled. */ }
  }
}

// A rejected retry may have the same signed hash as an earlier unresolved attempt.
export function discardRejectedTransfer(network: WidgetNetwork, owner: string, hash: string, attemptId: string) {
  const historyKey = transferHistoryPrefix(network, owner) + hash;
  for (const kind of ["sessionStorage", "localStorage"] as const) {
    try {
      const store = storageFor(kind);
      if (!store) continue;
      for (const key of [...guardKeys(store, network, owner), historyKey]) {
        const row = parseTransfer(store.getItem(key));
        if (row?.hash === hash && row.attemptId === attemptId && !row.accepted) store.removeItem(key);
      }
    } catch { /* Recover from the remaining store when access returns. */ }
  }
}

function transferEntries(store: Storage, prefix: string) {
  const entries: Transfer[] = [];
  for (let i = 0; i < store.length; i++) {
    const key = store.key(i);
    if (!key?.startsWith(prefix)) continue;
    const record = parseTransfer(store.getItem(key));
    if (record && key === prefix + record.hash) entries.push(record);
  }
  return entries.sort((a, b) => (b.at ?? "").localeCompare(a.at ?? "") || b.hash.localeCompare(a.hash));
}

export function rememberTransfer(network: WidgetNetwork, owner: string, transfer: Omit<Transfer, "at">, at: string | null) {
  if (!evmAddressSchema.safeParse(owner).success) return;
  const parsed = transferSchema.safeParse({ ...transfer, at });
  if (!parsed.success) return;
  const prefix = transferHistoryPrefix(network, owner);
  const key = prefix + parsed.data.hash;
  // Separate entries let concurrent transfers from different tabs coexist.
  for (const kind of ["localStorage", "sessionStorage"] as const) {
    try {
      const store = storageFor(kind);
      if (!store) continue;
      const existing = parseTransfer(store.getItem(key));
      if (existing && !transfer.accepted) return;
      store.setItem(key, JSON.stringify({ ...parsed.data, at: existing?.at ?? at }));
      const overflow = transferEntries(store, prefix).slice(transferLimit);
      for (const row of overflow) store.removeItem(prefix + row.hash);
      return;
    } catch { /* Try tab storage when browser storage is unavailable. */ }
  }
}

function addressLabel(address: string) {
  return address.slice(0, 6) + "…" + address.slice(-4);
}

function transferPage(network: WidgetNetwork, owner: string, offset: number) {
  const prefix = transferHistoryPrefix(network, owner);
  const results = new Map<string, Transfer>();
  function merge(row: Transfer | null) {
    if (!row) return;
    const old = results.get(row.hash);
    results.set(row.hash, { ...row, accepted: row.accepted || Boolean(old?.accepted), at: old?.at ?? row.at });
  }
  let readable = false;
  for (const kind of ["localStorage", "sessionStorage"] as const) {
    const store = storageFor(kind);
    if (!store) continue;
    try {
      for (const entry of transferEntries(store, prefix)) merge(entry);
      for (const key of guardKeys(store, network, owner)) merge(parseTransfer(store.getItem(key)));
      readable = true;
    } catch { /* The other store may still contain this wallet's history. */ }
  }
  if (!readable) throw new HistoryReadError("Browser storage is unavailable for transfer history.");
  const entries = [...results.values()].sort((a, b) => (b.at ?? "").localeCompare(a.at ?? "") || b.hash.localeCompare(a.hash)).slice(0, transferLimit);
  const rows: HistoryRow[] = entries.slice(offset, offset + merchantPaymentPageSize).map(row => ({
    id: row.hash, at: row.at, title: addressLabel(row.receiver), detail: row.receiver,
    amount: row.amount, amountDetail: row.token ? "Token " + addressLabel(row.token) : undefined,
    status: row.accepted ? "Submitted" : "Submission unconfirmed",
    tone: row.accepted ? "neutral" : "pending", txHash: row.hash,
  }));
  const end = offset + rows.length;
  return { rows, nextOffset: end < entries.length ? end : null };
}

const statusLabels = {
  awaiting: ["Awaiting payment", "neutral"], submitted: ["Submitted", "neutral"],
  confirming: ["Confirming", "pending"], unconfirmed: ["Unconfirmed", "pending"],
  received: ["Received", "success"], canceled: ["Canceled", "neutral"], failed: ["Failed", "danger"],
} as const;

export function merchantPaymentRow(row: z.infer<typeof merchantPaymentSchema>): HistoryRow {
  const [status, tone] = statusLabels[row.status];
  return {
    id: row.id, at: row.at, title: row.reference ?? (row.payer ? addressLabel(row.payer) : "Payment request"),
    qrRequestId: row.qrRequestId ?? undefined, detail: row.payer ?? undefined, amount: row.received ?? row.requested,
    amountDetail: row.received ? (row.paid ? "Payer spent " + row.paid : "Received") : "Requested",
    ...(row.received && row.received !== row.requested ? { terms: ["Requested " + row.requested, "Received " + row.received] } : {}),
    status, tone, txHash: row.hash ?? undefined, receiptId: row.status === "received" && row.receiptAvailable && row.received ? row.id : undefined,
  };
}

export async function loadPaymentHistory({ flow, network, owner, offset, getAccessToken, signal }: {
  flow: "transfer" | "accept"; network: WidgetNetwork; owner: string; offset: number;
  getAccessToken?: () => Promise<string | null>; signal: AbortSignal;
}): Promise<{ rows: HistoryRow[]; nextOffset: number | null }> {
  signal.throwIfAborted();
  if (!evmAddressSchema.safeParse(owner).success || !Number.isSafeInteger(offset) || offset < 0) throw new Error("Invalid history request.");
  if (flow === "transfer") return transferPage(network, owner, offset);
  const bearer = await getAccessToken?.();
  signal.throwIfAborted();
  if (!bearer) throw new HistoryReadError("Sign in again to see payments.");
  const query = new URLSearchParams({ owner_address: owner.toLowerCase(), offset: String(offset) });
  const response = await fetch(`/api/integration-demo/${network}/payment-history?${query}`, {
    headers: { Authorization: "Bearer " + bearer }, credentials: "same-origin", cache: "no-store", signal,
  });
  if (response.status === 401 || response.status === 403) throw new HistoryReadError("Sign in again to see payments for this wallet.");
  if (!response.ok) throw new HistoryReadError("Payment history could not be loaded. Try again.");
  const checked = merchantPaymentPageSchema.safeParse(await response.json());
  if (!checked.success || checked.data.owner.toLowerCase() !== owner.toLowerCase() ||
      checked.data.chainId !== (network === "sepolia" ? 11155111 : 1) ||
      (checked.data.nextOffset !== null && checked.data.nextOffset <= offset)) {
    throw new HistoryReadError("Payment history could not be verified. Try again.");
  }
  return { rows: checked.data.payments.map(merchantPaymentRow), nextOffset: checked.data.nextOffset };
}
