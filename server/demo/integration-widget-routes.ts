import { decodeFunctionData, erc20Abi, keccak256, parseTransaction, recoverTransactionAddress } from "viem";
import { verifySeraApiCredential } from "./sera-api";
import { matchesDirectCheckout } from "./direct-checkout-binding";
import {
  beginDirectBroadcast,
  directBroadcastHash,
  getMerchantQrRequestById,
  getTransactionById,
  claimDirectTransactionNotification,
} from "./db";
import { isSeraSwapTransactionRecord } from "../payment-transaction-kind";
import { ENV } from "./_core/env";
import express, { type Request, type Response } from "express";
import rateLimit from "express-rate-limit";
import { z } from "zod";
import { BalanceRateLimitError, getWidgetBalances } from "./widget-balances";
import { getWidgetMetadata } from "./widget-metadata";
import {
  clearAllWalletClobSessions,
  invalidateWalletClobSession,
  replyToWalletClobRejection,
  issueWalletClobSession,
  replyWalletSessionStatus,
  manageWalletKey,
  readWalletClobCredential,
  resetWalletClobKeys,
  walletKeyErrorCode,
} from "./clob-wallet-session";
import { serializeSeraQuoteError } from "./sera-swap-quote";
import { seraRouteErrorResponse } from "./sera-error-response";
import { issueMerchantPaymentLink } from "./gateway-routes";
import { preflightMerchantPayment, withRegisteredMerchant } from "./payment-routes";
import {
  readMerchantPaymentHistory,
  readMerchantQrRequest,
  readMerchantQrRequests,
} from "./merchant-payment-history";
import {
  DEFAULT_SERA_API_BASE_URL,
  DEFAULT_SERA_API_TESTNET_BASE_URL,
  evmAddressSchema,
  seraApiKeyGenerationInputSchema,
} from "../../shared/demo/gateway";
import { publicPreviewOwner, widgetNetworks } from "../../shared/integration-widget";
import {
  addSwapReview,
  cancelOrderRequest,
  depositRequest,
  isOwnDeposit,
  orderRequest,
  validTradingRead,
  isRejectedOrder,
  placeOrderRequest,
  publicOrderReview,
  publicSwapReview,
  rawUnits,
  tradingErrorCode,
  quoteRequest,
  reviewedSwapBody,
  swapRequest,
  tradingConfig,
} from "./widget-trading";
import { assertPrivyWalletOwnership, sendPrivyAuthError, verifyPrivyRequest } from "./_core/privy";

const upstreams = {
  sepolia: DEFAULT_SERA_API_TESTNET_BASE_URL,
  live: DEFAULT_SERA_API_BASE_URL,
};

const networkSchema = z.enum(widgetNetworks);
const balanceQuery = z.strictObject({ owner_address: evmAddressSchema });

const directCheckout = z.strictObject({
  txId: z.string().uuid(),
  authorization: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
});

const transferRequest = z.strictObject({
  checkout: directCheckout.optional(),
  token: evmAddressSchema,
  to: evmAddressSchema,
  from_address: evmAddressSchema,
  amount: z
    .string()
    .max(78)
    .refine(
      (value) => /^[1-9]\d{0,77}$/.test(value) && BigInt(value) < 1n << 256n,
    ),
});

const approvalRequest = z.strictObject({
  owner: evmAddressSchema,
  token: evmAddressSchema,
  spender: evmAddressSchema,
  amount: z
    .string()
    .max(78)
    .refine((v) => /^\d{1,78}$/.test(v) && BigInt(v) < 1n << 256n),
});

const broadcastRequest = z.strictObject({
  raw_tx: z.string().regex(/^0x02(?:[0-9a-f]{2}){1,2047}$/i),
  checkout: directCheckout.optional(),
});

export const integrationWidgetRouter = express.Router();

integrationWidgetRouter.delete("/wallet-session", (req, res) => {
  res.setHeader("Cache-Control", "private, no-store");
  clearAllWalletClobSessions(req, res);
  res.sendStatus(204);
});

integrationWidgetRouter.use(
  rateLimit({
    windowMs: 60_000,
    limit: 120,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: "Too many demo requests. Try again shortly." },
  }),
);

const walletSessionInput = seraApiKeyGenerationInputSchema.pick({
  owner: true, action: true, timestamp: true, signature: true,
}).extend({ label: seraApiKeyGenerationInputSchema.shape.label.default("SeraPay wallet access") }).strict();
const manageKeyInput = walletSessionInput.omit({ label: true }).extend({
  action: z.union([z.literal("list"), z.string().regex(/^revoke_(?!all$)[A-Za-z0-9_-]{1,93}$/)]),
});
const resetKeysInput = walletSessionInput.omit({ label: true }).extend({
  action: z.literal("revoke_all"), confirmRevokeAll: z.literal(true),
});

const walletActionInput = z.union([walletSessionInput, manageKeyInput, resetKeysInput]);

const invoiceLimit = rateLimit({
  windowMs: 60_000, limit: 20, standardHeaders: true, legacyHeaders: false,
  message: { error: "Too many payment link requests. Try again shortly." },
});

function demoInvoiceHandler(preflight: boolean) {
  return async (req: Request, res: Response) => {
    res.setHeader("Cache-Control", "private, no-store");
    const network = networkSchema.safeParse(req.params.network);
    const owner = evmAddressSchema.safeParse(req.body?.owner);
    if (!network.success || !owner.success ||
        (network.data === "sepolia" && !ENV.seraEnableTestnet) ||
        req.body.chainId !== (network.data === "sepolia" ? 11155111 : 1) ||
        (!preflight && typeof req.body.singleUse !== "boolean")) {
      res.status(400).json({ error: "Invalid payment link request or network." });
      return;
    }
    if (req.body.subWalletId != null || (req.body.receiverAddress != null &&
        evmAddressSchema.safeParse(req.body.receiverAddress).data !== owner.data)) {
      res.status(403).json({ error: "This payment link must use the signed-in merchant wallet." });
      return;
    }
    await withRegisteredMerchant(req, res, { walletAddress: owner.data }, async merchant => {
      Object.assign(req, { merchant });
      req.body.receiverAddress = merchant.walletAddress;
      if (preflight) await preflightMerchantPayment(req, res);
      else await issueMerchantPaymentLink(req, res);
    });
  };
}

integrationWidgetRouter.post("/:network/invoices", invoiceLimit, demoInvoiceHandler(false));

integrationWidgetRouter.get("/:network/qr-requests", readMerchantQrRequests);

integrationWidgetRouter.get("/:network/qr-requests/:id", readMerchantQrRequest);

integrationWidgetRouter.get("/:network/payment-history", readMerchantPaymentHistory);

integrationWidgetRouter.post("/:network/invoices/preflight", invoiceLimit, demoInvoiceHandler(true));

integrationWidgetRouter.all("/:network/wallet-session", async (req, res) => {
  res.setHeader("Cache-Control", "private, no-store");
  const network = networkSchema.safeParse(req.params.network);
  if (!network.success || (network.data === "sepolia" && !ENV.seraEnableTestnet)) {
    res.status(400).json({ error: "Invalid wallet session network." });
    return;
  }
  const check = req.method === "GET";
  if (!check && req.method !== "POST") {
    res.setHeader("Allow", "GET, POST");
    res.sendStatus(405);
    return;
  }
  const input = check ? balanceQuery.safeParse(req.query) : walletActionInput.safeParse(req.body);
  if (!input.success) {
    res.status(400).json({ error: "Invalid wallet session request." });
    return;
  }
  const data = input.data;
  const owner = "owner_address" in data ? data.owner_address : data.owner;
  try {
    const identity = await verifyPrivyRequest(req);
    await assertPrivyWalletOwnership(identity, owner);
  } catch (error) {
    sendPrivyAuthError(res, error);
    return;
  }
  try {
    if ("owner_address" in data) {
      replyWalletSessionStatus(req, res, network.data, owner);
    } else if ("label" in data) {
      await issueWalletClobSession(req, res, network.data, data);
    } else if ("confirmRevokeAll" in data) {
      await resetWalletClobKeys(req, res, network.data, data);
    } else {
      const keys = await manageWalletKey(network.data, data);
      if (keys) res.json({ ownerAddress: owner, network: network.data, keys });
      else res.sendStatus(204);
    }
  } catch (error) {
    const response = seraRouteErrorResponse(error);
    const code = walletKeyErrorCode(error);
    res.status(response.status).json(code ? { code } : response.body);
  }
});

async function forwardWidgetRequest(
  req: Request,
  res: Response,
  path: string,
  schema?:
    | typeof quoteRequest
    | typeof orderRequest
    | typeof transferRequest
    | typeof approvalRequest
    | typeof broadcastRequest
    | typeof swapRequest
    | typeof depositRequest
    | typeof placeOrderRequest
    | typeof cancelOrderRequest,
  read?: { owner: string; query?: Record<string, string> },
  publicPreview = false,
) {
  res.setHeader("Cache-Control", "private, no-store");
  const network = networkSchema.safeParse(req.params.network);
  if (!network.success || (!read && Object.keys(req.query).length > 0)) {
    res.status(400).json({ error: "Invalid demo network or request." });
    return;
  }

  if (path === "/config" || path === "/tokens") {
    const result = await getWidgetMetadata(network.data, path);
    if (res.destroyed) return;
    if (result.retryAfter) res.setHeader("Retry-After", result.retryAfter);
    res.status(result.status).json(result.body);
    return;
  }

  const chain = network.data === "live" ? 1 : 11155111;
  const base = upstreams[network.data];
  const execution = ["/swap", "/orders", "/orders/cancel", "/deposit"].includes(path) && !read;
  const directDemoSend = path === "/transfer/send" && !req.body?.checkout;
  const beforeSubmission = execution || directDemoSend ? { submitted: false } : {};
  if (network.data === "sepolia" && execution && !ENV.seraEnableTestnet) {
    res.status(400).json({ ...beforeSubmission, error: "Sepolia is disabled on this server." });
    return;
  }
  let body: object | undefined;
  let credential: string | undefined;
  let expectedHash: string | undefined;
  let checkoutRow: Awaited<ReturnType<typeof getTransactionById>>;
  let checkout: { txId: string; payer: string; chainId: number; recipient: string } | undefined;
  let ownerToAuthorize = read?.owner;
  let fundingTarget: { type: "approve" | "deposit"; address: string } | undefined;
  if (schema) {
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ ...beforeSubmission, error: "Invalid demo request." });
      return;
    }
    let owner: string;
    const input = parsed.data;
    if ("raw_tx" in input) {
      if (network.data === "sepolia" && !ENV.seraEnableTestnet) {
        res.status(400).json({ ...beforeSubmission, error: "Sepolia is disabled on this server." });
        return;
      }
      try {
        const raw = input.raw_tx as `0x02${string}`;
        const tx = parseTransaction(raw);
        if (
          tx.type !== "eip1559" || tx.chainId !== chain || !tx.to || !tx.data ||
          (tx.value ?? 0n) !== 0n || tx.accessList?.length
        ) throw new Error();
        owner = (await recoverTransactionAddress({ serializedTransaction: raw })).toLowerCase();
        if (path === "/transfer/send") {
          if (tx.data.length !== 138 || tx.data.slice(0, 10) !== "0xa9059cbb") throw new Error();
        } else if (tx.data.slice(0, 10) === "0x095ea7b3") {
          const approval = decodeFunctionData({ abi: erc20Abi, data: tx.data });
          if (tx.data.length !== 138 || approval.functionName !== "approve") throw new Error();
          fundingTarget = { type: "approve", address: approval.args[0].toLowerCase() };
        } else {
          if (!isOwnDeposit(tx.data, owner)) throw new Error();
          fundingTarget = { type: "deposit", address: tx.to.toLowerCase() };
        }
        expectedHash = keccak256(raw);
        if (input.checkout) {
          if (path !== "/transfer/send") throw new Error();
          const decoded = decodeFunctionData({ abi: erc20Abi, data: tx.data });
          if (decoded.functionName !== "transfer") throw new Error();
          const [recipient, units] = decoded.args;
          const { txId, authorization } = input.checkout;
          if (!matchesDirectCheckout(authorization, {
            txId, chainId: tx.chainId, payer: owner, token: tx.to, recipient, units: units.toString(),
          })) throw new Error();
          checkout = { txId, payer: owner, chainId: tx.chainId, recipient };
        }
      } catch {
        res
          .status(400)
          .json({ ...beforeSubmission, error: "Invalid signed transaction for this operation." });
        return;
      }
    } else {
      owner =
        "owner" in input
          ? input.owner
          : "owner_address" in input
            ? input.owner_address
            : input.from_address;
    }
    if (publicPreview && owner !== publicPreviewOwner) {
      res.status(400).json({ error: "Use the public preview address for estimates." });
      return;
    }
    if (!publicPreview) ownerToAuthorize = owner;
    body = "raw_tx" in input ? { raw_tx: input.raw_tx } : input;
    if (path === "/transfer" && "from_address" in input && "checkout" in input && input.checkout) {
      const { txId, authorization } = input.checkout;
      const payer = input.from_address.toLowerCase();
      if (!matchesDirectCheckout(authorization, { txId, chainId: chain, payer, token: input.token, recipient: input.to, units: input.amount })) {
        res.status(400).json({ error: "The transfer does not match this checkout." });
        return;
      }
      checkout = { txId, chainId: chain, recipient: input.to, payer };
      body = { token: input.token, to: input.to, amount: input.amount, from_address: input.from_address };
    }
    if (path === "/approve" && "spender" in input) {
      fundingTarget = { type: "approve", address: input.spender };
    }
  }
  if (ownerToAuthorize) {
    try {
      const identity = await verifyPrivyRequest(req);
      await assertPrivyWalletOwnership(identity, ownerToAuthorize);
    } catch (error) {
      sendPrivyAuthError(res, error, directDemoSend ? beforeSubmission : undefined);
      return;
    }
    if (path === "/swap") {
      const reviewed = reviewedSwapBody(swapRequest.parse(body), chain, Math.floor(Date.now() / 1000));
      if (!reviewed) {
        res.status(409).json({ ...beforeSubmission, error_code: "QUOTE_STALE", error: "Review a fresh quote and its token authorization." });
        return;
      }
      body = reviewed;
    }
    if (checkout) {
      let tx: Awaited<ReturnType<typeof getTransactionById>>;
      try {
        tx = await getTransactionById(checkout.txId);
      } catch {
        res.status(503).json({ error: "Payment tracking is temporarily unavailable." });
        return;
      }
      if (!tx || isSeraSwapTransactionRecord(tx) || Number(tx.chainId) !== checkout.chainId ||
          tx.toAddress.toLowerCase() !== checkout.recipient.toLowerCase() || tx.verified !== 0 ||
          tx.fromAddress?.toLowerCase() !== checkout.payer) {
        res.status(409).json({ error: "The signed transfer does not belong to this checkout." });
        return;
      }
      if (expectedHash && tx.status === "confirming" && tx.txHash?.toLowerCase() === expectedHash && tx.fromAddress?.toLowerCase() === checkout.payer) {
        res.json({ tx_hash: expectedHash });
        return;
      }
      const replay = expectedHash && tx.status === "confirming" && !tx.txHash && directBroadcastHash(tx.notes) === expectedHash;
      if (!replay && (tx.status !== "pending" || tx.txHash || Date.now() - new Date(tx.createdAt).getTime() > 5 * 60_000)) {
        res.status(409).json({ error: "This checkout is no longer awaiting a transfer." });
        return;
      }
      checkoutRow = tx;
    }
    if (
      read || ["/deposit", "/approve", "/transfer", "/transfer/send", "/tx/send"].includes(path)
    ) {
      try {
        credential = readWalletClobCredential(req, network.data, ownerToAuthorize);
        if (!credential) {
          res.status(409).json({ ...beforeSubmission, code: "CLOB_CREDENTIAL_REQUIRED" });
          return;
        }
        // Fill rows alone cannot establish who owns the credential or the order.
        if (path.startsWith("/fills/")) {
          const verified = await verifySeraApiCredential(base, credential);
          if (verified.unavailable) {
            res.status(503).json({ ...beforeSubmission, error: "Wallet access verification unavailable." });
            return;
          }
          if (!verified.ok || verified.ownerAddress?.toLowerCase() !== ownerToAuthorize) {
            invalidateWalletClobSession(req, res, network.data, ownerToAuthorize);
            res.status(409).json({ ...beforeSubmission, code: "CLOB_CREDENTIAL_REQUIRED" });
            return;
          }
        }
      } catch {
        res
          .status(503)
          .json({ ...beforeSubmission, error: "Wallet credential lookup unavailable" });
        return;
      }
    }
  }

  if (res.destroyed) return;
  const abort = new AbortController();
  const onClose = () => abort.abort();
  res.once("close", onClose);
  try {
    if (checkoutRow?.qrRequestId && checkoutRow.status === "pending") {
      let deadline: unknown;
      try {
        const qr = await getMerchantQrRequestById(checkoutRow.qrRequestId);
        if (!qr || qr.merchantId !== checkoutRow.merchantId || qr.chainId !== checkoutRow.chainId) throw new Error("Missing QR");
        deadline = qr.terms.expiresAt;
      } catch {
        res.status(503).json({ ...beforeSubmission, error: "Payment link verification is temporarily unavailable." });
        return;
      }
      if (typeof deadline === "number" && deadline <= Date.now()) {
        res.status(410).json({ submitted: false, error: "This payment link has expired.", errorCode: "checkout_link_expired" });
        return;
      }
    }
    if (checkoutRow && expectedHash && !await beginDirectBroadcast(checkoutRow, expectedHash)) {
      res.status(409).json({ error: "Another submission already owns this checkout attempt." });
      return;
    }
    if (fundingTarget) {
      const config = await tradingConfig(network.data, base);
      const allowed = fundingTarget.type === "deposit"
        ? [config.seraAddress.toLowerCase()]
        : [config.vaultAddress.toLowerCase(), config.sorAddress.toLowerCase()];
      if (!allowed.includes(fundingTarget.address)) {
        res.status(400).json({ error: "The contract does not match the selected Sera network." });
        return;
      }
    }
    const query = new URLSearchParams(read?.query);
    const endpoint = base + path + (query.size ? "?" + query.toString() : "");
    // Only the protected operations above load credentials. EIP-712 writes use the signature.
    const bearer = credential;
    const write = body !== undefined;
    const timeout = AbortSignal.timeout(execution || checkout ? 25_000 : 8_000);
    const upstream = await fetch(endpoint, {
      method: write ? "POST" : "GET",
      headers: write || bearer ? {
        ...(write && { "Content-Type": "application/json" }),
        ...(bearer && { Authorization: "Bearer " + bearer }),
      } : undefined,
      body: write ? JSON.stringify(body) : undefined,
      redirect: "error",
      signal: checkout || execution ? timeout : AbortSignal.any([abort.signal, timeout]),
    });
    const data = await upstream.json().catch(() => null);
    if (bearer && ownerToAuthorize && (upstream.status === 401 || (!read && upstream.status === 403))) {
      await replyToWalletClobRejection(req, res, network.data, ownerToAuthorize, bearer, beforeSubmission);
      return;
    }
    if (!upstream.ok) {
      const error_code = tradingErrorCode(data);
      const retryAfter = upstream.headers.get("Retry-After");
      if (upstream.status === 429 && retryAfter && /^\d{1,6}$/.test(retryAfter)) {
        res.setHeader("Retry-After", retryAfter);
      }
      const rejected = path === "/orders" && write && upstream.status === 400 && isRejectedOrder(data);
      res.status(upstream.status).json({ error_code, ...(rejected && { submitted: false }) });
    } else if (expectedHash && String(data?.tx_hash ?? "").toLowerCase() !== expectedHash) {
      res.status(502).json({ error: "Sera did not acknowledge the signed transaction hash." });
    } else if (checkout && expectedHash) {
      const result = await claimDirectTransactionNotification({
        transactionId: checkout.txId, txHash: expectedHash, signedPayer: checkout.payer,
      });
      if (result.outcome !== "claimed" && result.outcome !== "already_claimed") {
        res.status(409).json({ error: "The transfer was submitted, but recording its checkout acknowledgment failed." });
        return;
      }
      res.json({ tx_hash: expectedHash });
    } else if (read && !validTradingRead(path, read.owner, data, read.query)) {
      res.status(502).json({ error: "Sera returned data for an unexpected owner or order." });
    } else if (path === "/swap/quote") {
      const config = await tradingConfig(network.data, base);
      const summary = publicPreview ? publicSwapReview : addSwapReview;
      res.json(summary(data, body, config, Math.floor(Date.now() / 1000)));
    } else if (publicPreview && path === "/orders/preview") {
      res.json(publicOrderReview(data, body));
    } else if (data === null) {
      res.status(502).json({ error: "Sera returned an invalid response." });
    } else {
      res.json(data);
    }
  } catch (error) {
    if (abort.signal.aborted) return;
    const quoteError = serializeSeraQuoteError(error);
    if (quoteError) {
      res.status(quoteError.status).json({ error_code: quoteError.body.errorCode.toUpperCase() });
    } else {
      res.status(502).json({ error: "Sera is unavailable." });
    }
  } finally {
    res.removeListener("close", onClose);
  }
}

for (const path of [
  "/config",
  "/tokens",
  "/system/time",
  "/health",
  "/markets",
]) {
  integrationWidgetRouter.get(`/:network${path}`, (req, res) => {
    void forwardWidgetRequest(req, res, path);
  });
}

const publicPreviewLimit = rateLimit({
  windowMs: 60_000, limit: 30, standardHeaders: true, legacyHeaders: false,
  message: { error_code: "SERA_RATE_LIMITED" },
});

// These unsigned, read-only actions use a disposable owner. Return only display
// fields. A connected wallet obtains a fresh, owner-verified preview before signing.
integrationWidgetRouter.post("/:network/preview/swap", publicPreviewLimit, (req, res) => {
  void forwardWidgetRequest(req, res, "/swap/quote", quoteRequest, undefined, true);
});

integrationWidgetRouter.post("/:network/preview/order", publicPreviewLimit, (req, res) => {
  void forwardWidgetRequest(req, res, "/orders/preview", orderRequest, undefined, true);
});

integrationWidgetRouter.post("/:network/swap/quote", (req, res) => {
  void forwardWidgetRequest(req, res, "/swap/quote", quoteRequest);
});

integrationWidgetRouter.post("/:network/orders/preview", (req, res) => {
  void forwardWidgetRequest(req, res, "/orders/preview", orderRequest);
});

integrationWidgetRouter.post("/:network/approve", (req, res) => {
  void forwardWidgetRequest(req, res, "/approve", approvalRequest);
});

for (const path of ["/transfer/send", "/tx/send"]) {
  integrationWidgetRouter.post("/:network" + path, (req, res) => {
    void forwardWidgetRequest(req, res, path, broadcastRequest);
  });
}

integrationWidgetRouter.post("/:network/transfer", (req, res) => {
  void forwardWidgetRequest(req, res, "/transfer", transferRequest);
});

integrationWidgetRouter.get("/:network/balances", async (req, res) => {
  res.setHeader("Cache-Control", "private, no-store");
  const network = networkSchema.safeParse(req.params.network);
  const query = balanceQuery.safeParse(req.query);
  if (!network.success || !query.success) {
    res.status(400).json({ error: "Invalid balance request." });
    return;
  }
  const owner = query.data.owner_address;
  try {
    const identity = await verifyPrivyRequest(req);
    await assertPrivyWalletOwnership(identity, owner);
  } catch (error) {
    sendPrivyAuthError(res, error);
    return;
  }
  if (res.destroyed) return;
  const controller = new AbortController();
  const onClose = () => controller.abort();
  res.once("close", onClose);
  try {
    const credential = readWalletClobCredential(req, network.data, owner);
    const snapshot = await getWidgetBalances(
      network.data,
      upstreams[network.data],
      owner,
      controller.signal,
      credential,
    );
    if (!snapshot) {
      if (credential) await replyToWalletClobRejection(req, res, network.data, owner, credential);
      else res.status(409).json({ code: "CLOB_CREDENTIAL_REQUIRED" });
      return;
    }
    res.json(snapshot);
  } catch (error) {
    if (controller.signal.aborted) return;
    if (error instanceof BalanceRateLimitError) {
      if (error.retryAfter && /^\d{1,6}$/.test(error.retryAfter)) {
        res.setHeader("Retry-After", error.retryAfter);
      }
      res.status(429).json({ error: "Sera is busy. Try again shortly." });
    } else {
      res.status(503).json({ error: "Balances temporarily unavailable." });
    }
  } finally {
    res.off("close", onClose);
  }
});

for (const [path, schema] of [
  ["/swap", swapRequest], ["/orders", placeOrderRequest],
  ["/orders/cancel", cancelOrderRequest], ["/deposit", depositRequest],
] as const) {
  integrationWidgetRouter.post("/:network" + path, (req, res) => {
    void forwardWidgetRequest(req, res, path, schema);
  });
}

const pageOptions = {
  limit: z.string().regex(/^[1-9]\d{0,2}$/).refine(value => Number(value) <= 500).optional(),
  offset: z.string().regex(/^(0|[1-9]\d{0,8})$/).optional(),
};

const fillQuery = balanceQuery.extend(pageOptions);

const orderSearch = fillQuery.extend({
  type: z.literal("swap"), from_token: evmAddressSchema, to_token: evmAddressSchema,
  created_after: z.iso.datetime(), created_before: z.iso.datetime(),
}).refine(value => Date.parse(value.created_after) <= Date.parse(value.created_before));

const orderListQuery = z.union([
  fillQuery.extend({ type: z.enum(["swap", "limit"]) }),
  orderSearch,
]);

const metadataQuery = z.strictObject({
  owner: evmAddressSchema, token: evmAddressSchema, spender: evmAddressSchema, amount: rawUnits,
});

integrationWidgetRouter.get("/:network/orders", (req, res) => {
  const parsed = orderListQuery.safeParse(req.query);
  if (!parsed.success) { res.status(400).json({ error: "Invalid order search." }); return; }
  void forwardWidgetRequest(req, res, "/orders", undefined, { owner: parsed.data.owner_address, query: parsed.data });
});

for (const resource of ["orders", "fills"] as const) {
  integrationWidgetRouter.get(`/:network/${resource}/:id`, (req, res) => {
    const parsed = (resource === "fills" ? fillQuery : balanceQuery).safeParse(req.query);
    if (!/^[a-zA-Z0-9_-]{1,100}$/.test(req.params.id) || !parsed.success) {
      res.status(400).json({ error: "Invalid order or fill lookup." }); return;
    }
    const { owner_address: owner, ...query } = parsed.data;
    void forwardWidgetRequest(req, res, `/${resource}/${req.params.id}`, undefined, { owner, query });
  });
}

integrationWidgetRouter.get("/:network/permit/metadata", (req, res) => {
  const parsed = metadataQuery.safeParse(req.query);
  if (!parsed.success) { res.status(400).json({ error: "Invalid allowance lookup." }); return; }
  void forwardWidgetRequest(req, res, "/permit/metadata", undefined, { owner: parsed.data.owner, query: parsed.data });
});
