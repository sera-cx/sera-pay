import express from "express";
import { once } from "node:events";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { signCheckoutPayload } from "./checkout-payload";
import { signCheckoutPayload as signDemo } from "./demo/checkout-payload";
import { paymentRouter } from "./payment-routes";
import type { SeraSwapQuoteRequest } from "./sera-swap-quote";

const db = vi.hoisted(() => ({
  getMerchantByWallet: vi.fn(), getMerchantByStoreAddress: vi.fn(), getSubWalletByAddress: vi.fn(),
  getPaymentIntentById: vi.fn(), getMenuOrderById: vi.fn(), getTransactionById: vi.fn(),
  getActiveSeraSwapTransactionByCheckoutAttemptKey: vi.fn(),
  createTransaction: vi.fn(), createDirectTransactionWithReservation: vi.fn(),
}));
const services = vi.hoisted(() => ({ screen: vi.fn(), sera: vi.fn() }));
vi.mock("./db", async original => ({
  ...await original<typeof import("./db")>(),
  ...db,
}));
vi.mock("./compliance", () => ({ screenWalletAddress: services.screen }));
vi.mock("./sera-api", async original => ({
  ...await original<typeof import("./sera-api")>(),
  getSeraTokens: async () => ({ tokens: [usdc, eurc] }),
  callSeraApi: services.sera,
}));

const terms = { receiverAddress: "0x" + "41".repeat(20), receiveCoin: "USDC", amount: "2.50", chainId: 1 };
const payerAddress = "0x" + "87".repeat(20);
const usdc = { symbol: "USDC", address: "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48", decimals: 6, min_trade_amount_raw: "100000" };
const eurc = { ...usdc, symbol: "EURC", address: "0x" + "33".repeat(20) };
const merchant = { id: "merchant", walletAddress: terms.receiverAddress, receiveCoin: "USDC" };
const invoice = { ...terms, coin: "USDC", merchantId: merchant.id, status: "open" };
const menu = { amount: terms.amount, merchantId: merchant.id, status: "created", coin: "USDC" };
const deployment = {
  chain_id: 1, sera_address: "0x" + "55".repeat(20), vault_address: "0x" + "66".repeat(20),
  sor_address: "0x" + "77".repeat(20), domain_separator: "0x" + "88".repeat(32),
  eip712_domain: { name: "Sera", version: "1", chainId: 1, verifyingContract: "0x" + "55".repeat(20) },
};
const now = Math.floor(Date.now() / 1000);
const requestQuote = vi.fn(swapQuote);

// Exercise the real quote solver and validation. Only Sera's HTTP responses are simulated.
function swapQuote(request: SeraSwapQuoteRequest) {
  const maximum = String(BigInt(request.from_amount) + 20_000n);
  return {
    uuid: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    route_params: {
      taker: request.owner_address, inputToken: request.from_token, outputToken: request.to_token,
      maxInputAmount: maximum, minOutputAmount: request.from_amount, recipient: request.recipient,
      initialDepositAmount: maximum, uuid: "12345", deadline: request.expiration,
    },
    fee_breakdown: { gas_cost_usd: "0.02", gas_cost_from_token: "0.02" },
    expires_at: now + 60,
    permit: {
      permit_supported: false, permit_required: false, token: request.from_token, spender: deployment.sor_address,
      owner: request.owner_address, value_raw: maximum, current_allowance_raw: maximum,
    },
  };
}

let server: Server;
let url: string;

beforeEach(() => {
  vi.resetAllMocks();
  requestQuote.mockImplementation(swapQuote);
  db.getMerchantByWallet.mockResolvedValue(merchant);
  services.screen.mockResolvedValue({ blocked: false });
  services.sera.mockImplementation(async ({ path, body }) => {
    if (path === "/config") return deployment;
    if (path === "/system/time") return { timestamp: now };
    if (path === "/swap/quote") return requestQuote(body);
    throw new Error("Unexpected Sera request");
  });
});

beforeAll(async () => {
  const app = express();
  app.use("/api", express.json(), paymentRouter);
  server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  url = "http://127.0.0.1:" + (server.address() as AddressInfo).port + "/api/payment/checkout/verify";
});

afterAll(async () => {
  if (server?.listening) await new Promise<void>(resolve => server.close(() => resolve()));
});

async function verify(checkoutPayload?: unknown, input: Record<string, unknown> = {}) {
  const response = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ checkoutPayload, payerAddress, payAmount: terms.amount, ...input }),
  });
  return { status: response.status, body: await response.json(), cache: response.headers.get("cache-control") };
}

it("checks a merchant link without consuming it or returning its terms", async () => {
  const expiresAt = Date.now() + 60_000;
  const link = signCheckoutPayload({ ...terms, singleUse: true, paymentIntentId: "invoice", expiresAt });
  db.getPaymentIntentById.mockResolvedValue(invoice);
  const expected = { status: 200, body: { verified: true, status: "open", maximumPayAmount: "2.50",
    walletDepositRaw: "2500000", requiresApproval: false, expiresAt }, cache: "no-store" };
  expect(await verify(link)).toEqual(expected);
  expect(await verify(link)).toEqual(expected);
  expect(services.sera).not.toHaveBeenCalled();
  expect(db.createDirectTransactionWithReservation).not.toHaveBeenCalled();
});

it("rejects missing, unsigned, altered, invalid and demo checkout terms", async () => {
  const [body] = signCheckoutPayload(terms).split(".");
  const [, otherSignature] = signCheckoutPayload({ ...terms, amount: "5" }).split(".");
  const invalid = signCheckoutPayload({ ...terms, receiverAddress: "invalid" });
  for (const link of [undefined, "", terms, body, body + "." + otherSignature, invalid, signDemo(terms)]) {
    expect((await verify(link)).status).toBe(400);
  }
});

it("rejects an expired signed merchant link", async () => {
  const link = signCheckoutPayload({ ...terms, expiresAt: Date.now() - 1000 });
  expect((await verify(link)).status).toBe(410);
});

it("refuses a signed testnet request for mainnet funding", async () => {
  expect((await verify(signCheckoutPayload({ ...terms, chainId: 11155111 }))).status).toBe(400);
});

it("rechecks the current payment intent before each funding request", async () => {
  const link = signCheckoutPayload({ ...terms, paymentIntentId: "invoice" });
  db.getPaymentIntentById.mockResolvedValueOnce(invoice).mockResolvedValueOnce({ ...invoice, status: "paid" });
  expect((await verify(link)).status).toBe(200);
  expect((await verify(link)).status).toBe(409);
  expect(db.getPaymentIntentById).toHaveBeenCalledWith("invoice");
});

it("rejects missing merchants, changed destinations, blocked wallets and untracked single-use links", async () => {
  const link = signCheckoutPayload(terms);
  db.getMerchantByWallet.mockResolvedValueOnce(undefined).mockResolvedValueOnce({ ...merchant, storeAddress: payerAddress });
  expect((await verify(link)).status).toBe(404);
  expect((await verify(link)).status).toBe(409);
  services.screen.mockResolvedValueOnce({ blocked: true });
  expect((await verify(link)).status).toBe(403);
  expect((await verify(signCheckoutPayload({ ...terms, singleUse: true }))).status).toBe(409);
});

it("checks intent expiry, ownership, reservation and the amount on a link without a signed amount", async () => {
  const link = signCheckoutPayload({ ...terms, amount: undefined, paymentIntentId: "invoice" });
  const expiresAt = Date.now() + 60_000;
  db.getPaymentIntentById
    .mockResolvedValueOnce({ ...invoice, expiresAt: new Date(Date.now() - 1000) })
    .mockResolvedValueOnce({ ...invoice, merchantId: "other" })
    .mockResolvedValueOnce({ ...invoice, transactionId: "reserved" })
    .mockResolvedValue({ ...invoice, expiresAt: new Date(expiresAt) });
  expect((await verify(link)).status).toBe(410);
  expect((await verify(link)).status).toBe(403);
  expect((await verify(link)).status).toBe(409);
  expect((await verify(link, { payAmount: "2.49" })).status).toBe(400);
  expect((await verify(link)).body.expiresAt).toBe(expiresAt);
});

it("refuses an active checkout or reserved menu order and allows a retry after cancellation", async () => {
  const link = signCheckoutPayload({ ...terms, orderId: "menu" });
  db.getMenuOrderById
    .mockResolvedValueOnce({ ...menu, status: "payment_pending", paymentId: "pending" })
    .mockResolvedValueOnce({ ...menu, status: "failed", transactionId: "prior" })
    .mockResolvedValue(menu);
  db.getTransactionById.mockResolvedValue({ status: "canceled" });
  expect((await verify(link)).status).toBe(409);
  expect((await verify(link)).status).toBe(200);
  db.getActiveSeraSwapTransactionByCheckoutAttemptKey.mockResolvedValueOnce({ status: "confirming" });
  expect((await verify(link)).status).toBe(409);
});

it("rejects a changed USDC amount before either top-up or direct payment creation", async () => {
  const checkoutPayload = signCheckoutPayload({ ...terms, orderId: "menu" });
  db.getMenuOrderById.mockResolvedValue(menu);
  for (const amount of ["2.49", "2.51"]) {
    expect((await verify(checkoutPayload, { payAmount: amount })).status).toBe(400);
    const result = await fetch(url.replace("/checkout/verify", "/create"), {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ checkoutPayload, amount, coin: "USDC" }),
    });
    expect(result.status).toBe(400);
  }
  expect(db.createDirectTransactionWithReservation).not.toHaveBeenCalled();
});

it("prices an open conversion from the actual payer, including gas, without creating a transaction", async () => {
  const link = signCheckoutPayload({ ...terms, receiveCoin: "EURC", amount: undefined });
  const result = await verify(link);
  expect(result.body).toEqual({ verified: true, status: "open", maximumPayAmount: "2.52",
    walletDepositRaw: "2520000", requiresApproval: false, expiresAt: (now + 60) * 1000 });
  expect(services.sera).toHaveBeenCalledWith(expect.objectContaining({
    path: "/swap/quote", method: "POST", merchantId: merchant.id,
    body: expect.objectContaining({
      from_token: usdc.address, to_token: eurc.address, from_amount: "2500000",
      gas_mode: "pay_more", owner_address: payerAddress, recipient: terms.receiverAddress,
    }),
  }));
  expect(db.createTransaction).not.toHaveBeenCalled();
  expect(db.createDirectTransactionWithReservation).not.toHaveBeenCalled();
});

it("solves for the signed menu output, including the second quote and the earlier link expiry", async () => {
  const expiresAt = Date.now() + 20_000;
  const link = signCheckoutPayload({ ...terms, orderId: "menu", receiveCoin: "EURC", expiresAt });
  db.getMenuOrderById.mockResolvedValue({ ...menu, coin: "EURC" });
  expect((await verify(link, { receiveAmount: "1" })).status).toBe(400);
  const result = await verify(link, { payAmount: "2.4", receiveAmount: "2.500000" });
  expect(result.body).toEqual({ verified: true, status: "open", maximumPayAmount: "2.5225",
    walletDepositRaw: "2522500", requiresApproval: false, expiresAt });
  const requests = services.sera.mock.calls.filter(([request]) => request.path === "/swap/quote");
  expect(requests.map(([request]) => request.body.from_amount)).toEqual(["2400000", "2502500"]);
  expect(db.createTransaction).not.toHaveBeenCalled();
});

it.each(["1250000", "0"])("reports a wallet deposit of %s without lowering the conversion maximum", async walletDepositRaw => {
  requestQuote.mockImplementationOnce(request => {
    const quote = swapQuote(request);
    quote.route_params.initialDepositAmount = walletDepositRaw;
    quote.permit.value_raw = walletDepositRaw;
    quote.permit.current_allowance_raw = walletDepositRaw;
    return quote;
  });
  const result = await verify(signCheckoutPayload({ ...terms, receiveCoin: "EURC" }));
  expect(result.body).toMatchObject({ verified: true, maximumPayAmount: "2.52", walletDepositRaw, requiresApproval: false });
});

it("reports when the payer must send an on-chain approval", async () => {
  requestQuote.mockImplementationOnce(request => {
    const quote = swapQuote(request);
    quote.permit.current_allowance_raw = "0";
    quote.permit.permit_required = true;
    return quote;
  });
  const result = await verify(signCheckoutPayload({ ...terms, receiveCoin: "EURC" }));
  expect(result.body.requiresApproval).toBe(true);
});

it("rejects invalid payers, amounts and below-minimum conversions, but permits small direct payments", async () => {
  const open = { ...terms, amount: undefined };
  const link = signCheckoutPayload(open);
  for (const payer of [undefined, "0x0", "0x" + "00".repeat(20)]) {
    expect((await verify(link, { payerAddress: payer })).status).toBe(400);
  }
  for (const payAmount of [undefined, "0", "-1", "0.0000001", "1000001"]) {
    expect((await verify(link, { payAmount })).status).toBe(400);
  }
  expect((await verify(link, { payAmount: "0.05" })).status).toBe(200);
  const conversion = signCheckoutPayload({ ...open, receiveCoin: "EURC" });
  expect((await verify(conversion, { payAmount: "0.05" })).status).toBe(400);
  expect(services.sera.mock.calls.some(([request]) => request.path === "/swap/quote")).toBe(false);
});

it("allows only the matching pending, unsigned conversion to recheck the shortfall", async () => {
  const link = signCheckoutPayload({ ...terms, receiveCoin: "EURC", amount: undefined });
  const active = { status: "pending", id: "prior", quoteUuid: "quote", submitState: "quote_ready",
    merchantId: merchant.id, fromAddress: payerAddress, toAddress: terms.receiverAddress,
    notes: JSON.stringify({ requestedReceiveAmount: null }), targetReceiveAmountRaw: "2500000",
    chainId: 1, coin: "EURC", payCoin: "USDC" };
  const refresh = { txId: active.id, previousQuoteUuid: active.quoteUuid };
  const lookup = db.getActiveSeraSwapTransactionByCheckoutAttemptKey;
  lookup.mockResolvedValue(active);
  expect((await verify(link)).status).toBe(409);
  expect((await verify(link, { ...refresh, previousQuoteUuid: "other" })).status).toBe(409);
  expect((await verify(link, { ...refresh, txId: "other" })).status).toBe(409);
  for (const change of [{ status: "confirming" }, { submitState: "submitting" }, { fromAddress: terms.receiverAddress }]) {
    lookup.mockResolvedValueOnce({ ...active, ...change });
    expect((await verify(link, refresh)).status).toBe(409);
  }
  expect((await verify(link, refresh)).body.maximumPayAmount).toBe("2.52");
  lookup.mockResolvedValueOnce({ ...active, notes: JSON.stringify({ requestedReceiveAmount: "2.50" }) });
  expect((await verify(link, refresh)).status).toBe(409);
  const fixed = signCheckoutPayload({ ...terms, receiveCoin: "EURC" });
  lookup.mockResolvedValueOnce({ ...active, targetReceiveAmountRaw: "2499999" });
  expect((await verify(fixed, refresh)).status).toBe(409);
  expect((await verify(fixed, refresh)).status).toBe(200);
  lookup.mockResolvedValueOnce({ ...active, targetReceiveAmountRaw: null, amount: "2.500000" });
  expect((await verify(fixed, refresh)).status).toBe(200);
  expect(db.createTransaction).not.toHaveBeenCalled();
});
