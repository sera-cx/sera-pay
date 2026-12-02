import { queryOptions } from "@tanstack/react-query";
import type { WidgetNetwork } from "@shared/integration-widget";
import { loadWidgetTokens, type WidgetToken } from "./widget-api";

const preferred = ["USDC", "USDT", "EURC", "XSGD", "MYRT"];
const rank = ({ symbol }: WidgetToken) => {
  const index = preferred.indexOf(symbol);
  return index < 0 ? preferred.length : index;
};

export function widgetTokenQuery(network: WidgetNetwork) {
  return queryOptions({
    queryKey: ["widget-tokens", network] as const,
    queryFn: async ({ signal }) => {
      const tokens = await loadWidgetTokens(network, signal);
      return tokens.sort(
        (a, b) => rank(a) - rank(b) || a.symbol.localeCompare(b.symbol),
      );
    },
    staleTime: 30_000,
    retry: false,
    // The app preloads this query before the demo mounts. A failed preload already has a Retry button.
    retryOnMount: false,
    refetchOnWindowFocus: false,
  });
}
