import { timingSafeEqual } from "node:crypto";
import type { Transaction } from "../../drizzle/demo-schema";
import { signCheckoutBody } from "./checkout-payload";
import { getPaymentIntentById } from "./db";

type Scope = Pick<Transaction, "id" | "merchantId" | "chainId" | "toAddress">;

function reference(value: unknown) {
  return typeof value === "string" && value.trim() && value.length <= 500 ? value.trim() : null;
}

function referenceProof(tx: Scope, text: string) {
  return signCheckoutBody(JSON.stringify(["invoice-reference-v1", tx.id, tx.merchantId, tx.chainId, tx.toAddress.toLowerCase(), text]));
}

/** Retain only the merchant's signed reference, including for links with no database invoice. */
export function bindInvoiceReference(tx: Scope, verifiedCheckout: Record<string, unknown> | null) {
  const value = reference(verifiedCheckout?.description);
  return value ? { invoiceReference: value, invoiceReferenceProof: referenceProof(tx, value) } : {};
}

export async function readInvoiceReference(tx: Transaction) {
  let notes;
  try { notes = JSON.parse(tx.notes ?? "null"); } catch { return null; }
  const value = reference(notes?.invoiceReference);
  const proof = notes?.invoiceReferenceProof;
  if (value && typeof proof === "string" && /^[A-Za-z0-9_-]{43}$/.test(proof)) {
    try {
      if (timingSafeEqual(Buffer.from(proof), Buffer.from(referenceProof(tx, value)))) return value;
    } catch { /* An old signing key may have been retired. Fall back to the bound invoice. */ }
  }
  if (typeof notes?.paymentIntentId !== "string" || !/^[0-9a-f-]{36}$/i.test(notes.paymentIntentId)) return null;
  const invoice = await getPaymentIntentById(notes.paymentIntentId);
  return invoice && invoice.transactionId === tx.id && invoice.merchantId === tx.merchantId &&
    invoice.chainId === tx.chainId && invoice.receiverAddress.toLowerCase() === tx.toAddress.toLowerCase()
    ? reference(invoice.description) : null;
}
