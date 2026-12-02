import type { WidgetNetwork } from "@shared/integration-widget";

export function merchantQrRequestPath(id: string, network: WidgetNetwork) {
  return `/accept/requests/${encodeURIComponent(id)}?network=${network}`;
}

export function routeQrRequestId(path: string) {
  return /^\/accept\/requests\/([^/]+)\/?$/.exec(path)?.[1]?.toLowerCase();
}

export function qrRequestLabel(id: string) {
  return "QR " + id.slice(0, 8).toUpperCase();
}

export function qrRequestsKey(network: WidgetNetwork, owner: string) {
  return ["merchant-qr-requests", network, owner.toLowerCase()] as const;
}
