import express from "express";
import { once } from "node:events";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { signCheckoutPayload } from "./checkout-payload";
import { signCheckoutPayload as signDemo } from "./demo/checkout-payload";
import { paymentRouter } from "./payment-routes";

const db = vi.hoisted(() => ({ getPaymentIntentById: vi.fn(), getMenuOrderById: vi.fn() }));
vi.mock("./db", async original => ({
  ...await original<typeof import("./db")>(),
  getMerchantByWallet: async (walletAddress: string) => ({ id: "merchant", walletAddress }),
  ...db,
}));

const terms = { receiverAddress: "0x" + "41".repeat(20), receiveCoin: "USDC", amount: "2.50", chainId: 1 };
let server: Server;
let url: string;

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

async function verify(checkoutPayload?: unknown) {
  const response = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ checkoutPayload }),
  });
  return { status: response.status, body: await response.json(), cache: response.headers.get("cache-control") };
}

it("checks a merchant link without consuming it or returning its terms", async () => {
  const link = signCheckoutPayload({ ...terms, singleUse: true, expiresAt: Date.now() + 60_000 });
  const expected = { status: 200, body: { verified: true, status: "open" }, cache: "no-store" };
  expect(await verify(link)).toEqual(expected);
  expect(await verify(link)).toEqual(expected);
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
  const invoice = { ...terms, coin: "USDC", merchantId: "merchant", status: "open" };
  db.getPaymentIntentById.mockResolvedValueOnce(invoice).mockResolvedValueOnce({ ...invoice, status: "paid" });
  expect((await verify(link)).status).toBe(200);
  expect((await verify(link)).status).toBe(409);
  expect(db.getPaymentIntentById).toHaveBeenCalledWith("invoice");
});
