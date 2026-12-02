import { saveIssuedQr } from "./merchant-qr-issuance";
import { checkoutMerchantName } from "../../shared/merchant-name";
import { type Response } from "express";
import { seraErrorDiagnostic, seraRouteErrorResponse } from "./sera-error-response";
import { v4 as uuidv4, v5 as uuidv5 } from "uuid";
import { isDeepStrictEqual } from "node:util";
import { parseUnits } from "viem";
import { z, ZodError } from "zod";
import { ENV } from "./_core/env";
import { acceptPaymentLinkInputSchema } from "../../shared/demo/gateway";
import { getMerchantQrRequestById, MerchantQrStorageError, getPaymentIntentById } from "./db";
import { assertCheckoutTokenIdentity, resolveAcceptCheckoutTokens } from "./payment-routes";
import { SeraQuoteValidationError } from "./sera-swap-quote";
import { screenWalletAddress } from "./compliance";
import { CheckoutPayloadError, signCheckoutPayload, verifyCheckoutPayload } from "./checkout-payload";
import { isOpenAmountIntent } from "./payment-binding";
import { SeraApiError, type SeraToken } from "./sera-api";

function validationError(res: any, error: unknown) {
  if (error instanceof SeraApiError && error.status === 400) {
    res.status(400).json({ error: error.message });
    return true;
  }
  if (error instanceof ZodError) {
    res.status(400).json({ error: error.issues[0]?.message ?? "Invalid request" });
    return true;
  }
  return false;
}

function safeGatewayLog(scope: string, error: unknown) {
  console.error(`[gateway/${scope}] failed`, seraErrorDiagnostic(error));
}

function getPublicBaseUrl(req: any): string {
  const configured = ENV.paymentBaseUrl;
  if (configured) return configured.replace(/\/+$/, "");
  return `${req.protocol}://${req.get("host")}`;
}

function paymentIntentToJson(intent: any) {
  return {
    id: intent.id,
    merchantId: intent.merchantId,
    subWalletId: intent.subWalletId,
    amount: isOpenAmountIntent(intent) ? null : intent.amount,
    coin: intent.coin,
    receiverAddress: intent.receiverAddress,
    chainId: intent.chainId,
    customerEmail: intent.customerEmail,
    customerName: intent.customerName,
    description: intent.description,
    metadata: intent.metadata ? JSON.parse(intent.metadata) : null,
    checkoutUrl: intent.checkoutUrl,
    status: intent.status,
    expiresAt: intent.expiresAt,
    createdAt: intent.createdAt,
    updatedAt: intent.updatedAt,
  };
}

const linkExpiryTimestamp = z.iso.datetime({ offset: true });

function acceptLinkToken(token: SeraToken, amount: string | undefined, selected: unknown) {
  if (selected !== undefined) assertCheckoutTokenIdentity(selected, token);
  if (amount !== undefined && ((amount.split(".")[1]?.length ?? 0) > token.decimals || parseUnits(amount, token.decimals) >= 2n ** 256n)) {
    throw new SeraQuoteValidationError("invalid_request", "Invalid amount for the selected token.");
  }
  return { address: token.address.toLowerCase(), decimals: token.decimals };
}

export async function issueMerchantPaymentLink(req: any, res: Response) {
  try {
    const input = acceptPaymentLinkInputSchema.parse(req.body);
    if (req.body.payToken !== undefined && !input.payCoin) {
      res.status(400).json({ error: "A suggested token contract requires a customer payment token." });
      return;
    }
    if (req.body.expiresAt !== undefined) linkExpiryTimestamp.parse(req.body.expiresAt);
    const receiverAddress = req.merchant.walletAddress.toLowerCase();
    if (input.subWalletId || (input.receiverAddress && input.receiverAddress !== receiverAddress)) {
      res.status(403).json({ error: "This payment link must use the signed-in merchant wallet" });
      return;
    }
    const compliance = await screenWalletAddress(receiverAddress, "recipient_wallet", req.merchant.id);
    if (compliance.blocked) {
      res.status(503).json({ error: compliance.message, errorCode: "screening_unavailable", compliance });
      return;
    }
    const id = input.requestId ? uuidv5(req.merchant.id + ":" + input.requestId, uuidv5.URL) : uuidv4();
    const savedQr = input.requestId ? await getMerchantQrRequestById(id) : undefined;
    const existing = input.singleUse !== false && input.requestId ? await getPaymentIntentById(id) : undefined;
    const savedUrl = savedQr?.checkoutUrl ?? existing?.checkoutUrl;
    const savedTerms = savedUrl ? verifyCheckoutPayload(new URL(savedUrl).pathname.slice("/pay/demo/".length)) : null;
    let tokenTerms = {};
    if (savedTerms) {
      if (req.body.receiveToken !== undefined) assertCheckoutTokenIdentity(savedTerms.receiveToken, req.body.receiveToken);
      if (req.body.payToken !== undefined) assertCheckoutTokenIdentity(savedTerms.payToken, req.body.payToken);
      tokenTerms = { receiveToken: savedTerms.receiveToken, payToken: savedTerms.payToken };
    } else {
      const { receive, pay } = await resolveAcceptCheckoutTokens(input.chainId, input.coin, input.payCoin);
      tokenTerms = {
        receiveToken: acceptLinkToken(receive, input.amount, req.body.receiveToken),
        ...(input.payCoin && { payToken: acceptLinkToken(pay, input.payAmount, req.body.payToken) }),
      };
    }
    const payload = {
      ...tokenTerms,
      receiverAddress,
      receiveCoin: input.coin,
      amount: input.amount,
      ...(input.payCoin ? { payCoin: input.payCoin, payAmount: input.payAmount } : {}),
      chainId: input.chainId,
      ...checkoutMerchantName(req.merchant),
      merchantWallet: req.merchant.walletAddress,
      description: input.description || undefined,
      expiresAt: input.expiresAt?.getTime(),
      singleUse: input.singleUse ?? true,
      paymentIntentId: input.singleUse === false ? undefined : id,
      requiresPayerLogin: true,
      qrRequestId: id,
      _n: id,
    };
    const checkoutUrl = savedUrl ?? `${getPublicBaseUrl(req)}/pay/demo/${signCheckoutPayload(payload)}`;

    if (input.singleUse === false) {
      const qr = await saveIssuedQr(id, req.merchant.id, payload, checkoutUrl);
      res.status(201).json({ checkoutUrl: qr.checkoutUrl, qrRequestId: qr.id });
      return;
    }
    const record = {
      id,
      merchantId: req.merchant.id,
      subWalletId: null,
      // The existing ledger requires a numeric minimum. Only the signed
      // checkout's absence of an amount authorizes a payer-entered amount.
      amount: input.amount ?? "0",
      coin: input.coin,
      receiverAddress,
      chainId: input.chainId,
      customerEmail: input.customerEmail || null,
      customerName: input.customerName || null,
      description: input.description || null,
      metadata: input.metadata ? JSON.stringify(input.metadata) : null,
      checkoutUrl,
      status: "open" as const,
      expiresAt: input.expiresAt ?? null,
    };
    try {
      await saveIssuedQr(id, req.merchant.id, payload, checkoutUrl, record);
    } catch (error) {
      // An older installation still limits this specific column to 1,024 characters.
      if (checkoutUrl.length > 1024 && error instanceof Error && "code" in error &&
        error.code === "22001" && error.message.includes("character varying(1024)")) {
        res.status(503).json({
          error: "This single-use link is too long for this checkout. Shorten the reference or contact the site operator.",
          errorCode: "single_use_link_storage_limit",
        });
        return;
      }
      throw error;
    }

    const intent = await getPaymentIntentById(id);
    if (!intent) throw new Error("Payment intent was not created");
    const originalTerms = input.requestId && verifyCheckoutPayload(new URL(intent.checkoutUrl).pathname.slice("/pay/demo/".length));
    if (originalTerms && originalTerms.receiveToken) {
      // A retry can reuse an issued link during an outage. If a browser sends
      // different token details under the same request ID, refuse the change.
      if (req.body.receiveToken !== undefined) assertCheckoutTokenIdentity(originalTerms.receiveToken, req.body.receiveToken);
      if (req.body.payToken !== undefined) assertCheckoutTokenIdentity(originalTerms.payToken, req.body.payToken);
    }
    if (input.requestId && (
      !originalTerms || originalTerms.payCoin !== input.payCoin ||
      (input.payAmount ? typeof originalTerms.payAmount !== "string" || parseUnits(originalTerms.payAmount, 6) !== parseUnits(input.payAmount, 6) : originalTerms.payAmount !== undefined) ||
      intent.merchantId !== record.merchantId || intent.chainId !== record.chainId ||
      intent.receiverAddress.toLowerCase() !== receiverAddress.toLowerCase() ||
      intent.coin !== record.coin || (input.amount === undefined
        ? !isOpenAmountIntent(intent)
        : originalTerms.amount === undefined || parseUnits(intent.amount, 18) !== parseUnits(input.amount, 18)) ||
      intent.subWalletId !== record.subWalletId || intent.description !== record.description ||
      intent.customerName !== record.customerName || intent.customerEmail !== record.customerEmail ||
      !isDeepStrictEqual(intent.metadata ? JSON.parse(intent.metadata) : null, input.metadata ?? null) ||
      intent.expiresAt?.getTime() !== input.expiresAt?.getTime()
    )) {
      res.status(409).json({ error: "Invoice terms differ from the original request" });
      return;
    }
    res.status(201).json({ paymentIntent: paymentIntentToJson(intent), checkoutUrl: intent.checkoutUrl, qrRequestId: id });
  } catch (error) {
    if (error instanceof CheckoutPayloadError) { res.status(error.status).json({ error: error.message }); return; }
    if (error instanceof MerchantQrStorageError || (error as { code?: string })?.code === "42P01") {
      res.status(503).json({ error: "Payment request storage is unavailable. Please try again shortly." }); return;
    }
    if (error instanceof SeraQuoteValidationError) {
      const response = seraRouteErrorResponse(error);
      res.status(response.status).json(response.body);
      return;
    }
    if (validationError(res, error)) return;
    safeGatewayLog("payments/create", error);
    res.status(500).json({ error: "Internal server error" });
  }
}
