import type { Request, Response } from "express";
import { z } from "zod";
import type { MerchantQrRequest, Transaction } from "../../drizzle/demo-schema";
import { evmAddressSchema } from "../../shared/demo/gateway";
import { widgetNetworks } from "../../shared/integration-widget";
import { merchantPaymentPageSize, type merchantPaymentSchema } from "../../shared/merchant-payment-history";
import { merchantQrPageSize, merchantQrRequestSchema } from "../../shared/merchant-qr-requests";
import { hasReceiptDetails, isSettledPaymentAmount } from "../../shared/receipt-details";
import { ENV } from "./_core/env";
import { assertPrivyWalletOwnership, sendPrivyAuthError, verifyPrivyRequest } from "./_core/privy";
import {
  directBroadcastHash,
  getMerchantByWallet,
  getMerchantQrRequestById,
  listMerchantQrRequests,
  getPaymentIntentById,
  getMerchantTransactions,
} from "./db";
import { isUnpaidDirectQrWatch, singleUseCheckoutStatus, verifiedReceiptAmounts } from "./payment-routes";
import { isSeraSwapTransactionRecord } from "../payment-transaction-kind";
import { readInvoiceReference } from "./merchant-invoice-reference";

type MerchantPayment = z.infer<typeof merchantPaymentSchema>;

function units(amount: string, coin: string | null) {
  if (!coin || !/^[0-9]+(?:\.[0-9]+)?$/.test(amount)) return null;
  const [whole, fraction] = amount.split(".");
  const decimals = fraction?.replace(/0+$/, "");
  return (decimals ? whole + "." + decimals : whole) + " " + coin;
}

export function merchantPaymentRow(tx: Transaction, reference: string | null = null): MerchantPayment {
  const converted = isSeraSwapTransactionRecord(tx);
  const received = tx.status === "confirmed" && tx.verified === 1;
  const hash = tx.txHash ?? (!converted ? directBroadcastHash(tx.notes) : null);
  let status: MerchantPayment["status"] = "awaiting";
  if (received) status = "received";
  else if (tx.status === "failed" || tx.status === "canceled") status = tx.status;
  else if (tx.status === "confirmed") status = "unconfirmed";
  else if (!converted && tx.txHash) status = "submitted";
  else if (tx.status === "confirming") status = converted ? "confirming" : "unconfirmed";
  const requested = units(tx.amount, tx.coin);
  const date = new Date(tx.createdAt).getTime();
  const at = Number.isFinite(date) ? new Date(date).toISOString() : null;
  const actual = received ? verifiedReceiptAmounts(tx) : null;
  return {
    id: tx.id, at, reference, qrRequestId: tx.qrRequestId ?? null,
    payer: tx.fromAddress && /^0x[0-9a-fA-F]{40}$/.test(tx.fromAddress) ? tx.fromAddress : null,
    status,
    requested: requested ?? "—",
    // An old conversion record may retain the quote but lack settled amounts.
    // Keep the request labeled as such when the actual economics are unavailable.
    received: actual && isSettledPaymentAmount(actual.amount) ? units(actual.amount, tx.coin) : null,
    paid: actual && converted && isSettledPaymentAmount(actual.payAmount) ? units(actual.payAmount, tx.payCoin) : null,
    receiptAvailable: Boolean(actual && at && hasReceiptDetails({ ...actual, coin: tx.coin, createdAt: at, toAddress: tx.toAddress, payCoin: tx.payCoin })),
    hash: hash && /^0x[0-9a-fA-F]{64}$/.test(hash) ? hash : null,
  };
}

const historyQuery = z.object({
  owner_address: evmAddressSchema,
  offset: z.string().regex(/^\d{1,9}$/).transform(Number).default(0),
}).strict();

async function authenticateHistory(req: Request, res: Response) {
  res.setHeader("Cache-Control", "private, no-store");
  const network = z.enum(widgetNetworks).safeParse(req.params.network);
  const query = historyQuery.safeParse(req.query);
  if (!query.success || !network.success || (network.data === "sepolia" && !ENV.seraEnableTestnet)) {
    res.status(400).json({ error: "Invalid merchant history request." });
    return null;
  }
  const { owner_address: owner, offset } = query.data;
  try {
    await assertPrivyWalletOwnership(await verifyPrivyRequest(req), owner);
  } catch (error) {
    sendPrivyAuthError(res, error);
    return null;
  }
  return { owner, offset, chainId: network.data === "sepolia" ? 11155111 : 1 };
}

async function paymentPage(merchantId: string, scope: { chainId: number; receiver: string; qrRequestId?: string; includeTracked?: boolean }, offset: number) {
  const visible: Transaction[] = [];
  let nextOffset: number | null = null;
  // Older merchants can have dormant QR watches mixed in with actual attempts.
  // The cursor advances over hidden rows too. Limit work per request.
  const batchSize = 64;
  let cursor = offset;
  for (let batch = 0; batch < 8; batch++) {
    const rows = await getMerchantTransactions(merchantId, batchSize, cursor, scope);
    for (const row of rows) {
      if (!isUnpaidDirectQrWatch(row)) {
        if (visible.length === merchantPaymentPageSize) {
          nextOffset = cursor;
          break;
        }
        visible.push(row);
      }
      cursor++;
    }
    if (nextOffset !== null || rows.length < batchSize) break;
    if (batch === 7) nextOffset = cursor;
  }
  const payments = await Promise.all(visible.map(async row => merchantPaymentRow(row, await readInvoiceReference(row))));
  return { payments, nextOffset };
}

export async function readMerchantPaymentHistory(req: Request, res: Response) {
  const scope = await authenticateHistory(req, res);
  if (!scope) return;
  const { owner, chainId, offset } = scope;
  try {
    const merchant = await getMerchantByWallet(owner);
    const page = merchant ? await paymentPage(merchant.id, { chainId, receiver: owner, includeTracked: true }, offset) : { payments: [], nextOffset: null };
    res.json({ owner, chainId, ...page });
  } catch {
    res.status(503).json({ error: "Payment history is temporarily unavailable." });
  }
}

type QrSummary = z.infer<typeof merchantQrRequestSchema>;

function qrItems(terms: MerchantQrRequest["terms"]) {
  const item = z.object({ n: z.string(), p: z.string(), q: z.number().int().positive(), c: z.string().optional() });
  if (!Array.isArray(terms.orderItems)) return [];
  return terms.orderItems.slice(0, 80).flatMap(value => {
    const parsed = item.safeParse(value);
    if (!parsed.success) return [];
    return [{ name: parsed.data.n, quantity: parsed.data.q, unitPrice: parsed.data.p, coin: parsed.data.c ?? null }];
  });
}

async function qrSummary(row: MerchantQrRequest): Promise<QrSummary> {
  const { terms } = row;
  const expiresAt = typeof terms.expiresAt === "number" ? new Date(terms.expiresAt).toISOString() : null;
  const intentId = typeof terms.paymentIntentId === "string" ? terms.paymentIntentId : null;
  let status: QrSummary["status"] = expiresAt && Date.parse(expiresAt) <= Date.now() ? "expired" : "open";
  if (intentId) {
    const intent = await getPaymentIntentById(intentId);
    if (!intent || intent.merchantId !== row.merchantId || intent.chainId !== row.chainId ||
        intent.receiverAddress.toLowerCase() !== row.receiverAddress.toLowerCase() || intent.checkoutUrl !== row.checkoutUrl) {
      throw new Error("Payment request and stored invoice differ");
    }
    status = await singleUseCheckoutStatus(intent, terms) ?? "processing";
  }
  return merchantQrRequestSchema.parse({
    id: row.id, createdAt: new Date(row.createdAt).toISOString(), receiverAddress: row.receiverAddress,
    receiveCoin: terms.receiveCoin, amount: terms.amount ?? null, payCoin: terms.payCoin ?? null,
    payAmount: terms.payAmount ?? null, reference: terms.description ?? null, expiresAt,
    receiveToken: terms.receiveToken ?? null, payToken: terms.payToken ?? null,
    singleUse: terms.singleUse === true || !!intentId, status,
  });
}

export async function readMerchantQrRequests(req: Request, res: Response) {
  const scope = await authenticateHistory(req, res);
  if (!scope) return;
  const { owner, chainId, offset } = scope;
  try {
    const merchant = await getMerchantByWallet(owner);
    const rows = merchant ? await listMerchantQrRequests(merchant.id, chainId, merchantQrPageSize + 1, offset) : [];
    const requests = await Promise.all(rows.slice(0, merchantQrPageSize).map(qrSummary));
    res.json({ owner, chainId, requests, nextOffset: rows.length > merchantQrPageSize ? offset + merchantQrPageSize : null });
  } catch {
    res.status(503).json({ error: "Payment requests are temporarily unavailable." });
  }
}

export async function readMerchantQrRequest(req: Request, res: Response) {
  const scope = await authenticateHistory(req, res);
  if (!scope) return;
  const { owner, chainId, offset } = scope;
  const id = z.string().uuid().safeParse(req.params.id);
  if (!id.success) { res.status(404).json({ error: "Payment request not found." }); return; }
  try {
    const merchant = await getMerchantByWallet(owner);
    const row = merchant && await getMerchantQrRequestById(id.data);
    if (!row || row.merchantId !== merchant?.id || row.chainId !== chainId) {
      res.status(404).json({ error: "Payment request not found." });
      return;
    }
    const [summary, page] = await Promise.all([
      qrSummary(row), paymentPage(row.merchantId, { chainId, receiver: row.receiverAddress, qrRequestId: row.id }, offset),
    ]);
    res.json({ owner, chainId, request: { ...summary, checkoutUrl: row.checkoutUrl, items: qrItems(row.terms) }, ...page });
  } catch {
    res.status(503).json({ error: "Payment request is temporarily unavailable." });
  }
}
