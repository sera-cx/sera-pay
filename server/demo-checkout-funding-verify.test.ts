import express from "express";
import { once } from "node:events";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { signCheckoutPayload } from "./demo/checkout-payload";
import { paymentRouter } from "./demo/payment-routes";
import { deriveSeraCheckoutAttemptKey } from "./sera-checkout-attempt";
import type { SeraSwapQuoteRequest } from "./sera-swap-quote";

const db = vi.hoisted(() => ({
  getMerchantByWallet: vi.fn(), getMerchantById: vi.fn(), getMerchantByStoreAddress: vi.fn(), getSubWalletByAddress: vi.fn(), listSubWallets: vi.fn(),
  getPaymentIntentById: vi.fn(), getMerchantQrRequestById: vi.fn(), getMenuOrderById: vi.fn(),
  getActiveSeraSwapTransactionByCheckoutAttemptKey: vi.fn(), hasActiveDirectCheckout: vi.fn(),
  createTransaction: vi.fn(), createDirectTransactionWithReservation: vi.fn(),
}));
const services = vi.hoisted(() => ({ sera: vi.fn(), screen: vi.fn() }));
vi.mock("./demo/db", async original => ({ ...await original<typeof import("./demo/db")>(), ...db }));
vi.mock("./demo/compliance", () => ({ screenWalletAddress: services.screen }));
vi.mock("./demo/sera-api", async original => ({
  ...await original<typeof import("./demo/sera-api")>(),
  getSeraTokens: async () => ({ tokens: [usdc, other] }), callSeraApi: services.sera,
}));

const terms = { receiverAddress: "0x" + "41".repeat(20), receiveCoin: "USDC", amount: "2.50", chainId: 1 };
const payerAddress = "0x" + "87".repeat(20);
const usdc = { symbol: "USDC", currency: "USD", address: "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48", decimals: 6 };
const other = { ...usdc, symbol: "USDT", address: "0x" + "33".repeat(20) };
const merchant = { id: "merchant", walletAddress: terms.receiverAddress, receiveCoin: "USDC" };
const id = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const deployment = {
  chain_id: 1, sera_address: "0x" + "55".repeat(20), vault_address: "0x" + "66".repeat(20),
  sor_address: "0x" + "77".repeat(20), domain_separator: "0x" + "88".repeat(32),
  eip712_domain: { name: "Sera", version: "1", chainId: 1, verifyingContract: "0x" + "55".repeat(20) },
};
const now = Math.floor(Date.now() / 1000);
const quote = vi.fn((req: SeraSwapQuoteRequest, permit = true) => {
  const maximum = String(BigInt(req.from_amount) + 20_000n);
  const domain = { name: "USD Coin", version: "2", chainId: 1, verifyingContract: req.from_token };
  const spender = deployment.sor_address;
  return {
    uuid: id, expires_at: now + 60,
    route_params: {
      taker: req.owner_address, inputToken: req.from_token, outputToken: req.to_token, recipient: req.recipient,
      maxInputAmount: maximum, minOutputAmount: req.from_amount, initialDepositAmount: maximum, uuid: "12345", deadline: req.expiration,
    },
    fee_breakdown: { gas_cost_usd: "0.02", gas_cost_from_token: "0.02" },
    permit: {
      permit_supported: permit, permit_required: permit, token: req.from_token, spender,
      owner: req.owner_address, value_raw: maximum, current_allowance_raw: "0",
      ...(permit && {
        nonce: 7, suggested_deadline: req.expiration, domain,
        eip712: {
          domain, primaryType: "Permit",
          types: { Permit: ["owner", "spender", "value", "nonce", "deadline"].map((name, n) =>
            ({ name, type: n < 2 ? "address" : "uint256" })) },
          message: { owner: req.owner_address, spender, value: maximum, nonce: 7, deadline: req.expiration },
        },
      }),
    },
  };
});
let server: Server;
let url: string;
let requiresApproval = false;
beforeEach(() => {
  vi.clearAllMocks();
  requiresApproval = false;
  db.getMerchantById.mockResolvedValue(merchant);
  db.getMerchantByWallet.mockResolvedValue(merchant);
  db.getMerchantQrRequestById.mockResolvedValue(undefined);
  db.listSubWallets.mockResolvedValue([]);
  services.screen.mockResolvedValue({ blocked: false });
  services.sera.mockImplementation(async ({ path, body }) => {
    if (path === "/config") return deployment;
    if (path === "/system/time") return { timestamp: now };
    if (path === "/swap/quote") return quote(body, !requiresApproval);
    throw new Error("Unexpected request");
  });
});
beforeAll(async () => {
  server = express().use("/api", express.json(), paymentRouter).listen(0, "127.0.0.1");
  await once(server, "listening");
  url = "http://127.0.0.1:" + (server.address() as AddressInfo).port + "/api/payment/checkout/verify";
});
afterAll(async () => {
  if (server?.listening) await new Promise<void>(resolve => server.close(() => resolve()));
});
async function verify(checkoutPayload: string, inputs: Record<string, unknown> = { payerAddress, payAmount: terms.amount }) {
  const response = await fetch(url, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ checkoutPayload, ...inputs }),
  });
  return { status: response.status, body: await response.json() };
}

it("keeps display verification unchanged but binds funding to the issued QR", async () => {
  const link = signCheckoutPayload({ ...terms, qrRequestId: id });
  expect(await verify(link, {})).toEqual({ status: 200, body: { verified: true, status: "open" } });
  expect(db.getMerchantQrRequestById).not.toHaveBeenCalled();
  expect((await verify(link)).status).toBe(400);
  db.getMerchantQrRequestById.mockResolvedValueOnce({
    ...terms, id, merchantId: merchant.id, checkoutUrl: "https://pay.sera.cx/pay/demo/" + link,
  });
  expect((await verify(link)).body).toMatchObject({ verified: true, maximumPayAmount: terms.amount, walletDepositRaw: "2500000", requiresApproval: false });
  expect(db.hasActiveDirectCheckout).toHaveBeenCalledWith(merchant.id, payerAddress, id, link);
  expect(db.createDirectTransactionWithReservation).not.toHaveBeenCalled();
});

it("rejects an untracked single-use checkout, changed totals and unresolved same-payer attempts", async () => {
  const link = signCheckoutPayload(terms);
  expect((await verify(signCheckoutPayload({ ...terms, singleUse: true }))).status).toBe(410);
  expect((await verify(link, { payerAddress, payAmount: "2.49" })).status).toBe(400);
  db.getActiveSeraSwapTransactionByCheckoutAttemptKey.mockResolvedValueOnce({ status: "confirming" });
  expect((await verify(link)).status).toBe(409);
  expect(db.getActiveSeraSwapTransactionByCheckoutAttemptKey).toHaveBeenCalledWith(deriveSeraCheckoutAttemptKey(link, payerAddress));
  db.hasActiveDirectCheckout.mockResolvedValueOnce(true);
  expect((await verify(link)).status).toBe(409);
});

it("rejects mismatched merchants, reserved menu orders and closed invoice states", async () => {
  db.getMerchantByWallet.mockResolvedValueOnce({ ...merchant, storeAddress: payerAddress });
  expect((await verify(signCheckoutPayload(terms))).status).toBe(409);
  db.getMenuOrderById.mockResolvedValueOnce({ merchantId: merchant.id, amount: terms.amount, coin: "USDC", status: "payment_pending", paymentId: "old" });
  expect((await verify(signCheckoutPayload({ ...terms, orderId: id }))).status).toBe(409);
  const link = signCheckoutPayload({ ...terms, paymentIntentId: id, singleUse: true });
  for (const status of ["processing", "paid", "failed", "canceled"]) {
    db.getPaymentIntentById.mockResolvedValue({
      ...terms, id, merchantId: merchant.id, status, coin: "USDC", checkoutUrl: "https://pay.sera.cx/pay/demo/" + link,
    });
    expect((await verify(link)).status).toBe(409);
  }
});

it("quotes the actual payer without charging gas twice and differentiates USDC permits from raw approvals", async () => {
  const link = signCheckoutPayload({ ...terms, receiveCoin: "USDT" });
  for (requiresApproval of [false, true]) {
    const result = await verify(link, { payerAddress, payAmount: "2.52", receiveAmount: terms.amount });
    expect(result).toMatchObject({ status: 200, body: { verified: true, maximumPayAmount: "2.52", requiresApproval } });
    expect(quote.mock.calls.at(-1)?.[0]).toMatchObject({
      owner_address: payerAddress, recipient: terms.receiverAddress, from_amount: "2500000", gas_mode: "pay_more",
    });
  }
  expect(db.createTransaction).not.toHaveBeenCalled();
});

it.each(["820001", "0"])("returns the quoted wallet deposit of %s independently of maximum input", async walletDepositRaw => {
  const normal = quote.getMockImplementation()!;
  quote.mockImplementationOnce(req => {
    const result = normal(req, false);
    result.route_params.initialDepositAmount = walletDepositRaw;
    return result;
  });
  const link = signCheckoutPayload({ ...terms, receiveCoin: "USDT" });
  const result = await verify(link, { payerAddress, payAmount: "2.52", receiveAmount: terms.amount });
  expect(result).toMatchObject({ status: 200, body: { maximumPayAmount: "2.52", walletDepositRaw } });
});

it("holds a 15 second signing window before and after a Sera lookup", async () => {
  const swap = { ...terms, receiveCoin: "USDT" };
  expect((await verify(signCheckoutPayload({ ...swap, expiresAt: Date.now() + 15_000 }))).status).toBe(409);
  expect(quote).not.toHaveBeenCalled();
  const normal = quote.getMockImplementation()!;
  quote.mockImplementationOnce(req => ({ ...normal(req), expires_at: Math.floor(Date.now() / 1000) + 14 }));
  expect((await verify(signCheckoutPayload(swap))).status).toBe(409);
});
