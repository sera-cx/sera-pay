import { timingSafeEqual } from "node:crypto";
import { signCheckoutBody } from "./checkout-payload";

type DirectCheckoutTerms = {
  txId: string;
  chainId: number;
  payer: string;
  token: string;
  recipient: string;
  units: string;
};

/** Authorizes one exact signed ERC-20 transfer for a checkout attempt. */
export function signDirectCheckout(terms: DirectCheckoutTerms): string {
  return signCheckoutBody(JSON.stringify([
    "sera-pay:direct-transfer:v1", terms.txId, terms.chainId, terms.payer.toLowerCase(),
    terms.token.toLowerCase(), terms.recipient.toLowerCase(), terms.units,
  ]));
}

export function matchesDirectCheckout(signature: string, terms: DirectCheckoutTerms): boolean {
  const expected = Buffer.from(signDirectCheckout(terms));
  const candidate = Buffer.from(signature);
  return candidate.length === expected.length && timingSafeEqual(candidate, expected);
}
