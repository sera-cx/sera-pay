import { z } from "zod";
import {
  merchantQrDetailSchema,
  merchantQrListSchema,
  type merchantQrRequestSchema,
} from "@shared/merchant-qr-requests";
import type { WidgetNetwork } from "@shared/integration-widget";
import { decodeCheckoutPayload } from "@/pages/integrations/checkout/payment";
import { widgetNetworkConfig } from "./widget-api";

export type QrRequest = z.infer<typeof merchantQrRequestSchema>;

export type MerchantQrScope = {
  network: WidgetNetwork;
  owner: string;
  getAccessToken: () => Promise<string | null>;
};

export class QrRequestUnavailable extends Error {}

async function fetchMerchantRequests(
  scope: MerchantQrScope,
  offset: number,
  signal: AbortSignal,
  id?: string,
) {
  if (id !== undefined && !z.string().uuid().safeParse(id).success) {
    throw new QrRequestUnavailable(
      "QR request unavailable for this wallet and network.",
    );
  }
  const token = await scope.getAccessToken();
  signal.throwIfAborted();
  if (!token) throw new Error("Sign in again to view your QR requests.");
  const path = `/api/integration-demo/${scope.network}/qr-requests${id ? "/" + encodeURIComponent(id) : ""}`;
  const query = new URLSearchParams({ owner_address: scope.owner, offset: String(offset) });
  const response = await fetch(`${path}?${query}`, {
    headers: {
      Authorization: "Bearer " + token,
    },
    credentials: "same-origin",
    cache: "no-store",
    signal,
  });
  if (response.status === 404 && id)
    throw new QrRequestUnavailable(
      "QR request unavailable for this wallet and network.",
    );
  if (response.status === 401 || response.status === 403)
    throw new Error("Sign in with the store wallet to access its QR requests.");
  if (!response.ok)
    throw new Error("Couldn’t load your QR requests. Try again.");
  return response.json();
}

function checkScope(
  result: { owner: string; chainId: number; nextOffset: number | null },
  scope: MerchantQrScope,
  offset: number,
) {
  if (
    result.owner.toLowerCase() !== scope.owner.toLowerCase() ||
    result.chainId !== widgetNetworkConfig[scope.network].chainId ||
    (result.nextOffset !== null && result.nextOffset <= offset)
  )
    throw new Error("Couldn’t verify this store’s QR requests.");
}

export async function getQrRequests(
  scope: MerchantQrScope,
  offset: number,
  signal: AbortSignal,
) {
  const result = merchantQrListSchema.parse(
    await fetchMerchantRequests(scope, offset, signal),
  );
  checkScope(result, scope, offset);
  return result;
}

export async function getQrRequest(
  scope: MerchantQrScope,
  id: string,
  offset: number,
  signal: AbortSignal,
) {
  const result = merchantQrDetailSchema.parse(
    await fetchMerchantRequests(scope, offset, signal, id),
  );
  checkScope(result, scope, offset);
  if (
    result.request.id !== id ||
    result.payments.some((payment) => payment.qrRequestId !== id)
  ) {
    throw new Error("Couldn’t verify the payments for this request.");
  }
  const url = new URL(result.request.checkoutUrl);
  const segment = /^\/pay\/demo\/([A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)$/.exec(
    url.pathname,
  )?.[1];
  const checkout = segment && decodeCheckoutPayload(segment);
  const terms = checkout && checkout.request;
  // Accept only a local checkout route whose signed terms match this record, including legacy single-use links.
  if (
    !checkout ||
    !checkout.signed ||
    !terms ||
    url.search ||
    url.hash ||
    (terms.qrRequestId ??
      (result.request.singleUse ? terms.paymentIntentId : null)) !== id ||
    terms.chainId !== result.chainId ||
    (terms.description || null) !== (result.request.reference || null) ||
    terms.receiverAddress.toLowerCase() !==
      result.request.receiverAddress.toLowerCase()
  ) {
    throw new Error("Couldn’t verify the checkout link for this request.");
  }
  return {
    ...result,
    checkoutUrl: new URL(url.pathname, window.location.origin).href,
  };
}

export function qrRequestStatus(request: QrRequest) {
  if (
    request.status === "open" &&
    request.expiresAt &&
    new Date(request.expiresAt).getTime() <= Date.now()
  )
    return "expired";
  return request.status;
}
