export const widgetFlows = ["accept", "swap", "transfer", "set-rate"] as const;
export type WidgetFlow = (typeof widgetFlows)[number];

// Sera requires an address to price a trade. Guest previews use this disposable
// quote identity and never receive a signing payload or submit a transaction.
export const publicPreviewOwner = "0x7a49ae7c534d3907fb78d96ba0f9863c1b12e51d";

export const widgetNetworks = ["sepolia", "live"] as const;
export type WidgetNetwork = (typeof widgetNetworks)[number];

export function readWidgetNetwork(
  search: URLSearchParams,
  fallback: WidgetNetwork = "sepolia",
): WidgetNetwork | null {
  const values = search.getAll("network");
  if (values.length === 0) return fallback;
  if (values.length !== 1) return null;
  return widgetNetworks.find((network) => network === values[0]) ?? null;
}

export function widgetDemoPath(flow: WidgetFlow, network: WidgetNetwork) {
  return `/${flow}?network=${network}`;
}

export function widgetGuidePath(flow: WidgetFlow, network: WidgetNetwork) {
  return `/${flow}/guide?network=${network}`;
}
