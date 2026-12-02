import express from "express";
import { once } from "node:events";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import {
  signCheckoutPayload as signMerchant,
  verifyCheckoutPayload as verifyMerchant,
} from "./checkout-payload";
import {
  signCheckoutPayload,
  verifyCheckoutPayload,
} from "./demo/checkout-payload";
import { integrationWidgetRouter } from "./demo/integration-widget-routes";
import { paymentRouter } from "./demo/payment-routes";
import {
  getTransactionById,
  claimDirectTransactionNotification,
} from "./demo/db";
import { getTransactionById as getMerchantTransaction } from "./db";

const owner = "0x" + "41".repeat(20);
const payer = "0x" + "42".repeat(20);
const contract = "0x" + "43".repeat(20);
let server: Server;
let origin: string;

// Simulate two authenticated Privy identities and one Sepolia test registry.
vi.mock("./demo/_core/privy", async (original) => ({
  ...(await original<typeof import("./demo/_core/privy")>()),
  verifyPrivyRequest: (req: express.Request) => {
    const token = req.get("Authorization")?.slice(7);
    if (token !== owner && token !== payer)
      throw new Error("Missing test identity");
    return { userId: token };
  },
  assertPrivyWalletOwnership: (
    identity: { userId: string },
    wallet: string,
  ) => {
    if (identity.userId !== wallet) throw new Error("Mismatched test identity");
    return { userWallet: wallet, walletType: "external" };
  },
}));
vi.mock("./demo/sera-api", async (original) => ({
  ...(await original<typeof import("./demo/sera-api")>()),
  getSeraTokens: async () => ({
    tokens: [{ symbol: "USDC", address: contract, decimals: 6 }],
  }),
}));

beforeAll(async () => {
  vi.stubEnv("DATABASE_URL", process.env.SERA_DEMO_TEST_DATABASE_URL ?? "");
  vi.stubEnv("CHAINALYSIS_ENABLED", "false");
  const app = express();
  app.use(express.json(), integrationWidgetRouter, paymentRouter);
  server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  origin = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
});
afterAll(async () => {
  vi.unstubAllEnvs();
  if (server?.listening)
    await new Promise<void>((resolve) => server.close(() => resolve()));
});

function post(path: string, data: object, identity = owner) {
  return fetch(origin + path, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: "Bearer " + identity,
    },
    body: JSON.stringify(data),
  });
}
function invoice(expiresAt: number) {
  return {
    requestId: crypto.randomUUID(),
    owner,
    chainId: 11155111,
    coin: "USDC",
    amount: "2.50",
    receiveToken: { address: contract, decimals: 6 },
    description: "Invoice 17",
    singleUse: true,
    expiresAt: new Date(expiresAt).toISOString(),
  };
}
async function issue(body: ReturnType<typeof invoice>) {
  const response = await post("/sepolia/invoices", body);
  const result = await response.json();
  expect(response.status, JSON.stringify(result)).toBe(201);
  expect(new URL(result.checkoutUrl).pathname).toMatch(
    /^\/pay\/demo\/[\w-]+\.[\w-]+$/,
  );
  return {
    body: result,
    segment: new URL(result.checkoutUrl).pathname.split("/").at(-1)!,
  };
}

it("issues a public demo checkout, verifies both signature domains, and expires it independently", async () => {
  const deadline = Date.now() + 60_000;
  const input = invoice(deadline);
  const { body, segment } = await issue(input);
  expect((await issue(input)).body).toEqual(body);
  const terms = verifyCheckoutPayload(segment)!;
  expect(terms).toMatchObject({
    qrRequestId: body.qrRequestId,
    receiverAddress: owner,
    chainId: 11155111,
  });
  expect(verifyMerchant(segment)).toBeNull();
  expect(verifyCheckoutPayload(signMerchant(terms))).toBeNull();
  expect(signCheckoutPayload(terms)).not.toBe(signMerchant(terms));
  const verify = () =>
    post("/payment/checkout/verify", { checkoutPayload: segment }, payer);
  expect(await (await verify()).json()).toEqual({
    verified: true,
    status: "open",
  });
  expect(
    (
      await post(
        "/payment/checkout/verify",
        { checkoutPayload: signMerchant(terms) },
        payer,
      )
    ).status,
  ).toBe(400);
  const clock = vi.spyOn(Date, "now").mockReturnValue(deadline);
  try {
    expect(await (await verify()).json()).toEqual({
      verified: true,
      status: "expired",
    });
  } finally {
    clock.mockRestore();
  }
});

it("reserves a demo invoice once and records the customer's attempt under its QR", async () => {
  const { body, segment } = await issue(invoice(Date.now() + 60_000));
  const create = () =>
    post(
      "/payment/create",
      {
        checkoutPayload: segment,
        payerAddress: payer,
        coin: "USDC",
        attemptId: crypto.randomUUID(),
      },
      payer,
    );
  const attempts = await Promise.all([create(), create()]);
  expect(attempts.map((r) => r.status).sort()).toEqual([200, 409]);
  const { txId } = await attempts.find((r) => r.ok)!.json();
  expect(await getTransactionById(txId)).toMatchObject({
    qrRequestId: body.qrRequestId,
    fromAddress: payer,
    toAddress: owner,
  });
  expect(await getMerchantTransaction(txId)).toBeUndefined();
  // A submitted transfer has a hash; the customer's receipt and the merchant's
  // invoice detail should both identify this attempt without claiming delivery.
  const txHash = "0x" + crypto.randomUUID().replaceAll("-", "").repeat(2);
  const notified = await claimDirectTransactionNotification({
    transactionId: txId,
    txHash,
    signedPayer: payer,
  });
  expect(notified.outcome).toBe("claimed");
  const receipt = await fetch(origin + "/payment/status/" + txId);
  expect(await receipt.json()).toMatchObject({ txId, txHash, verified: false });
  const detail = await fetch(
    origin +
      "/sepolia/qr-requests/" +
      body.qrRequestId +
      "?owner_address=" +
      owner,
    {
      headers: { Authorization: "Bearer " + owner },
    },
  );
  expect(await detail.json()).toMatchObject({
    request: {
      id: body.qrRequestId,
      reference: "Invoice 17",
      checkoutUrl: body.checkoutUrl,
    },
    payments: [
      { id: txId, qrRequestId: body.qrRequestId, status: "submitted", payer },
    ],
  });

  expect(
    await (
      await post(
        "/payment/checkout/verify",
        { checkoutPayload: segment },
        payer,
      )
    ).json(),
  ).toEqual({ verified: true, status: "processing" });
});
