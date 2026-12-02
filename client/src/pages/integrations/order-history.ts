import { formatUnits } from "viem";
import { z } from "zod";
import type { WidgetNetwork } from "@shared/integration-widget";
import { balanceUnits } from "@shared/widget-balances";
import { orderProgressAmount } from "./set-rate-execution";
import { HistoryReadError, type HistoryRow } from "./transaction-history-types";
import type { WidgetToken } from "./widget-api";

export class OrderHistoryWalletAccessRequired extends Error {}

type HistoryToken = Pick<WidgetToken, "address" | "symbol" | "decimals">;
type OrderFlow = "swap" | "set-rate";
const pageSize = 10;
const address = z.string().regex(/^0x[0-9a-f]{40}$/i).transform(value => value.toLowerCase());
const count = z.number().int().nonnegative().safe();
const summary = z.object({
  status: z.string(), total_fill_count: count, settled_fill_count: count, pending_fill_count: count,
  failed_fill_count: count, reverted_fill_count: count,
  latest_tx_hash: z.string().nullish(),
});
const movement = z.object({ token_address: address, amount_raw: balanceUnits });
const order = z.object({
  trade_id: z.string().regex(/^[A-Za-z0-9_-]{1,100}$/),
  order_type: z.enum(["limit", "swap"]), owner_address: address, status: z.string(),
  from_token: address, to_token: address, base_token: address.optional(), quote_token: address.optional(),
  side: z.string().nullish(), price: orderProgressAmount.nullish(),
  created_at: z.string().optional(),
  from_amount: balanceUnits.nullish(),
  amount: orderProgressAmount.nullish(), filled_base_amount: orderProgressAmount.nullish(),
  remaining_amount: orderProgressAmount.nullish(),
  error_code: z.string().nullish(),
  settlement_summary: summary.nullish(),
  settlement_economics: z.object({
    perspective_order_id: z.string().nullish(),
    balance_debits: z.array(movement), balance_credits: z.array(movement),
  }).nullish(),
});
type Order = z.infer<typeof order>;
const pageSchema = z.object({ trades: z.array(order).max(pageSize), total: count });

function orderState(item: Order, allSettled: boolean): Pick<HistoryRow, "status" | "tone"> {
  const matched = Boolean(item.filled_base_amount && item.filled_base_amount !== "0");
  if (item.status === "settled") {
    if (allSettled) return { status: "Settled", tone: "success" };
    if (item.settlement_summary?.failed_fill_count || item.settlement_summary?.reverted_fill_count)
      return { status: "Closed with a failed fill", tone: "danger" };
    return { status: "Checking settlement", tone: "pending" };
  }
  if (item.status === "matched") return { status: "Matched · settling", tone: "pending" };
  if (item.status === "cancelled" || item.status === "canceled")
    return { status: matched ? "Remainder canceled" : "Canceled", tone: "neutral" };
  if (item.status === "expired") return { status: matched ? "Remainder expired" : "Expired", tone: "neutral" };
  if (item.status === "failed") {
    if (item.error_code === "TRANSIENT_SETTLEMENT_FAILURE") return { status: "Checking settlement", tone: "pending" };
    return { status: "Failed", tone: "danger" };
  }
  if (item.status === "pending") {
    if (matched)
      return { status: item.remaining_amount === "0" ? "Matched · settling" : "Partially filled", tone: "pending" };
    return { status: item.order_type === "limit" ? "Open" : "Submitted", tone: "pending" };
  }
  return { status: "Status unavailable", tone: "neutral" };
}

function netAmount(rows: z.infer<typeof movement>[], token: HistoryToken | undefined) {
  if (!token || !rows.length || rows.some(row => row.token_address !== token.address.toLowerCase())) return null;
  const raw = rows.reduce((sum, row) => sum + BigInt(row.amount_raw), 0n);
  return raw > 0n ? formatUnits(raw, token.decimals) : null;
}

export async function loadOrderHistory({ flow, network, owner, getAccessToken, offset, signal, tokens = [] }: {
  flow: OrderFlow;
  network: WidgetNetwork;
  owner: string;
  getAccessToken: () => Promise<string | null>;
  offset: number;
  signal: AbortSignal;
  tokens?: readonly HistoryToken[];
}): Promise<{ rows: HistoryRow[]; nextOffset: number | null }> {
  const wallet = address.parse(owner);
  const type = flow === "swap" ? "swap" : "limit";
  if (!Number.isSafeInteger(offset) || offset < 0) throw new HistoryReadError("Invalid history page.");
  const bearer = await getAccessToken();
  if (!bearer) throw new HistoryReadError("Log in again to view your history.");
  signal.throwIfAborted();
  const query = new URLSearchParams({ owner_address: wallet, type, limit: String(pageSize), offset: String(offset) });
  const response = await fetch(`/api/integration-demo/${network}/orders?${query}`, {
    headers: { Authorization: `Bearer ${bearer}` },
    credentials: "same-origin", cache: "no-store", signal: AbortSignal.any([signal, AbortSignal.timeout(15000)]),
  });
  const data = await response.json().catch(() => null);
  if (!response.ok) {
    if (response.status === 409 && data?.code === "CLOB_CREDENTIAL_REQUIRED")
      throw new OrderHistoryWalletAccessRequired("Enable wallet access to view your history on this network.");
    if (response.status === 401) throw new HistoryReadError("Log in again to view your history.");
    if (response.status === 403) throw new HistoryReadError("Select the wallet you signed in with to view its history.");
    if (response.status === 429) throw new HistoryReadError("Sera is busy. Try again shortly.");
    throw new HistoryReadError("History is temporarily unavailable. Try again.");
  }
  const page = pageSchema.safeParse(data);
  if (!page.success || page.data.trades.some(item => item.owner_address !== wallet || item.order_type !== type))
    throw new HistoryReadError("Sera could not verify this wallet’s history. Try again.");
  const { trades, total } = page.data;
  if ((trades.length && offset + trades.length > total) || (!trades.length && offset < total)
    || new Set(trades.map(item => item.trade_id)).size !== trades.length)
    throw new HistoryReadError("History changed while loading. Refresh and try again.");

  const byAddress = new Map(tokens.map(token => [token.address.toLowerCase(), token]));
  const symbols = new Set<string>(), duplicates = new Set<string>();
  for (const token of tokens) {
    const key = token.symbol.toUpperCase();
    if (symbols.has(key)) duplicates.add(key);
    symbols.add(key);
  }
  function label(contract: string) {
    const token = byAddress.get(contract);
    const short = contract.slice(0, 6) + "…" + contract.slice(-4);
    if (!token) return short;
    return duplicates.has(token.symbol.toUpperCase()) ? `${token.symbol} (${short})` : token.symbol;
  }
  const rows: HistoryRow[] = trades.map(item => {
    const input = byAddress.get(item.from_token), output = byAddress.get(item.to_token);
    const from = label(item.from_token), to = label(item.to_token);
    const settlement = item.settlement_summary;
    const hash = settlement?.latest_tx_hash;
    const txHash = hash && /^0x[\da-f]{64}$/i.test(hash) && !/^0x0{64}$/i.test(hash) ? hash : undefined;
    const allSettled = Boolean(txHash && settlement?.status === "settled"
      && settlement.total_fill_count > 0 && settlement.settled_fill_count === settlement.total_fill_count
      && settlement.pending_fill_count === 0 && settlement.failed_fill_count === 0 && settlement.reverted_fill_count === 0);
    const economics = allSettled && item.settlement_economics?.perspective_order_id === item.trade_id
      ? item.settlement_economics : null;
    const debit = economics && netAmount(economics.balance_debits, input);
    const credit = economics && netAmount(economics.balance_credits, output);
    const hasNet = Boolean(debit && credit);
    const ordered = input && item.from_amount != null ? formatUnits(BigInt(item.from_amount), input.decimals) : null;
    const base = item.base_token && [item.from_token, item.to_token].includes(item.base_token) ? label(item.base_token) : null;
    const detail = type === "limit" && base && item.amount && item.filled_base_amount != null
      ? `${item.filled_base_amount} of ${item.amount} ${base} filled` : undefined;
    const bid = item.side === "bid" && item.from_token === item.quote_token && item.to_token === item.base_token;
    const ask = item.side === "ask" && item.from_token === item.base_token && item.to_token === item.quote_token;
    const terms = type === "limit" && (bid || ask) && base && item.quote_token && item.price && item.price !== "0"
      ? [`${bid ? "Buy" : "Sell"} ${base} at ${item.price} ${label(item.quote_token)} per ${base}`,
          ...(item.remaining_amount != null ? [`${item.remaining_amount} ${base} unfilled`] : [])] : undefined;
    const at = item.created_at && /(?:Z|[+-]\d{2}:\d{2})$/i.test(item.created_at) && Number.isFinite(Date.parse(item.created_at))
      ? item.created_at : null;
    return {
      id: item.trade_id, at, title: `${from} → ${to}`, detail, terms,
      amount: hasNet ? `−${debit} ${from}` : ordered !== null ? `${ordered} ${from}` : "—",
      amountDetail: hasNet ? `+${credit} ${to}` : ordered !== null ? "Order amount" : undefined,
      ...orderState(item, allSettled), txHash,
    };
  });
  const next = offset + trades.length;
  return { rows, nextOffset: next < total ? next : null };
}
