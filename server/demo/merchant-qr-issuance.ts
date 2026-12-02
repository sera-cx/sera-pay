import { isDeepStrictEqual } from "node:util";
import type { InsertPaymentIntent } from "../../drizzle/demo-schema";
import { CheckoutPayloadError, verifyCheckoutPayload } from "./checkout-payload";
import { issueQrRequest } from "./db";

function requestTerms(terms: Record<string, unknown>) {
  const normalized = { ...terms };
  for (const key of ["_n", "qrRequestId", "merchantName", "merchantNameIsCustom"]) delete normalized[key];
  for (const key of ["amount", "payAmount"]) {
    const amount = normalized[key];
    if (typeof amount === "string" && /^\d+(\.\d+)?$/.test(amount)) {
      const [whole, decimals = ""] = amount.split(".");
      const fraction = decimals.replace(/0+$/, "");
      normalized[key] = whole.replace(/^0+(?=\d)/, "") + (fraction ? "." + fraction : "");
    }
  }
  // JSON omits unspecified optional fields before signing and storing.
  return JSON.parse(JSON.stringify(normalized));
}

function sameRequestTerms(stored: Record<string, unknown>, input: Record<string, unknown>) {
  // Replaying a recorded pre-registry invoice must return its original signature.
  const expected = !stored.qrRequestId && stored.paymentIntentId && !stored.requiresPayerLogin
    ? { ...input, requiresPayerLogin: undefined } : input;
  return isDeepStrictEqual(requestTerms(stored), requestTerms(expected));
}

export async function saveIssuedQr(id: string, merchantId: string, payload: Record<string, unknown>, checkoutUrl: string, intent?: InsertPaymentIntent) {
  const canonical = verifyCheckoutPayload(new URL(checkoutUrl).pathname.slice("/pay/demo/".length));
  if (!canonical || !sameRequestTerms(canonical, payload)) {
    throw new CheckoutPayloadError("Invoice terms differ from the original request", 409);
  }
  const row = await issueQrRequest({
    id, merchantId, checkoutUrl, terms: canonical,
    chainId: Number(canonical.chainId), receiverAddress: String(canonical.receiverAddress).toLowerCase(),
  }, intent);
  if (row.merchantId !== merchantId || !sameRequestTerms(row.terms, payload)) {
    throw new CheckoutPayloadError("Invoice terms differ from the original request", 409);
  }
  return row;
}
