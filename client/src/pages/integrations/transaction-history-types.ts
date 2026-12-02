import type { WidgetFlow, WidgetNetwork } from "@shared/integration-widget";

export class HistoryReadError extends Error {}

export type HistoryRow = {
  id: string;
  at: string | null;
  title: string;
  detail?: string;
  amount: string;
  amountDetail?: string;
  terms?: string[];
  status: string;
  tone: "neutral" | "pending" | "success" | "danger";
  txHash?: string;
  receiptId?: string;
  qrRequestId?: string;
};

export function historyQueryKey(
  flow: WidgetFlow,
  network: WidgetNetwork,
  owner: string,
) {
  return ["demo-transactions", flow, network, owner.toLowerCase()] as const;
}
