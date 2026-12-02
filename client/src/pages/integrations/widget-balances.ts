import type { WidgetNetwork } from "@shared/integration-widget";
import { useSeraBalances } from "@/lib/sera-balances";
import { useWidgetSession } from "./WidgetSession";

export function useWidgetBalances(network: WidgetNetwork) {
  return useSeraBalances(network, useWidgetSession());
}
