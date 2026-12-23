import { z } from "zod";
import { customMerchantName, publicMerchantName } from "../../shared/merchant-name";
import { publicPreviewOwner } from "../../shared/integration-widget";
import {
  amountStringSchema,
  directCheckoutLimitMessage,
  exceedsDirectCheckoutLimit,
} from "../../shared/demo/gateway";
import { paymentChainId } from "../../shared/payment-networks";
import { Router, Request, Response } from "express";
import crypto from "crypto";
import { getSeraPublicErrorCode, getSeraPublicErrorMessage } from "../../shared/demo/sera-errors";
import { swapAdmissionRejection, swapDiagnosticDetail } from "./sera-swap-rejection";
import {
  publicSeraFailure,
  publicSeraSubmissionResult,
  seraErrorDiagnostic,
  seraRouteErrorResponse,
} from "./sera-error-response";
import { assertPublicHttpUrl } from "../url-guard";
import { v4 as uuidv4 } from "uuid";
import { verifyTypedData } from "viem";
import { sepolia, mainnet } from "viem/chains";
import {
  getMerchantByWallet,
  getApiKeyConfigRecord,
  getMerchantByStoreAddress,
  getMerchantById,
  createMerchant,
  setMerchantRegistrationName,
  MerchantNameSchemaUnavailableError,
  updateMerchant,
  updateUserNameByWallet,
  upsertUser,
  createTransaction,
  createDirectTransactionWithReservation,
  getTransactionById,
  getActiveSeraSwapTransactionByCheckoutAttemptKey,
  hasActiveDirectCheckout,
  canClaimMenuOrderForSeraSubmission,
  canClaimPaymentIntentForSeraSubmission,
  claimDirectTransactionCancellation,
  updateSeraSwapLifecycle,
  refreshSeraSwapQuote,
  claimSeraSwapSubmission,
  claimSeraSwapCancellation,
  reopenSeraSwapAfterStaleRejection,
  claimSeraSwapSettlementConfirmation,
  claimSeraSwapPostNetworkUpdate,
  prepareSeraSwapOutcomeSync,
  completeSeraSwapOutcomeSync,
  getMerchantTransactions,
  getPendingTransactions,
  getPendingSeraSwapTransactions,
  getRecentPendingSeraSwapTransactions,
  getUnsyncedSeraSwapOutcomes,
  deferSeraSwapOutcomeSync,
  createWebhookLog,
  getTransactionsByFromAddress,
  listSubWallets,
  getSubWalletByAddress,
  getPaymentIntentById,
  getMerchantQrRequestById,
  getMenuOrderById,
} from "./db";
import { screenWalletAddress } from "./compliance";
import { ENV } from "./_core/env";
import { PrivyAuthError, assertPrivyWalletOwnership, sendPrivyAuthError, verifyPrivyRequest } from "./_core/privy";
import { isR2StorageConfigured, storagePut } from "../storage";
import { invalidateWalletClobSession, readWalletClobCredential } from "./clob-wallet-session";
import { encryptedMerchantCredential } from "./merchant-clob-keys";
import { decryptSecret } from "../secret-vault";
import { hashSeraIntentStruct, SERA_INTENT_TYPES, type SeraIntentMessage } from "../sera-intent";
import {
  PaymentBindingError,
  assertAmountMatchesReference,
  assertMenuOrderBindable,
  assertPaymentIntentBindable,
  isOpenAmountIntent,
  sameMicroAmount,
} from "./payment-binding";
import { signDirectCheckout } from "./direct-checkout-binding";
import { CheckoutPayloadError, isCheckoutSigningReady, verifyCheckoutPayload } from "./checkout-payload";
import { isSeraSwapTransactionRecord } from "../payment-transaction-kind";
import { bindInvoiceReference } from "./merchant-invoice-reference";
import {
  SeraQuoteValidationError,
  solveSeraFixedOutputQuote,
  toSeraPreflightSummary,
  validateSeraDeploymentConfig,
  type SeraFixedOutputPolicy,
  type SeraSwapQuoteRequest,
} from "./sera-swap-quote";
import { validateSeraSettledOrder, verifySeraSettledFills } from "./sera-settlement";
import { deriveSeraCheckoutAttemptKey } from "../sera-checkout-attempt";
import {
  DEFAULT_SERA_API_BASE_URL,
  DEFAULT_SERA_API_TESTNET_BASE_URL,
  SeraApiError,
  callSeraApi,
  getSeraFxRate,
  getSeraTokens,
  normalizeSeraBaseUrl,
  verifySeraApiCredential,
  type SeraToken,
} from "./sera-api";
import type { Merchant, Transaction } from "../../drizzle/demo-schema";

export const paymentRouter = Router();

const PENDING_TRANSACTION_CANCEL_AFTER_MS = 5 * 60 * 1000;

const SERA_TESTNET_CHAIN_ID = sepolia.id;

const SERA_MAINNET_CHAIN_ID = mainnet.id;

const COIN_SYMBOL_RE = /^[A-Z0-9]{2,20}$/;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/** The feature demos enable Sepolia independently of the merchant storefront. */
function isTestnetChainEnabled(chainId?: number | null): boolean {
  return chainId === SERA_TESTNET_CHAIN_ID && ENV.seraEnableTestnet;
}

function getSeraApiBaseUrlForChain(chainId?: number | null): string {
  if (chainId == null || chainId === SERA_MAINNET_CHAIN_ID) return DEFAULT_SERA_API_BASE_URL;
  if (isTestnetChainEnabled(chainId)) return DEFAULT_SERA_API_TESTNET_BASE_URL;
  throw new Error("The requested Sera network is unavailable.");
}

type SeraRouteParams = SeraIntentMessage;

type SeraSwapQuote = {
  uuid?: string | number;
  route_params?: SeraRouteParams;
  routeParams?: SeraRouteParams;
  permit?: unknown;
  expires_at?: string | number;
  [key: string]: unknown;
};

type SeraSystemTimeResponse = {
  timestamp?: number;
};

function getSeraPreflightProbeAddress(): `0x${string}` {
  const address = (ENV.seraPreflightProbeAddress || publicPreviewOwner).trim().toLowerCase();
  if (!/^0x[0-9a-f]{40}$/.test(address) || /^0x0{40}$/.test(address)) {
    throw new SeraQuoteValidationError(
      "invalid_config",
      "SERA_PREFLIGHT_PROBE_ADDRESS must be a non-zero EVM address",
      { field: "SERA_PREFLIGHT_PROBE_ADDRESS" },
    );
  }
  return address as `0x${string}`;
}

function getSeraFixedOutputPolicy(): SeraFixedOutputPolicy | undefined {
  const policy: SeraFixedOutputPolicy = {};
  const maxGasCostUsd = ENV.seraMaxGasCostUsd.trim();
  if (maxGasCostUsd) {
    if (!/^\d+(?:\.\d+)?$/.test(maxGasCostUsd)) {
      throw new SeraQuoteValidationError(
        "invalid_config",
        "SERA_MAX_GAS_COST_USD must be a non-negative decimal",
        { field: "SERA_MAX_GAS_COST_USD" },
      );
    }
    policy.maxGasCostUsd = maxGasCostUsd;
  }

  const maxInputDeviation = ENV.seraMaxQuoteInputDeviationBps.trim();
  if (maxInputDeviation) {
    const bps = Number(maxInputDeviation);
    if (!/^\d+$/.test(maxInputDeviation) || !Number.isSafeInteger(bps) || bps > 1_000_000) {
      throw new SeraQuoteValidationError(
        "invalid_config",
        "SERA_MAX_QUOTE_INPUT_DEVIATION_BPS must be an integer from 0 to 1000000",
        { field: "SERA_MAX_QUOTE_INPUT_DEVIATION_BPS" },
      );
    }
    policy.maxInputIncreaseBps = bps;
  }
  return Object.keys(policy).length > 0 ? policy : undefined;
}

async function getSeraServerTimestamp(baseUrl: string, merchantId?: string | null): Promise<number> {
  const response = await callSeraApi<SeraSystemTimeResponse>({
    baseUrl,
    path: "/system/time",
    authMode: "none",
    merchantId,
  });
  const timestamp = Number(response.timestamp);
  if (!Number.isInteger(timestamp) || timestamp <= 0) {
    throw new Error("Sera /system/time did not return a valid timestamp");
  }
  return timestamp;
}

// In-memory SSE clients: txId → Set<Response>
const sseClients = new Map<string, Set<Response>>();

function notifySseClients(txId: string, data: object) {
  const clients = sseClients.get(txId);
  if (!clients) return;
  const payload = `data: ${JSON.stringify(data)}\n\n`;
  for (const res of Array.from(clients)) {
    try { res.write(payload); } catch { clients.delete(res); }
  }
}

// ─── Merchant endpoints ───────────────────────────────────────────────────────

function sendMerchantWriteError(res: Response, error: unknown) {
  if (error instanceof Error && "code" in error && error.code === "DATABASE_UNAVAILABLE") {
    res.status(503).json({
      error: "Merchant services are temporarily unavailable. Try again shortly.",
      errorCode: "DEMO_STORAGE_UNAVAILABLE",
    });
    return;
  }
  if (error instanceof MerchantNameSchemaUnavailableError) {
    res.status(503).json({ error: error.message, errorCode: "MERCHANT_NAME_SCHEMA_REQUIRED" });
    return;
  }
  logSeraOperationFailure("payment-route", error);
  res.status(500).json({ error: "Internal server error" });
}

export async function withRegisteredMerchant(
  req: Request,
  res: Response,
  registration: { walletAddress?: unknown; name?: unknown },
  onRegistered: (merchant: Merchant, userId: string, isNew: boolean) => void | Promise<void>,
) {
  res.setHeader("Cache-Control", "private, no-store");
  try {
    const identity = await verifyPrivyRequest(req);
    const { walletAddress, name: rawName } = registration;
    if (!walletAddress || typeof walletAddress !== "string" || !/^0x[0-9a-fA-F]{40}$/.test(walletAddress)) {
      res.status(400).json({ error: "Invalid walletAddress" }); return;
    }
    const addr = walletAddress.toLowerCase();
    const name = typeof rawName === "string" ? rawName.trim().slice(0, 120) : "";
    const walletOwnership = await assertPrivyWalletOwnership(identity, addr);
    await upsertUser({
      openId: identity.userId,
      email: identity.email,
      loginMethod: "privy",
      privyWallet: walletOwnership.privyWallet,
      userWallet: walletOwnership.userWallet,
      walletType: walletOwnership.walletType,
      lastSignedIn: new Date(),
    });
    const compliance = await screenWalletAddress(addr, "merchant_wallet");
    if (compliance.blocked) {
      res.status(503).json({ error: compliance.message, errorCode: "screening_unavailable", compliance });
      return;
    }
    // A returning login can supply a first business name but must preserve a name saved in Settings.
    async function finishExisting(merchant: Merchant) {
      if (name && !merchant.nameIsCustom &&
        (!customMerchantName(merchant.name, addr) || (merchant.nameIsCustom === false && name === merchant.name))) {
        await setMerchantRegistrationName(merchant.id, addr, merchant.name, name);
        const updated = await getMerchantById(merchant.id);
        if (!updated) throw new Error("Merchant profile could not be read");
        if (updated.name === name) await updateUserNameByWallet(addr, name);
        merchant = updated;
      }
      await onRegistered(merchant, identity.userId, false);
    }
    const existing = await getMerchantByWallet(addr);
    if (existing) {
      await finishExisting(existing);
      return;
    }
    const id = uuidv4();
    const apiKey = "sk_" + crypto.randomBytes(32).toString("hex");
    try {
      await createMerchant({ id, walletAddress: addr, name, ...(name && { nameIsCustom: true }), apiKey, receiveCoin: "USDC" });
    } catch (creationError) {
      const concurrent = await getMerchantByWallet(addr);
      if (!concurrent) throw creationError;
      await finishExisting(concurrent);
      return;
    }
    const merchant = await getMerchantById(id);
    if (!merchant) throw new Error("Merchant registration could not be read");
    if (name) await updateUserNameByWallet(addr, name);
    await onRegistered(merchant, identity.userId, true);
  } catch (e) {
    if (e instanceof PrivyAuthError) { sendPrivyAuthError(res, e); return; }
    sendMerchantWriteError(res, e);
  }
}

const LOGO_DATA_URI_RE = /^data:image\/(png|jpeg|jpg|gif|webp|svg\+xml);base64,([A-Za-z0-9+/=]+)$/;

const LOGO_URL_RE = /^https:\/\/[\w.-]+(?:\/[\w./%+~-]*)?(?:\?[\w=&.%+-]*)?$/;

const MAX_IMAGE_UPLOAD_BYTES = 10 * 1024 * 1024;

async function normalizeLogoDataInput(logoData: unknown, merchantId: string): Promise<string | null> {
  if (logoData === null || logoData === "") return null;
  if (typeof logoData !== "string") throw new Error("Invalid logoData: must be an image data URI or HTTPS URL");
  if (LOGO_URL_RE.test(logoData)) return logoData.slice(0, 2048);

  const match = logoData.match(LOGO_DATA_URI_RE);
  if (!match) throw new Error("Invalid logoData: must be a valid image data URI or HTTPS URL");
  const buffer = Buffer.from(match[2], "base64");
  if (buffer.length > MAX_IMAGE_UPLOAD_BYTES) throw new Error("Invalid logoData: max 10 MB");
  if (!isR2StorageConfigured()) return logoData;

  const mimeSubtype = match[1];
  const contentType = `image/${mimeSubtype}`;
  const fileKey = `merchant-logos/${merchantId}/${crypto.createHash("sha256").update(buffer).digest("hex")}`;
  const { url } = await storagePut(fileKey, buffer, contentType);
  return url;
}

const brandingColor = z.string().trim().regex(/^#(?:[0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})$/i)
  .transform(color => color.length === 4 ? "#" + [...color.slice(1)].map(digit => digit + digit).join("") : color);

const brandingStyle = z.enum(["classic", "rounded", "dots", "classy", "classy-rounded"])
  .transform(style => style === "classy" ? "classy-rounded" : style);

const brandingUpdate = z.strictObject({
  name: z.string().trim().max(120).optional(),
  logoData: z.string().nullable().optional(),
  qrFgColor: brandingColor.optional(),
  qrBgColor: brandingColor.optional(),
  qrStyle: brandingStyle.optional(),
  qrMode: z.enum(["standard", "advanced"]).optional(),
}).refine(fields => Object.keys(fields).length > 0);

function merchantBranding(walletAddress: string, merchant?: Merchant) {
  return {
    walletAddress,
    name: publicMerchantName(merchant?.name, walletAddress, merchant?.nameIsCustom),
    nameIsCustom: merchant?.nameIsCustom === true,
    logoData: merchant?.logoData ?? null,
    qrFgColor: brandingColor.safeParse(merchant?.qrFgColor).data ?? "#000000",
    qrBgColor: brandingColor.safeParse(merchant?.qrBgColor).data ?? "#ffffff",
    qrStyle: brandingStyle.safeParse(merchant?.qrStyle).data ?? "rounded",
    qrMode: merchant?.qrMode === "advanced" ? "advanced" : "standard",
  };
}

function isMerchantLogoUpload(value: string): boolean {
  const match = /^data:image\/(png|jpeg|webp);base64,([a-zA-Z0-9+/]+={0,2})$/.exec(value);
  if (!match || Buffer.byteLength(match[2], "base64") > MAX_IMAGE_UPLOAD_BYTES) return false;
  const bytes = Buffer.from(match[2].slice(0, 16), "base64");
  if (match[1] === "png") return bytes.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex"));
  if (match[1] === "jpeg") return bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
  return bytes.toString("ascii", 0, 4) === "RIFF" && bytes.toString("ascii", 8, 12) === "WEBP";
}

// The Accept workspace uses its existing wallet login. Branding is shared across networks.
paymentRouter.get("/merchant/branding/:walletAddress", async (req, res) => {
  res.setHeader("Cache-Control", "private, no-store");
  try {
    const identity = await verifyPrivyRequest(req);
    const wallet = req.params.walletAddress.toLowerCase();
    if (!/^0x[0-9a-f]{40}$/.test(wallet)) { res.status(400).json({ error: "Invalid wallet address." }); return; }
    await assertPrivyWalletOwnership(identity, wallet);
    res.json(merchantBranding(wallet, await getMerchantByWallet(wallet)));
  } catch (error) {
    if (error instanceof PrivyAuthError) { sendPrivyAuthError(res, error); return; }
    sendMerchantWriteError(res, error);
  }
});

paymentRouter.put("/merchant/branding/:walletAddress", async (req, res) => {
  const fields = brandingUpdate.safeParse(req.body);
  if (!fields.success) { res.status(400).json({ error: "Invalid merchant profile settings." }); return; }
  await withRegisteredMerchant(req, res, { walletAddress: req.params.walletAddress }, async merchant => {
    const updates = fields.data;
    if (updates.logoData && updates.logoData !== merchant.logoData && !isMerchantLogoUpload(updates.logoData)) {
      res.status(400).json({ error: "Use a PNG, JPG, or WebP image up to 10 MB." }); return;
    }
    if (updates.logoData !== undefined && updates.logoData !== merchant.logoData) {
      updates.logoData = await normalizeLogoDataInput(updates.logoData, merchant.id);
    }
    await updateMerchant(merchant.id, {
      ...updates,
      ...(updates.name !== undefined && { nameIsCustom: Boolean(updates.name) }),
    }, merchant.walletAddress);
    if (updates.name !== undefined) await updateUserNameByWallet(merchant.walletAddress, updates.name);
    const saved = await getMerchantById(merchant.id);
    if (!saved) throw new Error("Merchant settings could not be read");
    res.json(merchantBranding(merchant.walletAddress, saved));
  });
});

paymentRouter.get("/merchant/public/:address?", async (req, res) => {
  try {
    const address = ((req.params.address || req.query.address) as string)?.toLowerCase();
    if (!address || !/^0x[0-9a-fA-F]{40}$/.test(address)) {
      res.status(400).json({ error: "Invalid address" }); return;
    }
    let resolved: Awaited<ReturnType<typeof resolvePaymentMerchant>>;
    try {
      resolved = await resolvePaymentMerchant(address);
    } catch {
      res.status(404).json({ error: "Merchant not found" }); return;
    }
    const { merchant } = resolved;
    // Checkout revalidates its cached branding when the merchant changes it.
    res.setHeader("Cache-Control", "public, no-cache");
    res.json({
      name: publicMerchantName(merchant.name, merchant.walletAddress, merchant.nameIsCustom),
      nameIsCustom: merchant.nameIsCustom === true,
      description: (merchant as any).description,
      logoData: merchant.logoData,
      receiveCoin: merchant.receiveCoin,
      storeAddress: merchant.storeAddress,
      qrFgColor: merchant.qrFgColor,
      qrBgColor: merchant.qrBgColor,
      qrStyle: merchant.qrStyle,
      qrMode: (merchant as any).qrMode || "standard",
    });
  } catch (e) { logSeraOperationFailure("payment-route", e); res.status(500).json({ error: "Internal server error" }); }
});

// In-memory SSE clients per merchant: merchantId → Set<Response>
const merchantSseClients = new Map<string, Set<Response>>();

// ─── In-memory event buffer for polling (Cloudflare kills SSE after 100s) ──────
type MerchantEvent = { event: string; data: Record<string, unknown>; ts: number };

const merchantEventBuffer = new Map<string, MerchantEvent[]>();

const EVENT_BUFFER_TTL_MS = 5 * 60 * 1000;

// keep events for 5 minutes
function pushMerchantEvent(merchantId: string, event: string, data: Record<string, unknown>) {
  const buf = merchantEventBuffer.get(merchantId) ?? [];
  buf.push({ event, data, ts: Date.now() });
  const cutoff = Date.now() - EVENT_BUFFER_TTL_MS;
  merchantEventBuffer.set(merchantId, buf.filter(e => e.ts >= cutoff));
}

export function notifyMerchantSse(merchantId: string, data: Record<string, unknown>) {
  // Push to in-memory buffer so polling clients also get the event
  if (data.event) pushMerchantEvent(merchantId, data.event as string, data);
  // Also push to any active SSE connections
  const clients = merchantSseClients.get(merchantId);
  if (!clients) return;
  const payload = `data: ${JSON.stringify(data)}\n\n`;
  for (const res of Array.from(clients)) {
    try { res.write(payload); } catch { clients.delete(res); }
  }
}

// ─── Payment endpoints ────────────────────────────────────────────────────────

function toRawTokenAmount(amount: string, decimals: number): string {
  const normalized = amount.replace(/,/g, "").trim();
  if (!/^\d+(\.\d+)?$/.test(normalized)) throw new Error("Invalid token amount.");
  const [whole, fraction = ""] = normalized.split(".");
  if (fraction.length > decimals) {
    throw new Error(`Invalid amount. ${decimals} decimal places maximum for this token.`);
  }
  const raw = `${whole}${fraction.padEnd(decimals, "0").slice(0, decimals)}`.replace(/^0+(?=\d)/, "");
  return raw || "0";
}

function fromRawTokenAmount(raw: string | number | bigint, decimals: number): string {
  const value = BigInt(String(raw));
  const scale = 10n ** BigInt(decimals);
  const whole = value / scale;
  const fraction = value % scale;
  if (fraction === 0n) return whole.toString();
  const fractionText = fraction.toString().padStart(decimals, "0").replace(/0+$/, "");
  return `${whole}.${fractionText}`;
}

function normalizeDecimalAmount(amount: unknown): string {
  const value = String(amount ?? "").replace(/,/g, "").trim();
  if (!/^\d+(\.\d{1,6})?$/.test(value) || Number(value) <= 0) {
    throw new Error("Invalid amount. Max 6 decimals.");
  }
  return value.replace(/^0+(?=\d)/, "");
}

// Bind this payment to the exact QR that the merchant issued.
async function boundMerchantQr(request: Record<string, any>, encoded: string) {
  const archivedId = request.qrRequestId ?? (!request.orderId ? request.paymentIntentId : null);
  if (!archivedId) return undefined;
  if (typeof archivedId !== "string" || !UUID_RE.test(archivedId)) throw new CheckoutPayloadError("Invalid payment request.");
  const qr = await getMerchantQrRequestById(archivedId).catch((error: unknown) => {
    if (!request.qrRequestId && (error as { code?: string })?.code === "42P01") return undefined;
    throw new CheckoutPayloadError("Payment request storage is temporarily unavailable.", 503);
  });
  if (qr && qr.chainId === paymentChainId(request.chainId ?? SERA_MAINNET_CHAIN_ID) &&
      qr.receiverAddress.toLowerCase() === request.receiverAddress.toLowerCase() &&
      new URL(qr.checkoutUrl).pathname === "/pay/demo/" + encoded.trim()) return qr;
  if (request.qrRequestId) throw new CheckoutPayloadError("This link does not match an issued payment request.");
  return undefined;
}

async function resolvePaymentMerchant(
  merchantAddress: string,
  invoiceId?: string | null,
  signedSegment?: string,
  verifiedCheckout?: Record<string, any> | null,
  chainId?: number,
  qr?: Awaited<ReturnType<typeof boundMerchantQr>>,
) {
  const normalizedMerchantAddress = merchantAddress.toLowerCase();
  const qrRequestId = qr?.id ?? null;
  const issuingMerchantId = qr?.merchantId;
  // An issued invoice keeps its exact destination, even if the store default
  // changes or another merchant also uses this receiving address.
  if (invoiceId && signedSegment && verifiedCheckout) {
    const intent = await getBoundCheckoutIntent(verifiedCheckout, signedSegment);
    if (issuingMerchantId && intent.merchantId !== issuingMerchantId) throw new CheckoutPayloadError("Payment request owner mismatch.");
    const merchant = await getMerchantById(intent.merchantId);
    if (!merchant) throw new Error("Invoice merchant not found");
    return { merchant, toAddress: normalizedMerchantAddress, qrRequestId, intent };
  }
  if (issuingMerchantId) {
    const merchant = await getMerchantById(issuingMerchantId);
    if (!merchant) throw new CheckoutPayloadError("Payment request owner is unavailable.");
    return { merchant, toAddress: normalizedMerchantAddress, qrRequestId };
  }
  // Older reusable links issued by the merchant API carry the authenticated wallet
  // in the verified payload. They have no invoice row to look up.
  if (!invoiceId && verifiedCheckout?.singleUse === false &&
      verifiedCheckout.merchantWallet?.toLowerCase() === normalizedMerchantAddress) {
    const merchant = await getMerchantByWallet(normalizedMerchantAddress);
    if (!merchant) throw new Error("Merchant not found");
    return { merchant, toAddress: normalizedMerchantAddress, qrRequestId };
  }
  let merchant = await getMerchantByWallet(normalizedMerchantAddress) || await getMerchantByStoreAddress(normalizedMerchantAddress);
  const subWallet = merchant ? undefined : await getSubWalletByAddress(normalizedMerchantAddress);
  if (!merchant && subWallet) {
    merchant = await getMerchantById(subWallet.merchantId);
  }
  if (!merchant) throw new Error("Merchant not found");
  const toAddress = (subWallet?.address || merchant.storeAddress || merchant.walletAddress).toLowerCase();
  if (chainId && toAddress !== merchant.walletAddress.toLowerCase()) {
    const saved = (await listSubWallets(merchant.id)).filter(wallet => wallet.address.toLowerCase() === toAddress);
    if (saved.length && !saved.some(wallet => wallet.chainId === chainId)) {
      throw new CheckoutPayloadError("The receiving wallet is unavailable on this network.");
    }
  }
  return { merchant, subWallet, toAddress, qrRequestId };
}

const paymentTokenRegistryCache = new Map<string, { expiresAt: number; tokens: SeraToken[]; request?: Promise<SeraToken[]> }>();

/**
 * Our own copy of the Sera token registry, kept indefinitely once fetched.
 *
 * The fresh cache above expires in 30s and used to be *deleted* whenever Sera
 * errored, so an outage on their side erased every contract address and decimal
 * we hold — and Sera's API is demonstrably flaky. A token's address, symbol and
 * decimals are immutable, so there is no reason to ever discard them: the only
 * risk of serving a stale registry is missing a newly-listed currency, which is
 * vastly preferable to being unable to describe the currency a merchant is
 * actively taking money in.
 */
const lastKnownGoodRegistry = new Map<string, { tokens: SeraToken[]; fetchedAt: number }>();

export async function getPaymentTokenRegistry(baseUrl: string): Promise<SeraToken[]> {
  const key = normalizeSeraBaseUrl(baseUrl);
  const cached = paymentTokenRegistryCache.get(key);
  if (cached?.tokens.length && cached.expiresAt > Date.now()) return cached.tokens;
  if (cached?.request) return cached.request;

  const request = getSeraTokens(key)
    .then((registry) => {
      const tokens = registry.tokens.filter((token) => /^0x[0-9a-fA-F]{40}$/.test(token.address));
      paymentTokenRegistryCache.set(key, { tokens, expiresAt: Date.now() + 30_000 });
      if (tokens.length > 0) lastKnownGoodRegistry.set(key, { tokens, fetchedAt: Date.now() });
      return tokens;
    })
    .catch((error) => {
      paymentTokenRegistryCache.delete(key);
      // Fall back to our own copy rather than propagating Sera's outage into a
      // checkout that only needed a contract address we already had.
      const snapshot = lastKnownGoodRegistry.get(key);
      if (snapshot?.tokens.length) {
        logSeraOperationFailure("tokens/serving-cached-registry", error);
        return snapshot.tokens;
      }
      throw error;
    });
  paymentTokenRegistryCache.set(key, { tokens: cached?.tokens ?? [], expiresAt: cached?.expiresAt ?? 0, request });
  return request;
}

async function resolveSeraTokenBySymbol(baseUrl: string, symbol: string): Promise<SeraToken> {
  return findPaymentToken(await getPaymentTokenRegistry(baseUrl), symbol);
}

function findPaymentToken(registry: SeraToken[], symbol: string): SeraToken {
  const ticker = symbol.toUpperCase();
  const matches = registry.filter(item => typeof item?.symbol === "string" && item.symbol.toUpperCase() === ticker);
  const [token] = matches;
  if (!token) throw new Error(`Unsupported Sera token: ${ticker}`);
  // Checkout terms identify a currency by symbol. All matching records must
  // agree on the contract and units before we can build a payment for them.
  if (!/^0x[0-9a-f]{40}$/i.test(token.address) || /^0x0{40}$/i.test(token.address) ||
      !Number.isInteger(token.decimals) || token.decimals < 0 || token.decimals > 255 ||
      matches.some(item => typeof item.address !== "string" || item.address.toLowerCase() !== token.address.toLowerCase() ||
        item.decimals !== token.decimals ||
        (item.currency || ticker).toUpperCase() !== (token.currency || ticker).toUpperCase())) {
    throw new Error(`Unsupported Sera token: ${ticker} has conflicting or invalid registry entries on this network.`);
  }
  return token;
}

// Signed Accept links must use the current registry. The display cache may
// legitimately serve an old contract while the CLOB registry is unavailable.
export async function resolveAcceptCheckoutTokens(chainId: number, receiveCoin: string, payCoin?: string) {
  let tokens: SeraToken[];
  try {
    const registry = await getSeraTokens(getSeraApiBaseUrlForChain(chainId));
    if (!Array.isArray(registry?.tokens)) throw new Error("Invalid token registry");
    tokens = registry.tokens;
  } catch {
    throw new SeraQuoteValidationError("sera_unavailable", "Cannot verify checkout tokens.");
  }
  try {
    const receive = findPaymentToken(tokens, receiveCoin);
    const pay = payCoin && payCoin !== receiveCoin ? findPaymentToken(tokens, payCoin) : receive;
    return { receive, pay };
  } catch {
    throw new SeraQuoteValidationError("unsupported_token", "Checkout token is unavailable or ambiguous.");
  }
}

function hasTokenIdentity(token: unknown): token is Pick<SeraToken, "address" | "decimals"> {
  return !!token && typeof token === "object" && "address" in token && typeof token.address === "string" &&
    /^0x[0-9a-f]{40}$/i.test(token.address) && "decimals" in token && Number.isInteger(token.decimals);
}

export function assertCheckoutTokenIdentity(expected: unknown, token: unknown) {
  if (!hasTokenIdentity(expected) || !hasTokenIdentity(token) ||
      expected.address.toLowerCase() !== token.address.toLowerCase() || expected.decimals !== token.decimals) {
    throw new SeraQuoteValidationError("checkout_token_changed", "Checkout token identity changed.");
  }
}

async function resolveSeraSwapToken(baseUrl: string, symbol: string): Promise<SeraToken> {
  try {
    return await resolveSeraTokenBySymbol(baseUrl, symbol);
  } catch (error) {
    if (error instanceof Error && error.message.startsWith("Unsupported Sera token:")) {
      throw new SeraQuoteValidationError(
        "unsupported_token",
        `${symbol.toUpperCase()} is not available in Sera's token registry`,
        { field: "coin", detail: { symbol: symbol.toUpperCase() } },
      );
    }
    throw error;
  }
}

async function resolveSeraTokenForChain(chainId: number, symbol: string): Promise<SeraToken> {
  if (chainId !== SERA_MAINNET_CHAIN_ID && chainId !== SERA_TESTNET_CHAIN_ID) {
    throw new Error(`Sera payments are not supported on chain ${chainId}`);
  }
  return resolveSeraTokenBySymbol(getSeraApiBaseUrlForChain(chainId), symbol);
}

function unwrapSeraQuote(raw: unknown): SeraSwapQuote {
  const candidate = raw && typeof raw === "object" && "quote" in raw
    ? (raw as { quote: unknown }).quote
    : raw;
  if (!candidate || typeof candidate !== "object") throw new Error("Sera quote response was empty");
  return candidate as SeraSwapQuote;
}

function getRouteParams(quote: SeraSwapQuote): SeraRouteParams {
  const routeParams = quote.route_params ?? quote.routeParams;
  if (!routeParams) throw new Error("Sera quote did not return route_params");
  return routeParams;
}

function extractTransactionHash(value: unknown): string | null {
  if (!value || typeof value !== "object") return null;
  const direct = value as Record<string, unknown>;
  for (const key of ["txHash", "tx_hash", "transactionHash", "transaction_hash", "hash"]) {
    const candidate = direct[key];
    if (typeof candidate === "string" && /^0x[0-9a-fA-F]{64}$/.test(candidate)) return candidate;
  }
  for (const nested of Object.values(direct)) {
    const candidate = extractTransactionHash(nested);
    if (candidate) return candidate;
  }
  return null;
}

function transactionNotesMeta(notes: string | null | undefined): { orderId: string | null; paymentIntentId: string | null } {
  if (!notes) return { orderId: null, paymentIntentId: null };
  try {
    const parsed = JSON.parse(notes) as { orderId?: unknown; paymentIntentId?: unknown };
    return {
      orderId: typeof parsed.orderId === "string" && parsed.orderId ? parsed.orderId : null,
      paymentIntentId: typeof parsed.paymentIntentId === "string" && parsed.paymentIntentId ? parsed.paymentIntentId : null,
    };
  } catch {
    return { orderId: null, paymentIntentId: null };
  }
}

function transactionFailureReason(notes: string | null | undefined): string | null {
  if (!notes) return null;
  try {
    const parsed = JSON.parse(notes) as { failureReason?: unknown; cancellationReason?: unknown };
    if (typeof parsed.failureReason === "string" && parsed.failureReason) return parsed.failureReason;
    if (typeof parsed.cancellationReason === "string" && parsed.cancellationReason) return parsed.cancellationReason;
  } catch {}
  return null;
}

function notesWithCancellationReason(notes: string | null | undefined, reason: string): string {
  const canceledAt = new Date().toISOString();
  if (!notes) return JSON.stringify({ canceledAt, cancellationReason: reason });
  try {
    const parsed = JSON.parse(notes) as Record<string, unknown>;
    return JSON.stringify({ ...parsed, canceledAt, cancellationReason: reason });
  } catch {
    return `${notes}\n${reason} (${canceledAt})`;
  }
}

function notesWithFailureReason(notes: string | null | undefined, reason: string): string {
  const failedAt = new Date().toISOString();
  if (!notes) return JSON.stringify({ failedAt, failureReason: reason });
  try {
    const parsed = JSON.parse(notes) as Record<string, unknown>;
    return JSON.stringify({ ...parsed, failedAt, failureReason: reason });
  } catch {
    return `${notes}\n${reason} (${failedAt})`;
  }
}

async function cancelTransactionRecord(tx: Transaction, reason: string, event: "transaction_auto_canceled" | "transaction_canceled") {
  if (tx.status !== "pending" && tx.status !== "confirming") return false;
  // Once a single-use quote may have reached Sera, cancellation is only a UI
  // label and cannot stop its atomic on-chain settlement. Keep reconciling it.
  if (isSeraSwapTransaction(tx) && tx.submitState && tx.submitState !== "quote_ready") return false;
  if (isSeraSwapTransaction(tx)) {
    if (!tx.quoteUuid || !tx.intentHash || tx.submitState !== "quote_ready") return false;
    const cancellation = await claimSeraSwapCancellation({
      transactionId: tx.id,
      quoteUuid: tx.quoteUuid,
      intentHash: tx.intentHash,
      memo: tx.memo || reason.slice(0, 200),
      notes: notesWithCancellationReason(tx.notes, reason),
    });
    if (cancellation.outcome !== "claimed") return false;
    tx = cancellation.transaction;
  } else {
    const cancellation = await claimDirectTransactionCancellation({
      transactionId: tx.id,
      memo: tx.memo || reason.slice(0, 200),
      notes: notesWithCancellationReason(tx.notes, reason),
    });
    if (cancellation.outcome !== "claimed") return false;
    tx = cancellation.transaction;
  }
  // Both Sera and direct branches atomically changed any still-owned linked
  // resource before returning `claimed`; only that winner emits effects.
  notifySseClients(tx.id, { status: "canceled", reason });
  notifyMerchantSse(tx.merchantId, {
    event,
    transactionId: tx.id,
    status: "canceled",
    amount: tx.amount,
    coin: tx.coin,
    reason,
  });
  return true;
}

async function cancelStaleMerchantTransactions(merchantId: string, transactions?: Transaction[]) {
  const txs = transactions ?? await getMerchantTransactions(merchantId, 1000);
  const cutoff = Date.now() - PENDING_TRANSACTION_CANCEL_AFTER_MS;
  let canceled = 0;
  for (const tx of txs) {
    // "confirming" means a wallet transaction or Sera trade was already
    // submitted. Never auto-cancel submitted money just because settlement is slow.
    if (tx.status === "pending" && new Date(tx.createdAt).getTime() <= cutoff) {
      if (isDirectQrWatchTransaction(tx)) {
        // Expire historical QR watch rows quietly. No customer started a payment.
        if (await expireDirectQrWatch(tx)) canceled += 1;
        continue;
      }
      if (await cancelTransactionRecord(tx, "Auto-canceled after 5 minutes without payment confirmation.", "transaction_auto_canceled")) {
        canceled += 1;
      }
    }
  }
  return canceled;
}

function logSeraOperationFailure(scope: string, error: unknown) {
  if (getSeraPublicErrorCode(error) === "no_liquidity") return;
  console.error(`[${scope}] failed`, seraErrorDiagnostic(error));
}

function errorHasDatabaseConstraint(error: unknown, constraint: string, depth = 0): boolean {
  if (!error || typeof error !== "object" || depth > 5) return false;
  const value = error as Record<string, unknown>;
  return value.constraint === constraint
    || errorHasDatabaseConstraint(value.cause, constraint, depth + 1);
}

async function cancelAllStalePendingTransactions() {
  try {
    const pending = await getPendingTransactions();
    const byMerchant = new Map<string, Transaction[]>();
    for (const tx of pending) {
      const list = byMerchant.get(tx.merchantId) ?? [];
      list.push(tx);
      byMerchant.set(tx.merchantId, list);
    }
    for (const [merchantId, txs] of byMerchant) {
      await cancelStaleMerchantTransactions(merchantId, txs);
    }
  } catch (error) {
    logSeraOperationFailure("payments/auto-cancel", error);
  }
}

let paymentMaintenanceInFlight: Promise<void> | null = null;

let seraOutcomeRecoveryTickInFlight: Promise<void> | null = null;

let seraSettlementReconciliationTickInFlight: Promise<void> | null = null;

function schedulePaymentMaintenance() {
  if (paymentMaintenanceInFlight) return;
  const run = (async () => {
    await cancelAllStalePendingTransactions();
    await reverifyConfirmingTransactions();
  })().finally(() => {
    if (paymentMaintenanceInFlight === run) paymentMaintenanceInFlight = null;
  });
  paymentMaintenanceInFlight = run;
}

function scheduleSeraOutcomeRecovery() {
  if (seraOutcomeRecoveryTickInFlight) return;
  const run = recoverUnsyncedSeraSwapOutcomes().finally(() => {
    if (seraOutcomeRecoveryTickInFlight === run) seraOutcomeRecoveryTickInFlight = null;
  });
  seraOutcomeRecoveryTickInFlight = run;
}

function scheduleSeraSettlementReconciliation() {
  if (seraSettlementReconciliationTickInFlight) return;
  const run = (async () => {
    // The hot queue is newest-first and bounded, keeping fresh checkouts under
    // the latency target without blasting every historical recovery row at the
    // CLOB. The existing 60-second oldest-first Sera queue still guarantees
    // eventual recovery and prevents old submissions from starving.
    const candidates = await getRecentPendingSeraSwapTransactions(100);
    const concurrency = 4;
    for (let index = 0; index < candidates.length; index += concurrency) {
      await Promise.allSettled(candidates.slice(index, index + concurrency).map(async (transaction) => {
        await reconcileSeraSwapTransaction(transaction).catch((error) => {
          logSeraOperationFailure("payments/swap-fast-reconcile", error);
        });
      }));
    }
  })().catch((error) => {
    logSeraOperationFailure("payments/swap-fast-reconcile", error);
  }).finally(() => {
    if (seraSettlementReconciliationTickInFlight === run) {
      seraSettlementReconciliationTickInFlight = null;
    }
  });
  seraSettlementReconciliationTickInFlight = run;
}

/** Called once the isolated database migration is available. */
export function startDemoPaymentWorkers() {
  setInterval(schedulePaymentMaintenance, 60_000).unref();
  setInterval(scheduleSeraOutcomeRecovery, 15_000).unref();
  setInterval(scheduleSeraSettlementReconciliation, 5_000).unref();
}

/** Retry submitted Sera swaps that still need an order status from the CLOB. */
async function reverifyConfirmingTransactions() {
  try {
    const candidates = (await getPendingSeraSwapTransactions()).filter(
      (tx) => tx.status === "confirming" && isSeraSwapTransaction(tx),
    );
    const concurrency = 4;
    for (let index = 0; index < candidates.length; index += concurrency) {
      await Promise.allSettled(candidates.slice(index, index + concurrency).map(
        (tx) => reconcileSeraSwapTransaction(tx).catch((error) => {
          logSeraOperationFailure("payments/reverify-swap", error);
        }),
      ));
    }
  } catch (error) {
    logSeraOperationFailure("payments/reverify", error);
  }
}

const seraOutcomeEffectsInFlight = new Map<string, Promise<Transaction | undefined>>();

function seraOutcomeDisplayAmount(
  rawAmount: string | null | undefined,
  decimals: number | null | undefined,
  fallback: string | number,
): string {
  if (rawAmount != null && decimals != null && Number.isInteger(decimals) && decimals >= 0 && decimals <= 255) {
    try {
      return fromRawTokenAmount(rawAmount, decimals!);
    } catch {
      // Legacy rows can contain malformed optional accounting fields. The
      // merchant's protected transaction amount remains the safe fallback.
    }
  }
  return String(fallback);
}

/** Public receipt amounts for a verified payment. Swap size limits are never settlement amounts. */
export function verifiedReceiptAmounts(tx: Transaction) {
  if (!isSeraSwapTransaction(tx)) {
    return { amount: tx.amount, payAmount: tx.payAmount ?? (tx.payCoin && tx.payCoin !== tx.coin ? "" : tx.amount) };
  }
  // Some early records embed the settled order in protected notes. Use that record only when
  // its order, payer, transaction and both tokens are bound to this payment's durable columns.
  const notes = parseSeraTransactionNotes(tx.notes);
  const old = notes.seraSettlementEconomics as Record<string, unknown> | undefined;
  const same = (left: unknown, right: unknown) => typeof left === "string" && typeof right === "string" &&
    left.length > 0 && left.toLowerCase() === right.toLowerCase();
  const bound = old?.status === "settled" && typeof tx.tradeId === "string" && old.tradeId === tx.tradeId &&
    same(old.txHash, tx.txHash) && same(old.payerAddress, tx.fromAddress) &&
    same(old.inputTokenAddress, tx.payTokenAddress) && same(old.outputTokenAddress, tx.receiveTokenAddress);
  const legacyRaw = (value: unknown) => bound && typeof value === "string" && /^[1-9]\d{0,77}$/.test(value) ? value : null;
  return {
    amount: seraOutcomeDisplayAmount(tx.actualReceiveAmountRaw ?? legacyRaw(old?.actualReceiveRaw), tx.receiveTokenDecimals, ""),
    payAmount: seraOutcomeDisplayAmount(tx.actualPayAmountRaw ?? legacyRaw(old?.actualPayRaw), tx.payTokenDecimals, ""),
  };
}

async function performSeraSwapOutcomeEffects(
  transactionId: string,
  knownMerchant?: Merchant,
): Promise<Transaction | undefined> {
  // Failure may be superseded exactly once by a verified settlement
  // result. Loop so the success notification is the final observable event
  // even when it wins while a stale failure worker is finishing.
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const prepared = await prepareSeraSwapOutcomeSync(transactionId);
    if (prepared.outcome === "not_found") return undefined;
    if (prepared.outcome === "already_synced" || prepared.outcome === "invalid_state") {
      return prepared.transaction;
    }
    if (prepared.outcome === "binding_conflict") {
      console.error("[payment/swap/outcome] Refused conflicting linked-payment binding", {
        transactionId,
        resource: prepared.resource,
        resourceId: prepared.resourceId,
      });
      // Keep this row unsynced for operator repair, but rotate it behind other
      // due outcomes so 100 poisoned rows cannot starve every newer webhook.
      await deferSeraSwapOutcomeSync(transactionId);
      return prepared.transaction;
    }
    if (prepared.outcome !== "prepared") return prepared.transaction;

    const transaction = prepared.transaction;
    const terminalOutcome = prepared.terminalOutcome;
    const latest = await getTransactionById(transaction.id);
    if (!latest) return undefined;

    // If the terminal fingerprint changed after preparation, do not emit the
    // stale event. Completion will report state_changed and the loop will
    // prepare the authoritative outcome instead.
    const stillCurrent = terminalOutcome.kind === "confirmed"
      ? latest.status === "confirmed"
        && latest.verified === 1
        && latest.submitState === "settled"
        && latest.txHash?.toLowerCase() === terminalOutcome.txHash
        && latest.settlementTxHash?.toLowerCase() === terminalOutcome.txHash
      : latest.status === "failed"
        && latest.verified === 0
        && latest.submitState === "failed"
        && latest.failureCode === terminalOutcome.failureCode
        && latest.txHash == null
        && latest.settlementTxHash == null;

    let webhookRequested = false;
    let webhookDelivered = false;
    if (stillCurrent) {
      const merchant = knownMerchant?.id === latest.merchantId
        ? knownMerchant
        : await getMerchantById(latest.merchantId);
      if (!merchant) throw new Error("Merchant for terminal Sera outcome was not found");

      if (terminalOutcome.kind === "confirmed") {
        const amount = seraOutcomeDisplayAmount(
          latest.actualReceiveAmountRaw,
          latest.receiveTokenDecimals,
          latest.amount,
        );
        const payAmount = seraOutcomeDisplayAmount(
          latest.actualPayAmountRaw,
          latest.payTokenDecimals,
          latest.payAmount ?? amount,
        );
        notifySseClients(latest.id, {
          status: "confirmed",
          txHash: terminalOutcome.txHash,
          verified: true,
        });
        webhookRequested = Boolean(merchant.webhookUrl);
        const checkoutReference = parseSeraTransactionNotes(latest.notes).checkoutReference;
        const payment = {
          txHash: terminalOutcome.txHash,
          coin: latest.coin,
          amount,
          payCoin: latest.payCoin || latest.coin,
          payAmount,
          verified: true,
          source: "sera_swap",
          ...(typeof checkoutReference === "string" ? { checkoutReference } : {}),
        };
        notifyMerchantSse(merchant.id, {
          event: "payment_received", transactionId: latest.id, from: latest.fromAddress, ...payment,
        });
        if (merchant.webhookUrl) {
          webhookDelivered = await sendWebhook(merchant.webhookUrl, merchant.webhookSecret, {
            event: "payment.confirmed", txId: latest.id, fromAddress: latest.fromAddress,
            toAddress: latest.toAddress, ...payment,
          }, { merchantId: merchant.id, txId: latest.id, txHash: terminalOutcome.txHash });
        }
      } else {
        const { reason, errorCode } = publicSeraFailure(latest.failureCode, latest.status);
        notifySseClients(latest.id, { status: "failed", reason, errorCode });
        notifyMerchantSse(merchant.id, {
          event: "payment_failed",
          transactionId: latest.id,
          status: "failed",
          amount: latest.amount,
          coin: latest.coin,
          reason,
          errorCode,
          source: "sera_swap",
        });
      }
    }

    const completed = await completeSeraSwapOutcomeSync({
      transactionId: transaction.id,
      terminalOutcome,
      webhookRequested,
      webhookDelivered,
    });
    if (completed.outcome !== "state_changed") return completed.transaction;
  }

  return getTransactionById(transactionId);
}

async function deliverSeraSwapOutcomeEffects(
  tx: Transaction,
  merchant?: Merchant,
): Promise<Transaction | undefined> {
  const existing = seraOutcomeEffectsInFlight.get(tx.id);
  if (existing) return existing;
  const delivery = performSeraSwapOutcomeEffects(tx.id, merchant);
  seraOutcomeEffectsInFlight.set(tx.id, delivery);
  try {
    return await delivery;
  } finally {
    if (seraOutcomeEffectsInFlight.get(tx.id) === delivery) {
      seraOutcomeEffectsInFlight.delete(tx.id);
    }
  }
}

async function recoverUnsyncedSeraSwapOutcomes() {
  try {
    const outcomes = await getUnsyncedSeraSwapOutcomes();
    const concurrency = 4;
    for (let index = 0; index < outcomes.length; index += concurrency) {
      await Promise.allSettled(outcomes.slice(index, index + concurrency).map((transaction) => (
        deliverSeraSwapOutcomeEffects(transaction)
      )));
    }
  } catch (error) {
    logSeraOperationFailure("payments/swap-outcome-recovery", error);
  }
}

type SeraTrackedOrder = {
  trade_id?: string;
  owner_address?: string;
  status?: string;
  order_type?: string;
  from_token?: string;
  to_token?: string;
  error?: string | null;
  error_code?: string | null;
  settlement_summary?: {
    latest_tx_hash?: string | null;
    settled_fill_count?: number;
    pending_fill_count?: number;
    latest_failed_fill_failure_reason?: string | null;
  } | null;
  settlement_economics?: unknown;
  [key: string]: unknown;
};

function trackedSeraOrderMatchesPayment(
  order: SeraTrackedOrder,
  tx: Transaction,
  notes: Record<string, unknown>,
  tradeId: string,
): boolean {
  const inputToken = tx.payTokenAddress ?? (typeof notes.payToken === "string" ? notes.payToken : null);
  const outputToken = tx.receiveTokenAddress ?? (typeof notes.receiveToken === "string" ? notes.receiveToken : null);
  return Boolean(
    inputToken
    && outputToken
    && tx.fromAddress
    && order.trade_id === tradeId
    && String(order.owner_address || "").toLowerCase() === tx.fromAddress.toLowerCase()
    && String(order.order_type || "").toLowerCase() === "swap"
    && String(order.from_token || "").toLowerCase() === inputToken.toLowerCase()
    && String(order.to_token || "").toLowerCase() === outputToken.toLowerCase()
  );
}

const orderChecks = new Map<string, Promise<Transaction>>();

function checkoutWalletCredential(req: Request, tx: Transaction) {
  if (!tx.fromAddress) return undefined;
  const network = tx.chainId === sepolia.id ? "sepolia" : "live";
  return readWalletClobCredential(req, network, tx.fromAddress);
}

async function reconcileSeraSwapTransaction(tx: Transaction, req?: Request): Promise<Transaction> {
  if (tx.status !== "confirming" || !isSeraSwapTransaction(tx) || !tx.quoteUuid || !tx.intentHash) return tx;
  const intent = storedSeraIntent(tx);
  if (!intent || hashSeraIntentStruct(intent).toLowerCase() !== tx.intentHash.toLowerCase()) return tx;
  const baseUrl = getSeraApiBaseUrlForChain(tx.chainId);
  let credential: string | null | undefined;
  if (req) {
    credential = checkoutWalletCredential(req, tx);
  } else {
    // A worker has no browser session. Only an explicitly configured merchant
    // integration belonging to the payer can authorize an unattended read.
    const payer = await getMerchantByWallet(intent.taker);
    if (payer) {
      const config = await getApiKeyConfigRecord(payer.id);
      credential = decryptSecret(encryptedMerchantCredential(config, baseUrl));
    }
  }
  if (!credential) return tx;
  const key = JSON.stringify([tx.id, tx.intentHash, tx.tradeId]);
  const active = orderChecks.get(key);
  if (active) return active;
  const check = reconcileClobOrder(tx, intent, baseUrl, credential).catch(error => {
    logSeraOperationFailure("payment/swap/clob-status", error);
    return tx;
  }).finally(() => orderChecks.delete(key));
  orderChecks.set(key, check);
  return check;
}

async function reconcileClobOrder(tx: Transaction, intent: SeraIntentMessage, baseUrl: string, credential: string): Promise<Transaction> {
  if (!tx.quoteUuid || !tx.intentHash) return tx;
  const options = { baseUrl, credential, authMode: "api_key" as const, merchantId: tx.merchantId };
  const notes = parseSeraTransactionNotes(tx.notes);
  let tradeId = tx.tradeId;
  if (!tradeId) {
    // The submission response may have been lost. Only a CLOB order with
    // the same signed route UUID, owner and token pair can recover its ID.
    const query = {
      owner_address: intent.taker.toLowerCase(), type: "swap", from_token: intent.inputToken, to_token: intent.outputToken,
      created_before: new Date((Number(intent.deadline) + 300) * 1000).toISOString(),
      created_after: new Date(new Date(tx.createdAt).getTime() - 300_000).toISOString(),
    };
    const ids = new Set<string>();
    for (let offset = 0;;) {
      const page = await callSeraApi<{ trades: SeraTrackedOrder[]; total: number }>({
        ...options, path: "/orders", query: { ...query, limit: 500, offset },
      });
      if (!Array.isArray(page.trades) || !Number.isSafeInteger(page.total) || page.total < 0) return tx;
      for (const candidate of page.trades) {
        if (candidate.trade_id && candidate.uuid_int === intent.uuid
          && trackedSeraOrderMatchesPayment(candidate, tx, notes, candidate.trade_id)) ids.add(candidate.trade_id);
      }
      if (ids.size > 1) return tx;
      offset += page.trades.length;
      if (offset >= page.total) break;
      if (!page.trades.length) return tx;
    }
    const [matchedId] = ids;
    if (!matchedId) return tx;
    tradeId = matchedId;
    const binding = await claimSeraSwapPostNetworkUpdate({
      transactionId: tx.id, intentHash: tx.intentHash, quoteUuid: tx.quoteUuid,
      patch: { tradeId, submitState: "submitted" },
    });
    if (binding.outcome !== "claimed") return binding.outcome === "not_found" ? tx : binding.transaction;
  }
  const order = await callSeraApi<SeraTrackedOrder>({ ...options, path: `/orders/${encodeURIComponent(tradeId)}` });
  if (!trackedSeraOrderMatchesPayment(order, tx, notes, tradeId)) return tx;
  if (order.uuid_int !== intent.uuid) return tx;
  const seraStatus = String(order.status || "").toLowerCase();
  if (seraStatus !== "settled") {
    const terminal = ["failed", "cancelled", "canceled"].includes(seraStatus)
      && order.error_code !== "TRANSIENT_SETTLEMENT_FAILURE"
      && order.settlement_summary?.settled_fill_count === 0 && order.settlement_summary?.pending_fill_count === 0
      && !order.settlement_summary?.latest_tx_hash && !tx.intentMatchedAt && !tx.provisionalSettlementTxHash;
    if (!terminal && seraStatus === tx.seraStatus) return tx;
    const update = await claimSeraSwapPostNetworkUpdate({
      transactionId: tx.id, intentHash: tx.intentHash, quoteUuid: tx.quoteUuid, expectedTradeId: tradeId,
      patch: terminal
        ? { status: "failed", submitState: "failed", seraStatus, failureCode: "settlement_failed", notes: JSON.stringify({ ...notes, seraStatus }) }
        : { seraStatus },
    });
    if (update.outcome === "not_found") return tx;
    if (terminal && update.outcome === "claimed") await deliverSeraSwapOutcomeEffects(update.transaction);
    return update.transaction;
  }
  if (!tx.targetReceiveAmountRaw || !order.settlement_summary
    || typeof order.settlement_summary.settled_fill_count !== "number" || order.settlement_summary.settled_fill_count < 1
    || order.settlement_summary.pending_fill_count !== 0) return tx;
  const settlement = validateSeraSettledOrder(order, {
    tradeId, payerAddress: intent.taker, inputTokenAddress: intent.inputToken, outputTokenAddress: intent.outputToken,
    targetOutputAmountRaw: tx.targetReceiveAmountRaw,
  });
  if (BigInt(settlement.actualPayRaw) > BigInt(intent.maxInputAmount)
    || BigInt(settlement.actualReceiveRaw) < BigInt(intent.minOutputAmount)) return tx;
  const fillsMatch = await verifySeraSettledFills(order.settlement_summary, settlement, (offset, limit) =>
    callSeraApi({ ...options, path: `/fills/${encodeURIComponent(tradeId!)}`, query: { offset, limit } }));
  if (!fillsMatch) return tx;
  const fee = settlement.fees.find(item => item.tokenAddress === settlement.inputTokenAddress)
    ?? (settlement.fees.length === 1 ? settlement.fees[0] : null);
  const claim = await claimSeraSwapSettlementConfirmation({
    transactionId: tx.id, intentHash: tx.intentHash, txHash: settlement.txHash, expectedQuoteUuid: tx.quoteUuid, expectedTradeId: tradeId,
    patch: {
      actualPayAmountRaw: settlement.actualPayRaw, actualReceiveAmountRaw: settlement.actualReceiveRaw,
      feeAmountRaw: fee?.amountRaw ?? null, feeTokenAddress: fee?.tokenAddress ?? null,
      notes: JSON.stringify({ ...notes, seraStatus, seraSettlementEconomics: settlement, confirmationSource: "sera_clob_order" }),
    },
  });
  if (claim.outcome === "not_found") return tx;
  if (claim.outcome === "claimed") await deliverSeraSwapOutcomeEffects(claim.transaction);
  return claim.transaction;
}

function isSeraSwapTransaction(tx: Transaction): boolean {
  return isSeraSwapTransactionRecord(tx);
}

/**
 * When the payment names what it is for (a payment intent or a menu order),
 * the stored record is authoritative: this re-verifies ownership, life-cycle
 * state and currency on the server and returns the amount the payment must
 * cover. Without it, a checkout link could be re-encoded with a smaller
 * amount, paid, and still fulfil the order.
 */
async function resolvePayableReferenceAmount({
  merchant,
  receiveCoin,
  receiverAddress,
  chainId,
  paymentIntentId,
  orderId,
  checkReservation = false,
}: {
  merchant: Merchant;
  receiveCoin: string;
  receiverAddress: string;
  chainId: number;
  paymentIntentId: string | null;
  orderId: string | null;
  checkReservation?: boolean;
}): Promise<{ amount: string; label: string } | null> {
  if (!paymentIntentId && !orderId) return null;
  const references: Array<{ amount: string; label: string }> = [];
  let paymentIntent: Awaited<ReturnType<typeof getPaymentIntentById>>;
  let menuOrder: Awaited<ReturnType<typeof getMenuOrderById>>;
  if (paymentIntentId) {
    paymentIntent = await getPaymentIntentById(paymentIntentId);
    const amount = assertPaymentIntentBindable(paymentIntent, {
      merchantId: merchant.id,
      receiveCoin,
      receiverAddress,
      chainId,
    });
    if (amount !== null) references.push({ amount, label: "payment intent" });
  }
  if (orderId) {
    menuOrder = await getMenuOrderById(orderId);
    references.push({
      amount: assertMenuOrderBindable(menuOrder, {
        merchantId: merchant.id,
        receiveCoin,
        merchantReceiveCoin: merchant.receiveCoin,
      }),
      label: "menu order",
    });
  }
  if (paymentIntentId && orderId && menuOrder?.paymentIntentId !== paymentIntentId) {
    throw new PaymentBindingError("Payment intent is not linked to this menu order", 409);
  }
  if (checkReservation) {
    // Use the reservation rules for a new attempt, without making a claim.
    const candidate = { id: uuidv4(), merchantId: merchant.id };
    if (paymentIntent && (paymentIntent.status === "failed" ||
        !canClaimPaymentIntentForSeraSubmission(paymentIntent, candidate, undefined, new Date()))) {
      throw new PaymentBindingError("This payment intent is unavailable", 409);
    }
    if (menuOrder) {
      const owner = menuOrder.paymentId || menuOrder.transactionId;
      const previous = owner && menuOrder.status === "failed" ? await getTransactionById(owner) : undefined;
      if (!canClaimMenuOrderForSeraSubmission(menuOrder, candidate, previous)) {
        throw new PaymentBindingError("This menu order is unavailable", 409);
      }
    }
  }
  // When both are named, the larger amount is the one that has to be covered.
  return references.sort((a, b) => Number(b.amount) - Number(a.amount))[0] ?? null;
}

function readSignedCheckoutTerms(raw: unknown): Record<string, any> {
  if (typeof raw !== "string") throw new CheckoutPayloadError("Invalid checkout payload");
  const request = verifyCheckoutPayload(raw.trim());
  if (!request) {
    throw new CheckoutPayloadError("This checkout link failed verification. Ask the merchant for a fresh link.");
  }
  if (!/^0x[0-9a-fA-F]{40}$/.test(String(request.receiverAddress || ""))) {
    throw new CheckoutPayloadError("Checkout link has an invalid receiver address");
  }
  const network = paymentChainId(request.chainId ?? SERA_MAINNET_CHAIN_ID);
  if (!network || (network !== SERA_MAINNET_CHAIN_ID && !isTestnetChainEnabled(network))) {
    throw new CheckoutPayloadError("This checkout network is unavailable. Ask the merchant for a new Ethereum or Sepolia link.");
  }
  if (!COIN_SYMBOL_RE.test(String(request.receiveCoin || ""))) {
    throw new CheckoutPayloadError("Checkout link has an invalid currency");
  }
  if (request.amount !== undefined && !amountStringSchema.safeParse(request.amount).success) {
    throw new CheckoutPayloadError("Checkout link has an invalid amount");
  }
  return request;
}

function checkoutHasExpired(request: Record<string, unknown>) {
  const expiresAt = Number(request.expiresAt);
  return Number.isFinite(expiresAt) && expiresAt > 0 && Date.now() >= expiresAt;
}

function isOpenAcceptCheckout(request: Record<string, any> | null): boolean {
  return !!request?.receiveToken && request.amount === undefined && !request.orderId && !request.orderItems?.length;
}

function hasOpenInvoiceSettlement(payment: Transaction, request: Record<string, any>): boolean {
  if (transactionNotesMeta(payment.notes).paymentIntentId !== request.paymentIntentId ||
      payment.submitState !== "settled" || !payment.settlementTxHash ||
      payment.settlementTxHash.toLowerCase() !== payment.txHash?.toLowerCase()) return false;
  const token = request.receiveToken;
  if (token && (payment.receiveTokenAddress?.toLowerCase() !== token.address?.toLowerCase() ||
      payment.receiveTokenDecimals !== token.decimals)) return false;
  const received = payment.actualReceiveAmountRaw;
  const minimum = payment.minimumReceiveAmountRaw;
  return !!received && !!minimum && /^[1-9]\d*$/.test(received) && /^[1-9]\d*$/.test(minimum) &&
    BigInt(received) >= BigInt(minimum);
}

async function getBoundCheckoutIntent(request: Record<string, any>, encoded: string) {
  const intent = await getPaymentIntentById(request.paymentIntentId);
  if (!intent || new URL(intent.checkoutUrl).pathname !== "/pay/demo/" + encoded ||
      intent.receiverAddress.toLowerCase() !== request.receiverAddress.toLowerCase() ||
      intent.chainId !== paymentChainId(request.chainId) || intent.coin.toUpperCase() !== request.receiveCoin.toUpperCase() ||
      (sameMicroAmount(intent.amount, "0") ? !isOpenAmountIntent(intent) : !sameMicroAmount(intent.amount, request.amount))) {
    throw new CheckoutPayloadError("This payment link does not match an issued invoice.");
  }
  return intent;
}

// New payment attempts require an authentic, unexpired link. Previously
// submitted payments may still be viewed and reconciled after the link expires.
async function bindCheckoutRequest(raw: unknown) {
  if (raw === undefined || raw === null || raw === "") return { checkoutRequest: null, qr: undefined };
  const request = readSignedCheckoutTerms(raw);
  if (request.singleUse === true && !request.paymentIntentId && !request.orderId) {
    throw new CheckoutPayloadError("Ask the merchant for a new single-use payment link.", 410);
  }
  if (checkoutHasExpired(request)) {
    throw new CheckoutPayloadError("This checkout link has expired. Ask the merchant for a fresh link.", 410);
  }
  const qr = await boundMerchantQr(request, String(raw));
  return { checkoutRequest: request, qr };
}

// Keep the checkout's existing 15-second signing window. A link cutoff in
// milliseconds is rounded down to the last allowed on-chain Unix second.
const MIN_CHECKOUT_QUOTE_WINDOW_SECONDS = 15;

function checkoutIntentDeadline(expiresAt: unknown, nowSeconds: number): number {
  if (typeof expiresAt !== "number") return Infinity;
  const deadline = Math.floor(expiresAt / 1000);
  if (deadline <= nowSeconds) throw new CheckoutPayloadError("This payment link has expired.", 410);
  if (deadline <= nowSeconds + MIN_CHECKOUT_QUOTE_WINDOW_SECONDS) {
    throw new CheckoutPayloadError("This link expires too soon to start a conversion. Ask the merchant for a new link.", 409);
  }
  return deadline;
}

/** Both merchant history and public checkout require the same evidence for a paid single-use link. */
export async function singleUseCheckoutStatus(intent: NonNullable<Awaited<ReturnType<typeof getPaymentIntentById>>>, request: Record<string, any>): Promise<"open" | "paid" | "processing" | "expired" | "canceled" | null> {
  if (intent.status === "processing") return "processing";
  if (intent.status === "canceled" || intent.status === "failed") return "canceled";
  if (intent.status !== "paid") {
    const expired = intent.status === "expired" || checkoutHasExpired(request) ||
      Boolean(intent.expiresAt && Date.now() >= new Date(intent.expiresAt).getTime());
    return expired ? "expired" : "open";
  }
  const payment = intent.transactionId && await getTransactionById(intent.transactionId);
  if (!payment || payment.merchantId !== intent.merchantId || payment.status !== "confirmed" || payment.verified !== 1 ||
      payment.chainId !== intent.chainId || payment.toAddress.toLowerCase() !== intent.receiverAddress.toLowerCase() ||
      payment.coin.toUpperCase() !== intent.coin.toUpperCase() ||
      (request.amount === undefined
        ? !hasOpenInvoiceSettlement(payment, request)
        : BigInt(toRawTokenAmount(payment.amount, 18)) < BigInt(toRawTokenAmount(intent.amount, 18)))) return null;
  return "paid";
}

const demoFundingInput = z.object({
  checkoutPayload: z.string().trim().min(1),
  payerAddress: z.string().regex(/^0x[0-9a-f]{40}$/i).transform(value => value.toLowerCase()),
  payAmount: amountStringSchema,
  receiveAmount: amountStringSchema.optional(),
});

async function checkDemoFunding(body: unknown) {
  const input = demoFundingInput.safeParse(body);
  if (!input.success || /^0x0{40}$/.test(input.data.payerAddress)) throw new CheckoutPayloadError("Invalid funding terms.");
  const { checkoutPayload, payerAddress, payAmount, receiveAmount } = input.data;
  const { checkoutRequest: terms, qr } = await bindCheckoutRequest(checkoutPayload);
  const chainId = SERA_MAINNET_CHAIN_ID;
  if (!terms || paymentChainId(terms.chainId ?? chainId) !== chainId) {
    throw new CheckoutPayloadError("Funding requires a signed Ethereum checkout.");
  }
  const direct = terms.receiveCoin === "USDC";
  const requested = terms.amount ?? receiveAmount;
  if ((terms.amount && receiveAmount && !sameMicroAmount(terms.amount, receiveAmount)) ||
      (direct && (exceedsDirectCheckoutLimit(payAmount) || (requested && !sameMicroAmount(requested, payAmount)))) ||
      (!terms.amount && !terms.orderId && !terms.orderItems?.length && receiveAmount) ||
      (!direct && (terms.orderId || terms.orderItems?.length) && !requested)) {
    throw new CheckoutPayloadError("Amount does not match checkout.");
  }
  const intentId = terms.paymentIntentId ?? null;
  const resolved = await resolvePaymentMerchant(terms.receiverAddress, intentId, checkoutPayload, terms, chainId, qr);
  const { merchant, toAddress, qrRequestId } = resolved;
  if (toAddress !== terms.receiverAddress.toLowerCase()) throw new CheckoutPayloadError("Payment recipient changed.", 409);
  const reference = await resolvePayableReferenceAmount({
    merchant, receiverAddress: toAddress, receiveCoin: terms.receiveCoin, chainId,
    paymentIntentId: intentId, orderId: terms.orderId ?? null, checkReservation: true,
  });
  if (reference) {
    assertAmountMatchesReference(direct ? payAmount : requested, reference.amount, { exact: direct, label: reference.label });
  }
  if (await getActiveSeraSwapTransactionByCheckoutAttemptKey(deriveSeraCheckoutAttemptKey(checkoutPayload, payerAddress)) ||
      await hasActiveDirectCheckout(merchant.id, payerAddress, qrRequestId, checkoutPayload)) {
    throw new CheckoutPayloadError("A payment is already pending.", 409);
  }

  const expiry = resolved.intent?.expiresAt;
  let expiresAt = Math.min(terms.expiresAt ?? Infinity, expiry ? new Date(expiry).getTime() : Infinity);
  if (!direct) checkoutIntentDeadline(expiresAt, Math.floor(Date.now() / 1000));
  const [payer, recipient, tokens] = await Promise.all([
    screenWalletAddress(payerAddress, "payer_wallet"),
    screenWalletAddress(toAddress, "recipient_wallet", merchant.id),
    resolveAcceptCheckoutTokens(chainId, terms.receiveCoin, "USDC"),
  ]);
  if (payer.blocked || recipient.blocked) throw new CheckoutPayloadError("Wallet unavailable.", 403);
  if (tokens.pay.address.toLowerCase() !== "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48" || tokens.pay.decimals !== 6) {
    throw new CheckoutPayloadError("USDC unavailable.", 503);
  }
  if ("receiveToken" in terms) {
    assertCheckoutTokenIdentity(terms.receiveToken, tokens.receive);
    if (terms.payCoin === "USDC") assertCheckoutTokenIdentity(terms.payToken, tokens.pay);
  }
  let maximumPayAmount = payAmount;
  let walletDepositRaw = toRawTokenAmount(payAmount, 6);
  let requiresApproval = false;
  if (!direct) {
    const { result } = await quotePaymentPreview({
      baseUrl: getSeraApiBaseUrlForChain(chainId), chainId, fromToken: tokens.pay, toToken: tokens.receive,
      receiver: toAddress, merchantId: merchant.id, owner: payerAddress as `0x${string}`, expiresAt,
      // A fixed checkout already displays a maximum including gas. Quote the
      // intended output from scratch rather than adding its costs twice.
      ...(requested ? { targetOutputRaw: toRawTokenAmount(requested, tokens.receive.decimals) }
        : { requestedInputRaw: toRawTokenAmount(payAmount, tokens.pay.decimals) }),
    });
    maximumPayAmount = invoiceQuoteAmount(result.quote.routeParams.maxInputAmount, tokens.pay.decimals, true);
    walletDepositRaw = result.quote.routeParams.initialDepositAmount;
    requiresApproval = result.quote.permit?.authorizationKind === "approval";
    expiresAt = Math.min(expiresAt, result.quote.expiresAt * 1000);
    checkoutIntentDeadline(expiresAt, Math.floor(Date.now() / 1000));
  }
  if (Date.now() >= expiresAt) throw new CheckoutPayloadError("Checkout expired.", 410);
  return { verified: true, status: "open", maximumPayAmount, walletDepositRaw, requiresApproval, ...(Number.isFinite(expiresAt) ? { expiresAt } : {}) };
}

// Public, read-only verification before the checkout displays merchant-supplied terms.
paymentRouter.post("/payment/checkout/verify", async (req, res) => {
  res.set("Cache-Control", "no-store");
  if (!isCheckoutSigningReady()) {
    res.status(503).json({ error: "Payment link verification is temporarily unavailable." });
    return;
  }
  try {
    if (req.body?.payerAddress !== undefined || req.body?.payAmount !== undefined || req.body?.receiveAmount !== undefined) {
      res.json(await checkDemoFunding(req.body));
      return;
    }
    const request = readSignedCheckoutTerms(req.body?.checkoutPayload);
    if (request.singleUse === true && !request.paymentIntentId && !request.orderId) {
      res.json({ verified: true, status: "replace-legacy" });
      return;
    }
    if (!request.paymentIntentId) {
      res.json({ verified: true, status: checkoutHasExpired(request) ? "expired" : "open" });
      return;
    }
    const intent = await getBoundCheckoutIntent(request, req.body.checkoutPayload.trim());
    const status = await singleUseCheckoutStatus(intent, request);
    if (!status) {
      res.status(503).json({ error: "Invoice settlement verification is temporarily unavailable." });
      return;
    }
    res.json({ verified: true, status });
  } catch (error) {
    if (error instanceof CheckoutPayloadError || error instanceof PaymentBindingError) {
      res.status(error.status).json({ error: "This payment link could not be verified." });
      return;
    }
    res.status(503).json({ error: "Payment link verification is temporarily unavailable." });
  }
});

paymentRouter.post("/payment/create", async (req, res) => {
  try {
    const payer = typeof req.body.payerAddress === "string" ? req.body.payerAddress.toLowerCase() : "";
    if (req.body.payerAddress !== undefined) {
      if (!/^0x[0-9a-f]{40}$/.test(payer)) { res.status(400).json({ error: "Invalid payer" }); return; }
      try {
        const identity = await verifyPrivyRequest(req);
        await assertPrivyWalletOwnership(identity, payer);
      } catch (error) {
        sendPrivyAuthError(res, error);
        return;
      }
    }
    const { checkoutRequest, qr } = await bindCheckoutRequest(req.body.checkoutPayload);
    const attemptId = typeof req.body.attemptId === "string" ? req.body.attemptId.trim() : "";
    if (attemptId && !UUID_RE.test(attemptId)) {
      res.status(400).json({ error: "Invalid payment attempt ID", errorCode: "invalid_request" });
      return;
    }
    const merchantAddress = String(checkoutRequest?.receiverAddress ?? req.body.merchantAddress ?? "");
    const coin = String(checkoutRequest?.receiveCoin ?? req.body.coin ?? "");
    // The signed payload's receiveCoin is authoritative for a direct transfer
    // and the body cannot override it. A body coin that differs is not a
    // forgery though — it is the checkout paying in another token, which is a
    // Sera swap and belongs on /payment/swap/quote, never here. Silently
    // substituting the receive coin returned the wrong token address, the
    // checkout's consistency check threw, and the pending row inserted below
    // sat orphaned until the 5-minute auto-cancel woke the merchant for a
    // payment that never began. Refuse before anything is screened, resolved
    // or written.
    const requestedCoin = typeof req.body.coin === "string" ? req.body.coin.trim().toUpperCase() : "";
    if (checkoutRequest && requestedCoin && requestedCoin !== String(checkoutRequest.receiveCoin)) {
      // Cross-coin settles through /payment/swap/*, so a direct create naming
      // another coin is a stale page or a raw API call. Says which currency the
      // link is priced in rather than a bare "Invalid coin", because the payer
      // can act on that (owner-approved wording, 2026-09-04).
      const requestedLabel = COIN_SYMBOL_RE.test(requestedCoin) ? requestedCoin : "another currency";
      res.status(400).json({
        error: `This checkout is priced in ${checkoutRequest.receiveCoin}. Paying in ${requestedLabel} goes through a swap — refresh the page and try again.`,
      });
      return;
    }
    const amount = checkoutRequest?.amount ?? req.body.amount;
    const chainId = checkoutRequest ? checkoutRequest.chainId : req.body.chainId;
    if (!checkoutRequest && (req.body.orderId || req.body.paymentIntentId)) {
      throw new CheckoutPayloadError("Order and payment-intent references require a signed checkout payload.");
    }
    // A signed checkout is a closed capability: references absent from its
    // payload cannot be injected through mutable request-body fields.
    const orderReference = checkoutRequest ? checkoutRequest.orderId : req.body.orderId;
    const paymentIntentReference = checkoutRequest ? checkoutRequest.paymentIntentId : req.body.paymentIntentId;
    const orderId = typeof orderReference === "string" ? orderReference : null;
    const paymentIntentId = typeof paymentIntentReference === "string" ? paymentIntentReference : null;
    const paymentUrl = typeof req.body.paymentUrl === "string" && req.body.paymentUrl.length <= 4096 ? req.body.paymentUrl : null;
    if (!merchantAddress || !/^0x[0-9a-fA-F]{40}$/.test(merchantAddress)) { res.status(400).json({ error: "Invalid merchantAddress" }); return; }
    const coinSymbol = String(coin || "").trim().toUpperCase();
    if (!COIN_SYMBOL_RE.test(coinSymbol)) { res.status(400).json({ error: "Invalid coin" }); return; }
    let normalizedAmount = "";
    try {
      normalizedAmount = normalizeDecimalAmount(amount);
    } catch (error: any) {
      res.status(400).json({ error: error?.message || "Invalid amount" });
      return;
    }
    if (exceedsDirectCheckoutLimit(normalizedAmount)) {
      res.status(400).json({ error: directCheckoutLimitMessage, errorCode: "direct_checkout_limit" }); return;
    }
    if (!payer && (checkoutRequest?.requiresPayerLogin === true || isOpenAcceptCheckout(checkoutRequest))) {
      res.status(401).json({ error: "Connect your wallet to start a payment." }); return;
    }
    const resolvedChainId = paymentChainId(chainId ?? SERA_MAINNET_CHAIN_ID);
    if (!resolvedChainId || (resolvedChainId !== SERA_MAINNET_CHAIN_ID && !isTestnetChainEnabled(resolvedChainId))) {
      res.status(400).json({ error: "Unsupported payment network", errorCode: "unsupported_chain" }); return;
    }
    const normalizedMerchantAddress = merchantAddress.toLowerCase();
    const merchantAddressCompliance = await screenWalletAddress(normalizedMerchantAddress, "recipient_wallet");
    if (merchantAddressCompliance.blocked) {
      res.status(503).json({ error: merchantAddressCompliance.message, errorCode: "screening_unavailable", compliance: merchantAddressCompliance });
      return;
    }
    let resolved: Awaited<ReturnType<typeof resolvePaymentMerchant>>;
    try {
      resolved = await resolvePaymentMerchant(normalizedMerchantAddress, paymentIntentId, req.body.checkoutPayload, checkoutRequest, resolvedChainId, qr);
    } catch (error) {
      if (error instanceof CheckoutPayloadError) throw error;
      res.status(404).json({ error: "Merchant not found" }); return;
    }
    const { merchant, toAddress, qrRequestId } = resolved;
    const id = attemptId || uuidv4();
    const previousAttempt = attemptId ? await getTransactionById(attemptId) : undefined;
    const sameAttempt = (existing: Transaction) => {
      const previousReferences = transactionNotesMeta(existing.notes);
      return existing.merchantId === merchant.id
        && (existing.qrRequestId ?? null) === qrRequestId
        && (existing.fromAddress?.toLowerCase() ?? "") === payer
        && existing.toAddress.toLowerCase() === toAddress.toLowerCase()
        && existing.coin.toUpperCase() === coinSymbol
        && Number(existing.chainId) === resolvedChainId
        && sameMicroAmount(String(existing.amount), normalizedAmount)
        && existing.status === "pending"
        && existing.verified === 0
        && existing.txHash == null
        && !isSeraSwapTransaction(existing)
        && previousReferences.orderId === orderId
        && previousReferences.paymentIntentId === paymentIntentId;
    };
    const staleAttempt = { error: "This payment attempt can no longer be reused.", errorCode: "payment_attempt_stale" };
    if (previousAttempt && !sameAttempt(previousAttempt)) {
      res.status(409).json(staleAttempt);
      return;
    }
    const payableReference = previousAttempt ? null : await resolvePayableReferenceAmount({
      merchant,
      receiveCoin: coinSymbol,
      receiverAddress: toAddress,
      chainId: resolvedChainId,
      paymentIntentId,
      orderId,
    });
    const toAddressCompliance = await screenWalletAddress(toAddress, "recipient_wallet", merchant.id);
    if (toAddressCompliance.blocked) {
      res.status(503).json({ error: toAddressCompliance.message, errorCode: "screening_unavailable", compliance: toAddressCompliance });
      return;
    }
    let paymentToken: SeraToken;
    try {
      if (checkoutRequest && "receiveToken" in checkoutRequest) {
        paymentToken = (await resolveAcceptCheckoutTokens(resolvedChainId, coinSymbol)).receive;
        assertCheckoutTokenIdentity(checkoutRequest.receiveToken, paymentToken);
        if (checkoutRequest.payCoin === coinSymbol) assertCheckoutTokenIdentity(checkoutRequest.payToken, paymentToken);
      } else {
        paymentToken = await resolveSeraTokenForChain(resolvedChainId, coinSymbol);
      }
      toRawTokenAmount(normalizedAmount, paymentToken.decimals);
    } catch (error) {
      if (error instanceof SeraQuoteValidationError) {
        const response = seraRouteErrorResponse(error);
        res.status(response.status).json(response.body);
        return;
      }
      res.status(400).json({ error: error instanceof Error ? error.message : "Unsupported coin on this network" });
      return;
    }
    if (payableReference) {
      assertAmountMatchesReference(normalizedAmount, payableReference.amount, { exact: true, label: payableReference.label });
    }
    if (!previousAttempt) {
      const invoiceReference = bindInvoiceReference({ id, merchantId: merchant.id, chainId: resolvedChainId, toAddress }, checkoutRequest);
      const created = await createDirectTransactionWithReservation({
        transaction: {
        id,
        merchantId: merchant.id,
        ...(qrRequestId && { qrRequestId }),
        toAddress,
        coin: coinSymbol,
        amount: normalizedAmount,
        fromAddress: payer || null,
        chainId: resolvedChainId,
        status: "pending",
        verified: 0,
        notes: orderId || paymentIntentId || paymentUrl || invoiceReference.invoiceReference
          ? JSON.stringify({
              ...invoiceReference,
              ...(orderId ? { orderId, source: "public_menu" } : {}),
              ...(paymentIntentId ? { paymentIntentId } : {}),
              ...(paymentUrl ? { paymentUrl } : {}),
            })
          : null,
        },
        orderId,
        paymentIntentId,
      }).catch(async (error: unknown) => {
        if (!attemptId || !errorHasDatabaseConstraint(error, "transactions_pkey")) throw error;
        const winner = await getTransactionById(attemptId);
        return { outcome: winner && sameAttempt(winner) ? "retry" as const : "stale" as const };
      });
      if (created.outcome === "stale") { res.status(409).json(staleAttempt); return; }
      if (created.outcome === "binding_conflict") {
        res.status(409).json({
          error: "Another payment has already claimed this checkout.",
          errorCode: "payment_already_submitted",
        });
        return;
      }
    }
    res.json({
      txId: id,
      toAddress,
      coin: coinSymbol,
      amount: normalizedAmount,
      chainId: resolvedChainId,
      ...(payer ? { transferAuthorization: signDirectCheckout({
        txId: id, payer, chainId: resolvedChainId, recipient: toAddress,
        token: paymentToken.address, units: toRawTokenAmount(normalizedAmount, paymentToken.decimals),
      }) } : {}),
      tokenAddress: paymentToken.address,
      tokenDecimals: paymentToken.decimals,
    });
  } catch (e) {
    if (e instanceof PaymentBindingError) { res.status(e.status).json({ error: e.message }); return; }
    if (e instanceof CheckoutPayloadError) { res.status(e.status).json({ error: e.message }); return; }
    logSeraOperationFailure("payment-route", e); res.status(500).json({ error: "Internal server error" });
  }
});

async function quotePaymentPreview(input: {
  baseUrl: string; chainId: number; fromToken: SeraToken; toToken: SeraToken; receiver: string;
  requestedInputRaw?: string; targetOutputRaw?: string; merchantId?: string;
  owner?: `0x${string}`; expiresAt?: number;
}) {
  const { baseUrl, chainId, fromToken, toToken, receiver, targetOutputRaw, merchantId } = input;
  const [rawConfig, seraNowSec] = await Promise.all([
    callSeraApi<unknown>({ baseUrl, path: "/config", authMode: "none", merchantId }),
    getSeraServerTimestamp(baseUrl, merchantId),
  ]);
  const owner = input.owner ?? getSeraPreflightProbeAddress();
  const startedAt = Date.now();
  const expiration = Math.min(seraNowSec + 300, checkoutIntentDeadline(input.expiresAt,
    Math.max(seraNowSec, Math.floor(startedAt / 1000))));
  if (owner === receiver.toLowerCase()) {
    throw new SeraQuoteValidationError("invalid_config", "The preview owner and recipient must differ.");
  }
  const minimum = BigInt(fromToken.min_trade_amount_raw || "0");
  const solve = (amount: string, target?: string, mode: "pay_more" | "receive_less" = "pay_more") =>
    solveSeraFixedOutputQuote({
      initialRequest: { from_token: fromToken.address.toLowerCase() as `0x${string}`,
        to_token: toToken.address.toLowerCase() as `0x${string}`, from_amount: amount,
        owner_address: owner, recipient: receiver.toLowerCase() as `0x${string}`,
        expiration, gas_mode: mode },
      targetOutputRaw: target,
      minimumInputRaw: minimum.toString(), minimumInputSymbol: fromToken.symbol,
      config: rawConfig, expectedChainId: chainId, serverTime: seraNowSec, policy: getSeraFixedOutputPolicy(),
      requestQuote: body => callSeraApi<unknown>({ baseUrl, path: "/swap/quote",
        method: "POST", body, authMode: "none", merchantId }),
    });
  let requested = input.requestedInputRaw;
  if (!requested && targetOutputRaw) {
    // A quote in the other direction says nothing about this payer's available liquidity.
    // For a common peg start at parity, then let the solver check the real amount and resize.
    const payScale = 10n ** BigInt(fromToken.decimals);
    let numerator = payScale;
    let denominator = 10n ** BigInt(toToken.decimals);
    if (!fromToken.currency || fromToken.currency !== toToken.currency) {
      const sampleRaw = minimum > payScale ? minimum : payScale;
      const sample = await solve(sampleRaw.toString());
      numerator = sampleRaw;
      denominator = BigInt(sample.quote.routeParams.minOutputAmount);
    }
    requested = ((BigInt(targetOutputRaw) * numerator + denominator - 1n) / denominator).toString();
  }
  if (!requested) throw new SeraQuoteValidationError("invalid_request", "Enter an amount to estimate.");
  const result = await solve(requested, targetOutputRaw, targetOutputRaw ? "pay_more" : "receive_less");
  if (input.owner) {
    const now = Date.now();
    checkoutIntentDeadline(Math.min(input.expiresAt ?? Infinity, result.quote.expiresAt * 1000),
      Math.max(Math.floor(now / 1000), seraNowSec + Math.floor((now - startedAt) / 1000)));
  }
  return { result, seraNowSec };
}

// Invoices accept at most six decimal places. Round a spending bound up and a receiving floor down.
function invoiceQuoteAmount(raw: string, decimals: number, roundUp: boolean) {
  const step = 10n ** BigInt(Math.max(0, decimals - 6));
  const units = (BigInt(raw) + (roundUp ? step - 1n : 0n)) / step * step;
  if (units <= 0n) throw new SeraQuoteValidationError("amount_below_min", "The quoted amount is too small.");
  const amount = fromRawTokenAmount(units, decimals);
  if (!amountStringSchema.safeParse(amount).success)
    throw new SeraQuoteValidationError("invalid_request", "The quoted amount is outside the supported invoice range.");
  return amount;
}

const estimateInput = z.strictObject({
  chainId: z.union([z.literal(1), z.literal(11155111)]), payCoin: z.string().regex(COIN_SYMBOL_RE),
  receiveCoin: z.string().regex(COIN_SYMBOL_RE), side: z.enum(["pay", "receive"]), amount: amountStringSchema,
});

paymentRouter.post("/payment/estimate", async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  const parsed = estimateInput.safeParse(req.body);
  if (!parsed.success || parsed.data.payCoin === parsed.data.receiveCoin) {
    res.status(400).json({ errorCode: "invalid_request" }); return;
  }
  try {
    const { chainId, payCoin, receiveCoin, side, amount } = parsed.data;
    const baseUrl = getSeraApiBaseUrlForChain(chainId);
    const [fromToken, toToken] = await Promise.all([resolveSeraSwapToken(baseUrl, payCoin), resolveSeraSwapToken(baseUrl, receiveCoin)]);
    const decimals = side === "pay" ? fromToken.decimals : toToken.decimals;
    if ((amount.split(".")[1]?.length ?? 0) > decimals) {
      throw new SeraQuoteValidationError("invalid_request", "The amount exceeds token precision.");
    }
    const raw = toRawTokenAmount(amount, decimals);
    const { result } = await quotePaymentPreview({
      baseUrl, chainId, fromToken, toToken, receiver: "0x0000000000000000000000000000000000000001",
      ...(side === "pay" ? { requestedInputRaw: raw } : { targetOutputRaw: raw }),
    });
    res.json({
      payAmount: side === "pay" ? amount : invoiceQuoteAmount(result.finalRequest.from_amount, fromToken.decimals, true),
      maximumPayAmount: invoiceQuoteAmount(result.quote.routeParams.maxInputAmount, fromToken.decimals, true),
      receiveAmount: side === "receive" ? amount : invoiceQuoteAmount(result.quote.routeParams.minOutputAmount, toToken.decimals, false),
    });
  } catch (error) {
    const failure = seraRouteErrorResponse(error);
    res.status(failure.status).json(failure.body);
  }
});

/**
 * Merchant-authenticated, disposable liquidity check used immediately before
 * generating a cross-currency QR. It persists no payment and deliberately
 * returns no quote UUID, Permit payload, or signable Intent.
 */
export async function preflightMerchantPayment(req: any, res: Response) {
  res.setHeader("Cache-Control", "no-store");
  try {
    const receiverAddress = String(req.body.receiverAddress ?? req.body.merchantAddress ?? "").trim().toLowerCase();
    const payCoin = String(req.body.payCoin ?? "").trim().toUpperCase();
    const receiveCoin = String(req.body.receiveCoin ?? "").trim().toUpperCase();
    let receiveAmount: string;
    let estimatedPayAmount: string;
    try {
      receiveAmount = normalizeDecimalAmount(req.body.receiveAmount);
      estimatedPayAmount = normalizeDecimalAmount(req.body.estimatedPayAmount ?? req.body.payAmount);
    } catch (error) {
      throw new SeraQuoteValidationError(
        "invalid_request",
        error instanceof Error ? error.message : "Invalid payment amount",
        { field: "amount" },
      );
    }
    const chainId = paymentChainId(req.body.chainId ?? SERA_MAINNET_CHAIN_ID);

    if (!/^0x[0-9a-f]{40}$/.test(receiverAddress)) {
      res.status(400).json({ error: "Invalid receiverAddress", errorCode: "invalid_request" });
      return;
    }
    if (!COIN_SYMBOL_RE.test(payCoin) || !COIN_SYMBOL_RE.test(receiveCoin)) {
      res.status(400).json({ error: "Invalid coin", errorCode: "invalid_request" });
      return;
    }
    if (!chainId || (chainId !== SERA_MAINNET_CHAIN_ID && !isTestnetChainEnabled(chainId))) {
      res.status(400).json({ error: `Sera payments are not supported on chain ${chainId}`, errorCode: "unsupported_chain" });
      return;
    }

    let resolved: Awaited<ReturnType<typeof resolvePaymentMerchant>>;
    try {
      resolved = receiverAddress === req.merchant.walletAddress.toLowerCase()
        ? { merchant: req.merchant, toAddress: receiverAddress, qrRequestId: null }
        : await resolvePaymentMerchant(receiverAddress, null, undefined, null, chainId);
    } catch (error) {
      if (error instanceof CheckoutPayloadError) { res.status(error.status).json({ error: error.message, errorCode: "unsupported_chain" }); return; }
      res.status(404).json({ error: "Merchant receiver not found", errorCode: "invalid_request" });
      return;
    }
    if (resolved.merchant.id !== req.merchant.id) {
      res.status(403).json({ error: "Receiver address does not belong to this merchant", errorCode: "invalid_request" });
      return;
    }
    const recipientCompliance = await screenWalletAddress(resolved.toAddress, "recipient_wallet", req.merchant.id);
    if (recipientCompliance.blocked) {
      res.status(503).json({ error: recipientCompliance.message, errorCode: "screening_unavailable", compliance: recipientCompliance });
      return;
    }

    const baseUrl = getSeraApiBaseUrlForChain(chainId);
    const [fromToken, toToken] = await Promise.all([
      resolveSeraSwapToken(baseUrl, payCoin),
      resolveSeraSwapToken(baseUrl, receiveCoin),
    ]);
    let requestedInputRaw: string;
    let targetOutputRaw: string;
    try {
      requestedInputRaw = toRawTokenAmount(estimatedPayAmount, fromToken.decimals);
      targetOutputRaw = toRawTokenAmount(receiveAmount, toToken.decimals);
    } catch (error) {
      throw new SeraQuoteValidationError(
        "invalid_request",
        error instanceof Error ? error.message : "Payment amount exceeds token precision",
        { field: "amount" },
      );
    }

    if (payCoin === receiveCoin) {
      if (exceedsDirectCheckoutLimit(receiveAmount)) throw new SeraQuoteValidationError("invalid_request", directCheckoutLimitMessage);
      if (fromToken.address.toLowerCase() !== toToken.address.toLowerCase()) {
        throw new SeraQuoteValidationError("invalid_config", "Sera returned inconsistent token metadata for a direct payment");
      }
      if (requestedInputRaw !== targetOutputRaw) {
        throw new SeraQuoteValidationError(
          "invalid_request",
          "A direct payment must pay exactly the requested receive amount",
          { field: "estimatedPayAmount" },
        );
      }
      res.json({
        executable: true,
        advisory: false,
        requiresCustomerRequote: false,
        direct: true,
        source: "direct-payment",
        chainId,
        toAddress: resolved.toAddress,
        payCoin,
        receiveCoin,
        requestedPayAmount: estimatedPayAmount,
        maximumPayAmount: receiveAmount,
        targetReceiveAmount: receiveAmount,
        minimumReceiveAmount: receiveAmount,
        checkedAt: Math.floor(Date.now() / 1000),
      });
      return;
    }

    const { result, seraNowSec } = await quotePaymentPreview({
      baseUrl, chainId, fromToken, toToken, receiver: resolved.toAddress,
      requestedInputRaw, targetOutputRaw, merchantId: req.merchant.id,
    });
    const summary = toSeraPreflightSummary(result, seraNowSec);
    res.json({
      ...summary,
      chainId,
      toAddress: resolved.toAddress,
      payCoin,
      receiveCoin,
      requestedPayAmount: estimatedPayAmount,
      quotedPayAmount: fromRawTokenAmount(result.finalRequest.from_amount, fromToken.decimals),
      maximumPayAmount: fromRawTokenAmount(result.quote.routeParams.maxInputAmount, fromToken.decimals),
      targetReceiveAmount: receiveAmount,
      minimumReceiveAmount: fromRawTokenAmount(result.quote.routeParams.minOutputAmount, toToken.decimals),
    });
  } catch (error) {
    logSeraOperationFailure("payment/swap/preflight", error);
    const response = seraRouteErrorResponse(error);
    res.status(response.status).json(response.body);
  }
}

paymentRouter.post("/payment/swap/quote", async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  let checkoutAttemptKeyForConflict: string | null = null;
  try {
    const signedCheckoutPayload = typeof req.body.checkoutPayload === "string"
      ? req.body.checkoutPayload.trim()
      : "";
    const { checkoutRequest, qr } = await bindCheckoutRequest(signedCheckoutPayload || undefined);
    const merchantAddress = String(checkoutRequest?.receiverAddress ?? req.body.merchantAddress ?? "").trim();
    const payerAddress = String(req.body.payerAddress ?? "").trim().toLowerCase();
    const payCoin = String(req.body.payCoin ?? "").trim().toUpperCase();
    const receiveCoin = String(checkoutRequest?.receiveCoin ?? req.body.receiveCoin ?? "").trim().toUpperCase();
    const payerSetsAmount = checkoutRequest != null && checkoutRequest.amount === undefined &&
      !checkoutRequest.orderId && !checkoutRequest.orderItems?.length;
    let payAmount = "";
    let requestedReceiveAmount: string | null = null;
    try {
      payAmount = normalizeDecimalAmount(req.body.payAmount);
      if (payerSetsAmount && !amountStringSchema.safeParse(payAmount).success) {
        throw new Error("Enter a positive amount with at most 18 whole-number digits and 6 decimals.");
      }
      // For a signed open link the payer specifies a spend in the input token.
      // Itemised checkouts can still supply their separately calculated total.
      const checkoutAmount = typeof checkoutRequest?.amount === "string" ? checkoutRequest.amount : "";
      requestedReceiveAmount = checkoutAmount
        ? normalizeDecimalAmount(checkoutAmount)
        : !payerSetsAmount && req.body.receiveAmount
          ? normalizeDecimalAmount(req.body.receiveAmount)
          : null;
    } catch (error: any) {
      res.status(400).json({ error: error?.message || "Invalid amount" });
      return;
    }
    const chainId = paymentChainId((checkoutRequest ? checkoutRequest.chainId : req.body.chainId) ?? SERA_MAINNET_CHAIN_ID);
    if (!chainId || (chainId !== SERA_MAINNET_CHAIN_ID && !isTestnetChainEnabled(chainId))) {
      res.status(400).json({ error: "Unsupported payment network", errorCode: "unsupported_chain" }); return;
    }
    if (!checkoutRequest && (req.body.orderId || req.body.paymentIntentId)) {
      throw new CheckoutPayloadError("Order and payment-intent references require a signed checkout payload.");
    }
    // Do not let an unsigned body attach a second obligation to an otherwise
    // valid signed checkout link.
    const paymentIntentReference = checkoutRequest ? checkoutRequest.paymentIntentId : req.body.paymentIntentId;
    const orderReference = checkoutRequest ? checkoutRequest.orderId : req.body.orderId;
    const paymentIntentId = typeof paymentIntentReference === "string" ? paymentIntentReference : null;
    const orderId = typeof orderReference === "string" ? orderReference : null;
    const requestedExpiration = Number(req.body.expiration);
    const requestedTxId = typeof req.body.txId === "string" ? req.body.txId.trim() : "";
    const previousQuoteUuid = typeof req.body.previousQuoteUuid === "string"
      ? req.body.previousQuoteUuid.trim()
      : "";

    if (!/^0x[0-9a-fA-F]{40}$/.test(merchantAddress)) { res.status(400).json({ error: "Invalid merchantAddress" }); return; }
    if (!/^0x[0-9a-fA-F]{40}$/.test(payerAddress)) { res.status(400).json({ error: "Invalid payerAddress" }); return; }
    if (!COIN_SYMBOL_RE.test(payCoin) || !COIN_SYMBOL_RE.test(receiveCoin)) { res.status(400).json({ error: "Invalid coin" }); return; }
    if (payCoin === receiveCoin) { res.status(400).json({ error: "Sera swap quote requires different pay and receive coins." }); return; }

    if (checkoutRequest?.requiresPayerLogin === true || isOpenAcceptCheckout(checkoutRequest)) {
      try {
        const identity = await verifyPrivyRequest(req);
        await assertPrivyWalletOwnership(identity, payerAddress);
      } catch (error) {
        sendPrivyAuthError(res, error);
        return;
      }
    }

    const payerCompliance = await screenWalletAddress(payerAddress, "payer_wallet");
    if (payerCompliance.blocked) {
      res.status(503).json({ error: payerCompliance.message, errorCode: "screening_unavailable", compliance: payerCompliance });
      return;
    }

    const { merchant, toAddress, qrRequestId } = await resolvePaymentMerchant(merchantAddress, paymentIntentId, signedCheckoutPayload, checkoutRequest, chainId, qr);
    const recipientCompliance = await screenWalletAddress(toAddress, "recipient_wallet", merchant.id);
    if (recipientCompliance.blocked) {
      res.status(503).json({ error: recipientCompliance.message, errorCode: "screening_unavailable", compliance: recipientCompliance });
      return;
    }
    const checkoutAttemptKey = checkoutRequest && signedCheckoutPayload
      ? deriveSeraCheckoutAttemptKey(signedCheckoutPayload, payerAddress)
      : null;
    checkoutAttemptKeyForConflict = checkoutAttemptKey;
    if (checkoutAttemptKey) {
      const activeAttempt = await getActiveSeraSwapTransactionByCheckoutAttemptKey(checkoutAttemptKey);
      if (activeAttempt && (
        activeAttempt.status === "confirming"
        || !(
          requestedTxId === activeAttempt.id
          && previousQuoteUuid
          && activeAttempt.quoteUuid === previousQuoteUuid
        )
      )) {
        // A signed checkout snapshot + payer may own only one unresolved swap.
        // This survives wallet-tab/session loss; the new page watches payment A
        // instead of creating and signing payment B.
        res.status(409).json({
          error: "This wallet already has a Sera payment for this checkout in progress.",
          errorCode: "payment_attempt_in_progress",
          detail: { txId: activeAttempt.id, status: activeAttempt.status },
        });
        return;
      }
    }

    const payableReference = await resolvePayableReferenceAmount({
      merchant,
      receiveCoin,
      receiverAddress: toAddress,
      chainId,
      paymentIntentId,
      orderId,
    });

    if (!chainId || (chainId !== SERA_MAINNET_CHAIN_ID && !isTestnetChainEnabled(chainId))) {
      throw new SeraQuoteValidationError(
        "unsupported_chain",
        `Sera payments are not supported on chain ${chainId}`,
        { field: "chainId" },
      );
    }
    const baseUrl = getSeraApiBaseUrlForChain(chainId);
    const checkedTokens = async () => {
      if (checkoutRequest && "receiveToken" in checkoutRequest) {
        const { receive, pay } = await resolveAcceptCheckoutTokens(chainId, receiveCoin, payCoin);
        assertCheckoutTokenIdentity(checkoutRequest.receiveToken, receive);
        // The preset suggests an asset. A customer can still select another token.
        if (payCoin === checkoutRequest.payCoin) assertCheckoutTokenIdentity(checkoutRequest.payToken, pay);
        return [pay, receive] as const;
      }
      return Promise.all([resolveSeraSwapToken(baseUrl, payCoin), resolveSeraSwapToken(baseUrl, receiveCoin)]);
    };
    const [[fromToken, toToken], rawConfig, seraNowSec] = await Promise.all([
      checkedTokens(),
      callSeraApi<unknown>({ baseUrl, path: "/config", authMode: "none", merchantId: merchant.id }),
      getSeraServerTimestamp(baseUrl, merchant.id),
    ]);
    const deployment = validateSeraDeploymentConfig(rawConfig, chainId);
    // Sera explicitly requires deadlines to be based on GET /system/time.
    // This avoids rejecting otherwise valid payments when a phone clock drifts.
    const requestedDeadline = Number.isInteger(requestedExpiration) && requestedExpiration > seraNowSec + MIN_CHECKOUT_QUOTE_WINDOW_SECONDS
      ? requestedExpiration : seraNowSec + 300;
    const startedAt = Date.now();
    const linkDeadline = checkoutIntentDeadline(checkoutRequest?.expiresAt, Math.max(seraNowSec, Math.floor(startedAt / 1000)));
    const expiration = Math.min(requestedDeadline, seraNowSec + 300, linkDeadline);

    let fromAmountRaw: string;
    let targetOutputRaw: string | undefined;
    try {
      fromAmountRaw = toRawTokenAmount(payAmount, fromToken.decimals);
      targetOutputRaw = requestedReceiveAmount
        ? toRawTokenAmount(requestedReceiveAmount, toToken.decimals)
        : undefined;
    } catch (error) {
      throw new SeraQuoteValidationError(
        "invalid_request",
        error instanceof Error ? error.message : "Payment amount exceeds token precision",
        { field: "amount" },
      );
    }
    const initialRequest: SeraSwapQuoteRequest = {
      from_token: fromToken.address.toLowerCase() as `0x${string}`,
      to_token: toToken.address.toLowerCase() as `0x${string}`,
      from_amount: fromAmountRaw,
      owner_address: payerAddress as `0x${string}`,
      recipient: toAddress as `0x${string}`,
      expiration,
      gas_mode: payerSetsAmount ? "receive_less" : "pay_more",
    };
    const quoteResult = await solveSeraFixedOutputQuote({
      initialRequest,
      targetOutputRaw,
      minimumInputRaw: fromToken.min_trade_amount_raw || "0",
      minimumInputSymbol: fromToken.symbol,
      config: rawConfig,
      expectedChainId: chainId,
      serverTime: seraNowSec,
      policy: getSeraFixedOutputPolicy(),
      requestQuote: (request) => callSeraApi<unknown>({
        baseUrl,
        path: "/swap/quote",
        method: "POST",
        body: request,
        authMode: "none",
        merchantId: merchant.id,
      }),
    });
    // An external quote or fixed-output retry can return too late to sign.
    // Leave it unissued rather than creating an already-expired pending row.
    const receivedAt = Date.now();
    checkoutIntentDeadline(checkoutRequest?.expiresAt, Math.max(
      Math.floor(receivedAt / 1000), seraNowSec + Math.floor((receivedAt - startedAt) / 1000),
    ));
    const quote = quoteResult.quote;
    const routeParams = quote.routeParams;
    const quoteUuid = quote.uuid;
    // Bind the signed recipient and amount limits to the stored CLOB quote.
    const intentHash = hashSeraIntentStruct(routeParams);
    const expectedReceiveAmount = requestedReceiveAmount ?? fromRawTokenAmount(routeParams.minOutputAmount, toToken.decimals);
    if (payableReference) {
      assertAmountMatchesReference(expectedReceiveAmount, payableReference.amount, { exact: false, label: payableReference.label });
    }
    const maximumPayAmount = fromRawTokenAmount(routeParams.maxInputAmount, fromToken.decimals);
    const authorization = quote.permit;
    const permitDeadlineSeconds = authorization?.typedData?.message.deadline ?? null;
    const quoteExpiresAt = new Date(quote.expiresAt * 1000);
    const intentDeadline = new Date(Number(routeParams.deadline) * 1000);
    const permitDeadlineDate = permitDeadlineSeconds === null
      ? null
      : new Date(Number(permitDeadlineSeconds) * 1000);
    const txId = requestedTxId || uuidv4();
    const transactionNotes = JSON.stringify({
      type: "sera_swap_quote",
      ...bindInvoiceReference({ id: txId, merchantId: merchant.id, chainId, toAddress }, checkoutRequest),
      ...(checkoutRequest ? { checkoutReference: signedCheckoutPayload.split(".").pop() } : {}),
      quoteUuid,
      intentHash,
      paymentIntentId,
      orderId,
      payToken: fromToken.address,
      receiveToken: toToken.address,
      payTokenDecimals: fromToken.decimals,
      receiveTokenDecimals: toToken.decimals,
      chainId,
      expiresAt: quote.expiresAt,
      requestedPayAmount: payAmount,
      requestedReceiveAmount,
      quotedFeeBreakdown: quote.feeBreakdown,
      permitTypedData: authorization?.typedData ?? null,
      // Settlement proof must stay bound to the deployment that produced the
      // signed Intent. A later Sera config rotation must not make an in-flight
      // payment invisible to reconciliation.
      seraDeployment: {
        seraAddress: deployment.seraAddress,
        vaultAddress: deployment.vaultAddress,
        sorAddress: deployment.sorAddress,
      },
    });

    const lifecycle = {
      checkoutAttemptKey,
      amount: expectedReceiveAmount,
      payAmount: maximumPayAmount,
      quoteUuid,
      routeUuid: routeParams.uuid,
      intentHash,
      tradeId: null,
      payTokenAddress: routeParams.inputToken,
      receiveTokenAddress: routeParams.outputToken,
      seraAddress: deployment.seraAddress,
      seraVaultAddress: deployment.vaultAddress,
      seraSorAddress: deployment.sorAddress,
      payTokenDecimals: fromToken.decimals,
      receiveTokenDecimals: toToken.decimals,
      requestedPayAmountRaw: quoteResult.initialRequest.from_amount,
      maximumPayAmountRaw: routeParams.maxInputAmount,
      targetReceiveAmountRaw: quoteResult.targetOutputRaw,
      minimumReceiveAmountRaw: routeParams.minOutputAmount,
      initialDepositAmountRaw: routeParams.initialDepositAmount,
      quoteExpiresAt,
      intentDeadline,
      permitRequired: authorization?.authorizationKind === "permit" ? 1 : 0,
      permitDeadline: permitDeadlineDate,
      submitState: "quote_ready" as const,
      submittedBlockNumber: null,
      seraStatus: "quoted",
      actualPayAmountRaw: null,
      actualReceiveAmountRaw: null,
      feeAmountRaw: null,
      feeTokenAddress: null,
      settlementTxHash: null,
      failureCode: null,
      seraOutcomeSyncedAt: null,
      notes: transactionNotes,
    };

    if (requestedTxId) {
      const existing = await getTransactionById(requestedTxId);
      const existingNotes = existing ? parseSeraTransactionNotes(existing.notes) : {};
      const existingReference = existing ? transactionNotesMeta(existing.notes) : null;
      const sameTarget = requestedReceiveAmount === null
        ? existingNotes.requestedReceiveAmount === null
        : existing?.targetReceiveAmountRaw === quoteResult.targetOutputRaw;
      const samePayment = existing
        && existing.status === "pending"
        && existing.merchantId === merchant.id
        && (existing.qrRequestId ?? null) === qrRequestId
        && existing.fromAddress?.toLowerCase() === payerAddress
        && existing.toAddress.toLowerCase() === toAddress.toLowerCase()
        && existing.coin === receiveCoin
        && (existing.payCoin === payCoin || (payerSetsAmount && existing.checkoutAttemptKey === checkoutAttemptKey))
        && existing.chainId === deployment.chainId
        && (existing.checkoutAttemptKey == null || existing.checkoutAttemptKey === checkoutAttemptKey)
        && (existing.submitState === "quote_ready" || existing.submitState === null)
        && existingReference?.paymentIntentId === paymentIntentId
        && existingReference?.orderId === orderId
        && (sameTarget || (
          existing.targetReceiveAmountRaw === null
          && sameMicroAmount(String(existing.amount), expectedReceiveAmount)
        ));
      if (!samePayment || !previousQuoteUuid || existing?.quoteUuid !== previousQuoteUuid) {
        res.status(409).json({ error: "The previous Sera quote can no longer be refreshed.", errorCode: "quote_stale" });
        return;
      }
      const refreshed = await refreshSeraSwapQuote(txId, previousQuoteUuid, { ...lifecycle, payCoin });
      if (!refreshed) {
        res.status(409).json({ error: "The previous Sera quote changed while it was being refreshed.", errorCode: "quote_stale" });
        return;
      }
    } else {
      await createTransaction({
        id: txId,
        merchantId: merchant.id,
        ...(qrRequestId && { qrRequestId }),
        fromAddress: payerAddress,
        toAddress,
        coin: receiveCoin,
        chainId: deployment.chainId,
        status: "pending",
        verified: 0,
        payCoin,
        ...lifecycle,
      });
    }
    res.json({
      txId,
      chainId: deployment.chainId,
      toAddress,
      payCoin,
      receiveCoin,
      payAmount: maximumPayAmount,
      requestedPayAmount: payAmount,
      expectedReceiveAmount,
      quoteUuid,
      quote: {
        uuid: quote.uuid,
        route_params: routeParams,
        fee_breakdown: {
          gas_cost_usd: quote.feeBreakdown.gasCostUsd,
          gas_cost_from_token: quote.feeBreakdown.gasCostFromToken,
        },
        expires_at: quote.expiresAt,
        permit: authorization ? {
          permit_supported: authorization.permitSupported,
          permit_required: authorization.permitRequired,
          token: authorization.token,
          spender: authorization.spender,
          owner: authorization.owner,
          value_raw: authorization.valueRaw,
          current_allowance_raw: authorization.currentAllowanceRaw,
          nonce: authorization.nonce,
          suggested_deadline: authorization.suggestedDeadline,
          domain: authorization.domain,
          eip712: authorization.typedData,
        } : null,
      },
      intentTypedData: {
        domain: deployment.eip712Domain,
        types: SERA_INTENT_TYPES,
        primaryType: "Intent",
        message: routeParams,
      },
      permitTypedData: authorization?.typedData ?? null,
      permitDeadline: permitDeadlineSeconds,
      approvalRequired: authorization?.authorizationKind === "approval",
      approvalSpender: authorization?.authorizationKind === "approval" ? authorization.spender : null,
      approvalAmountRaw: authorization?.authorizationKind === "approval" ? authorization.valueRaw : null,
      feeBreakdown: quote.feeBreakdown,
      quoteExpiresAt: quote.expiresAt,
      request: {
        ...quoteResult.finalRequest,
        from_symbol: payCoin,
        to_symbol: receiveCoin,
      },
    });
  } catch (e: any) {
    if (checkoutAttemptKeyForConflict && errorHasDatabaseConstraint(e, "uq_tx_active_checkout_attempt_key")) {
      const activeAttempt = await getActiveSeraSwapTransactionByCheckoutAttemptKey(checkoutAttemptKeyForConflict)
        .catch(() => undefined);
      if (activeAttempt) {
        res.status(409).json({
          error: "This wallet already has a Sera payment for this checkout in progress.",
          errorCode: "payment_attempt_in_progress",
          detail: { txId: activeAttempt.id, status: activeAttempt.status },
        });
        return;
      }
    }
    if (e instanceof PaymentBindingError) { res.status(e.status).json({ error: e.message }); return; }
    if (e instanceof CheckoutPayloadError) { res.status(e.status).json({ error: e.message }); return; }
    logSeraOperationFailure("payment/swap/quote", e);
    const response = seraRouteErrorResponse(e);
    res.status(response.status).json(response.body);
  }
});

/**
 * Sera matches and may settle the order inside POST /swap itself, so the 8s
 * default in callSeraApi regularly fired after Sera had accepted the order.
 * Give settlement room; the answer-lost handling below covers the rest.
 */
const SERA_SWAP_SUBMIT_TIMEOUT_MS = 25_000;

/**
 * Error codes that prove a request never reached Sera: no connection (or TLS
 * session) was ever established, so nothing could have been accepted.
 */
const SERA_NEVER_CONNECTED_CODES = new Set(["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "EHOSTUNREACH", "ENETUNREACH", "UND_ERR_CONNECT_TIMEOUT"]);

/**
 * True when Sera never answered the call, so its outcome is unknown: an abort
 * on our own timeout, ECONNRESET, ETIMEDOUT mid-read, undici's socket, headers
 * and body timeouts, a 2xx whose body could not be read. A SeraApiError is the
 * opposite case — Sera answered, and the answer was no — and so is a failure
 * to connect at all. Node's fetch wraps the socket error in a
 * TypeError("fetch failed") whose cause carries the code, hence the walk.
 */
function isSeraProvenNeverConnected(error: unknown): boolean {
  if (error instanceof SeraApiError) return false;
  for (let current: any = error, depth = 0; current && typeof current === "object" && depth < 5; current = current.cause, depth += 1) {
    const code = typeof current.code === "string" ? current.code.toUpperCase() : "";
    if (SERA_NEVER_CONNECTED_CODES.has(code) || /^ERR_TLS_|CERT|SSL/.test(code)) return true;
  }
  return false;
}

function parseSeraTransactionNotes(notes: string | null | undefined): Record<string, unknown> {
  if (!notes) return {};
  try {
    const parsed = JSON.parse(notes);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : {};
  } catch {
    return {};
  }
}

function timestampToUnixSeconds(value: Date | string | null | undefined): string | null {
  if (!value) return null;
  const milliseconds = new Date(value).getTime();
  if (!Number.isFinite(milliseconds) || milliseconds <= 0 || milliseconds % 1000 !== 0) return null;
  return String(milliseconds / 1000);
}

/** Reconstructs the exact Intent fields that were durably bound at quote time. */
function storedSeraIntent(tx: Transaction): SeraIntentMessage | null {
  const deadline = timestampToUnixSeconds(tx.intentDeadline);
  if (
    !tx.fromAddress
    || !tx.payTokenAddress
    || !tx.receiveTokenAddress
    || !tx.maximumPayAmountRaw
    || !tx.minimumReceiveAmountRaw
    || tx.initialDepositAmountRaw === null
    || !tx.routeUuid
    || !deadline
  ) return null;
  return {
    taker: tx.fromAddress,
    inputToken: tx.payTokenAddress,
    outputToken: tx.receiveTokenAddress,
    maxInputAmount: tx.maximumPayAmountRaw,
    minOutputAmount: tx.minimumReceiveAmountRaw,
    recipient: tx.toAddress,
    initialDepositAmount: tx.initialDepositAmountRaw,
    uuid: tx.routeUuid,
    deadline,
  };
}

function validSeraSignature(value: string): boolean {
  return value.length <= 16_386 && /^0x(?:[0-9a-fA-F]{2})+$/.test(value);
}

async function respondToPreviouslyClaimedSeraSwap(tx: Transaction, req: Request, res: Response) {
  if (tx.status === "confirmed" && tx.verified === 1 && tx.submitState === "settled") {
    // A previous process may have committed the terminal database state and
    // crashed before synchronizing the linked order or delivering its webhook.
    // The durable outcome marker makes this safe to resume on every read.
    void deliverSeraSwapOutcomeEffects(tx).catch((error) => {
      logSeraOperationFailure("payment/swap/outcome-recovery", error);
    });
    res.json({
      success: true,
      status: "confirmed",
      verified: true,
      tradeId: tx.tradeId ?? null,
      txHash: tx.settlementTxHash ?? tx.txHash ?? null,
      idempotent: true,
    });
    return;
  }
  if (tx.status === "failed" || tx.status === "canceled") {
    if (tx.status === "failed" && isSeraSwapTransaction(tx)) {
      void deliverSeraSwapOutcomeEffects(tx).catch((error) => {
        logSeraOperationFailure("payment/swap/outcome-recovery", error);
      });
    }
    res.status(409).json({
      success: false,
      status: tx.status,
      error: publicSeraFailure(tx.failureCode, tx.status).reason,
      errorCode: publicSeraFailure(tx.failureCode, tx.status).errorCode,
    });
    return;
  }
  void reconcileSeraSwapTransaction(tx, req).catch((error) => logSeraOperationFailure("payment/swap/reconcile-idempotent", error));
  res.json({
    success: true,
    status: "confirming",
    verified: false,
    tradeId: tx.tradeId ?? null,
    txHash: tx.settlementTxHash ?? tx.txHash ?? null,
    idempotent: true,
  });
}

paymentRouter.post("/payment/swap/submit", async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  let txForFailure: Transaction | undefined;
  // Where the order stands with Sera when an error reaches the catch below.
  // "unknown" from the instant POST /swap leaves this process until Sera
  // answers; "accepted" once it has, even if our own bookkeeping then throws.
  // Only "unsent", "rejected" and a proven non-delivery may fail the row —
  // anything else means the order may well be settling.
  let seraOutcome: "unsent" | "unknown" | "rejected" | "accepted" = "unsent";
  let seraTradeId: string | null = null;
  try {
    const txId = String(req.body.txId ?? "").trim();
    const quoteUuid = String(req.body.quoteUuid ?? req.body.uuid ?? "").trim();
    const signature = String(req.body.signature ?? "").trim();
    const permitSignature = typeof req.body.permitSignature === "string" ? req.body.permitSignature.trim() : "";
    const permitDeadline = req.body.permitDeadline ?? null;

    if (!txId) { res.status(400).json({ error: "Missing txId", errorCode: "invalid_request" }); return; }
    if (!quoteUuid) { res.status(400).json({ error: "Missing quoteUuid", errorCode: "invalid_request" }); return; }
    if (!validSeraSignature(signature)) {
      res.status(400).json({ error: "Invalid Sera intent signature", errorCode: "invalid_request" });
      return;
    }
    if (permitSignature && !validSeraSignature(permitSignature)) {
      res.status(400).json({ error: "Invalid permit signature", errorCode: "invalid_request" });
      return;
    }

    const tx = await getTransactionById(txId);
    if (!tx) { res.status(404).json({ error: "Transaction not found" }); return; }
    if (!isSeraSwapTransaction(tx) || !tx.quoteUuid || !tx.intentHash) {
      res.status(409).json({ error: getSeraPublicErrorMessage("invalid_quote"), errorCode: "invalid_quote" });
      return;
    }
    if (tx.quoteUuid !== quoteUuid) {
      res.status(409).json({ error: getSeraPublicErrorMessage("invalid_quote"), errorCode: "invalid_quote" });
      return;
    }
    if (tx.status === "confirmed" || tx.submitState === "settled") {
      await respondToPreviouslyClaimedSeraSwap(tx, req, res);
      return;
    }
    if (tx.status === "failed" || tx.status === "canceled") {
      await respondToPreviouslyClaimedSeraSwap(tx, req, res);
      return;
    }

    const route = storedSeraIntent(tx);
    if (
      !route
      || !tx.seraAddress
      || !/^0x[0-9a-fA-F]{40}$/.test(tx.seraAddress)
      || hashSeraIntentStruct(route).toLowerCase() !== tx.intentHash.toLowerCase()
    ) {
      res.status(409).json({ error: getSeraPublicErrorMessage("invalid_quote"), errorCode: "invalid_quote" });
      return;
    }

    const storedPermitDeadline = timestampToUnixSeconds(tx.permitDeadline);
    if (tx.permitRequired === 1) {
      if (!permitSignature || permitDeadline === null || permitDeadline === undefined || permitDeadline === "") {
        res.status(400).json({ error: getSeraPublicErrorMessage("allowance_insufficient"), errorCode: "allowance_insufficient" });
        return;
      }
      let submittedPermitDeadline: string;
      try {
        submittedPermitDeadline = BigInt(String(permitDeadline)).toString();
      } catch {
        res.status(400).json({ error: "Invalid permit deadline", errorCode: "invalid_request" });
        return;
      }
      if (!storedPermitDeadline || submittedPermitDeadline !== storedPermitDeadline) {
        res.status(409).json({ error: getSeraPublicErrorMessage("invalid_quote"), errorCode: "invalid_quote" });
        return;
      }
    } else if (permitSignature || (permitDeadline !== null && permitDeadline !== undefined && permitDeadline !== "")) {
      res.status(400).json({ error: "This quote does not accept Permit authorization", errorCode: "invalid_request" });
      return;
    }

    const storedNotes = parseSeraTransactionNotes(tx.notes);
    const permitTypedData = storedNotes.permitTypedData;
    if (
      tx.permitRequired === 1
      && (!permitTypedData || typeof permitTypedData !== "object" || Array.isArray(permitTypedData))
    ) {
      res.status(409).json({ error: getSeraPublicErrorMessage("invalid_quote"), errorCode: "invalid_quote" });
      return;
    }

    // An EOA can prove control offline. For contract wallets, authenticate
    // the payer here and let POST /swap verify the signed intent and permit.
    const signedByPayer = (typed: Parameters<typeof verifyTypedData>[0]) => verifyTypedData(typed).catch(() => false);
    const address = route.taker as `0x${string}`;
    const verifiedIntent = await signedByPayer({
      address, signature: signature as `0x${string}`, domain: {
        name: "Sera", version: "1", chainId: tx.chainId, verifyingContract: tx.seraAddress as `0x${string}`,
      },
      primaryType: "Intent", types: SERA_INTENT_TYPES, message: route,
    });
    const verifiedPermit = tx.permitRequired !== 1 || await signedByPayer({
      ...permitTypedData as object, address, signature: permitSignature,
    } as Parameters<typeof verifyTypedData>[0]);
    if (!verifiedIntent || !verifiedPermit) {
      try {
        await assertPrivyWalletOwnership(await verifyPrivyRequest(req), address);
      } catch (error) {
        sendPrivyAuthError(res, error);
        return;
      }
    }
    if (tx.status === "confirming") { await respondToPreviouslyClaimedSeraSwap(tx, req, res); return; }
    const baseUrl = getSeraApiBaseUrlForChain(tx.chainId);
    const access = checkoutWalletCredential(req, tx);
    const verifiedAccess = access ? await verifySeraApiCredential(baseUrl, access) : null;
    if (verifiedAccess?.unavailable) {
      res.status(503).json({ error: "Sera could not verify wallet access. Try again.", errorCode: "sera_unavailable" });
      return;
    }
    if (!verifiedAccess?.ok || verifiedAccess.ownerAddress?.toLowerCase() !== address.toLowerCase()) {
      if (access) invalidateWalletClobSession(req, res, tx.chainId === sepolia.id ? "sepolia" : "live", address);
      res.status(409).json({ error: "Enable Sera wallet access to track this payment.", errorCode: "wallet_access_required" });
      return;
    }
    const body: Record<string, unknown> = {
      uuid: quoteUuid,
      signature,
    };
    if (permitSignature) {
      body.permit_signature = permitSignature;
      // Send the canonical value bound to this quote, not an equivalent client
      // spelling such as leading-zero decimal text.
      body.permit_deadline = storedPermitDeadline;
    }

    if (BigInt(await getSeraServerTimestamp(baseUrl, tx.merchantId)) >= BigInt(route.deadline)) {
      res.status(409).json({ error: "This Sera quote has expired. Request a fresh quote.", errorCode: "quote_stale" });
      return;
    }
    const claim = await claimSeraSwapSubmission({
      transactionId: txId,
      quoteUuid,
      intentHash: tx.intentHash,
    });
    if (claim.outcome === "not_found") {
      res.status(404).json({ error: "Transaction not found" });
      return;
    }
    if (claim.outcome === "binding_mismatch") {
      res.status(409).json({ error: getSeraPublicErrorMessage("invalid_quote"), errorCode: "invalid_quote" });
      return;
    }
    if (claim.outcome === "binding_conflict") {
      res.status(409).json({
        error: "Another payment has already claimed this checkout.",
        errorCode: "payment_already_submitted",
      });
      return;
    }
    if (claim.outcome === "already_claimed") {
      await respondToPreviouslyClaimedSeraSwap(claim.transaction, req, res);
      return;
    }
    if (claim.outcome === "invalid_state") {
      const stale = Boolean(
        (claim.transaction.quoteExpiresAt && new Date(claim.transaction.quoteExpiresAt).getTime() <= Date.now())
        || (claim.transaction.intentDeadline && new Date(claim.transaction.intentDeadline).getTime() <= Date.now()),
      );
      res.status(409).json({
        error: getSeraPublicErrorMessage(stale ? "quote_stale" : "invalid_quote"),
        errorCode: stale ? "quote_stale" : "invalid_quote",
      });
      return;
    }
    txForFailure = claim.transaction;
    const preSubmitNotes = JSON.stringify({
      ...parseSeraTransactionNotes(claim.transaction.notes),
      type: "sera_swap",
      seraStatus: "submitting",
    });
    await updateSeraSwapLifecycle(txId, { notes: preSubmitNotes, seraStatus: "submitting" });
    notifySseClients(txId, { status: "confirming" });

    seraOutcome = "unknown";
    const result = await callSeraApi<Record<string, unknown>>({
      baseUrl,
      path: "/swap",
      method: "POST",
      body,
      authMode: "eip712",
      merchantId: tx.merchantId,
      timeoutMs: SERA_SWAP_SUBMIT_TIMEOUT_MS,
    });

    const publicResult = publicSeraSubmissionResult(result);
    const tradeId = publicResult.trade_id;
    const seraStatus = publicResult.status;
    const explicitlyRejected = result.success === false;
    if (!explicitlyRejected && (result.success !== true || !tradeId)) {
      // A 2xx response that does not satisfy Sera's documented success shape
      // cannot prove rejection. Preserve the at-most-once claim and recover
      // by Intent hash instead of telling the payer to submit another swap.
      throw new Error("Sera returned an indeterminate swap submission response");
    }
    seraOutcome = explicitlyRejected ? "rejected" : "accepted";
    seraTradeId = tradeId;
    const txHash = extractTransactionHash(result);
    const notes = JSON.stringify({
      ...parseSeraTransactionNotes(preSubmitNotes),
      type: "sera_swap",
      tradeId,
      seraStatus,
      seraSubmitResponse: publicResult,
    });

    if (explicitlyRejected) {
      const { reason, errorCode: code } = publicSeraFailure(result.error_code, "failed");
      // POST /swap was reached. Treat even an explicit provider rejection as
      // unresolved until CLOB order evidence is available: allowing a fresh attempt immediately could double-pay if the
      // response raced an accepted/on-chain order.
      const rejected = await claimSeraSwapPostNetworkUpdate({
        transactionId: txId,
        intentHash: tx.intentHash,
        quoteUuid,
        patch: {
          status: "confirming",
          notes: notesWithFailureReason(notes, reason),
          submitState: "settlement_unknown",
          seraStatus: "settlement_unknown",
          failureCode: `provider_rejected:${code}`.slice(0, 100),
        },
      });
      if (rejected.outcome !== "claimed") {
        if (rejected.outcome !== "not_found") await respondToPreviouslyClaimedSeraSwap(rejected.transaction, req, res);
        else res.status(404).json({ error: "Transaction not found" });
        return;
      }
      notifySseClients(txId, { status: "confirming" });
      void reconcileSeraSwapTransaction(rejected.transaction, req)
        .catch((error) => logSeraOperationFailure("payment/swap/reconcile-rejected", error));
      res.json({
        success: true,
        status: "confirming",
        tradeId,
        txHash,
        providerRejected: true,
        sera: publicResult,
      });
      return;
    }

    const accepted = await claimSeraSwapPostNetworkUpdate({
      transactionId: txId,
      intentHash: tx.intentHash,
      quoteUuid,
      patch: {
      status: "confirming",
      tradeId,
      submitState: "submitted",
      seraStatus,
      notes,
      },
    });
    if (accepted.outcome !== "claimed") {
      if (accepted.outcome !== "not_found") await respondToPreviouslyClaimedSeraSwap(accepted.transaction, req, res);
      else res.status(404).json({ error: "Transaction not found" });
      return;
    }
    txForFailure = accepted.transaction;
    notifySseClients(txId, { status: "confirming", txHash, tradeId });
    void getTransactionById(txId)
      .then((fresh) => fresh ? reconcileSeraSwapTransaction(fresh, req) : undefined)
      .catch((error) => logSeraOperationFailure("payment/swap/reconcile", error));
    // Even when POST /swap says "settled", its documented response does not
    // include the order identity, merchant credit, or recipient proof. Only
    // reconciliation may turn this row into a confirmed payment.
    res.json({ success: true, status: "confirming", tradeId, txHash, sera: publicResult });
  } catch (e: any) {
    const admissionCode = seraOutcome === "unknown" && e instanceof SeraApiError
      ? swapAdmissionRejection(e.status, e.detail, e.errorCode)
      : null;
    const response = admissionCode
      ? { status: e.status, body: { errorCode: admissionCode, error: getSeraPublicErrorMessage(admissionCode) } }
      : seraRouteErrorResponse(e);
    if (seraOutcome === "unknown" && e instanceof SeraApiError) {
      const detail = swapDiagnosticDetail(e.status, e.detail);
      console.error("[payment/swap/submit] Sera response", {
        ...seraErrorDiagnostic(e),
        ...(admissionCode && { code: admissionCode }),
        ...(detail && { detail }),
      });
    } else {
      logSeraOperationFailure("payment/swap/submit", e);
    }
    if (txForFailure && admissionCode === "quote_stale") {
      // This documented response proves this UUID was rejected before Sera
      // accepted an order, so the same transaction may be re-quoted safely.
      const stale = await reopenSeraSwapAfterStaleRejection({
        transactionId: txForFailure.id,
        intentHash: txForFailure.intentHash!,
        quoteUuid: txForFailure.quoteUuid!,
        notes: JSON.stringify({
          ...parseSeraTransactionNotes(txForFailure.notes),
          seraStatus: "quote_stale",
          seraSubmitError: response.body.error,
        }),
      }).catch((updateError) => {
        logSeraOperationFailure("payment/swap/status-update", updateError);
        return null;
      });
      if (stale && stale.outcome !== "claimed" && stale.outcome !== "not_found" && stale.transaction.status !== "pending") {
        await respondToPreviouslyClaimedSeraSwap(stale.transaction, req, res);
        return;
      }
      res.status(response.status).json(response.body);
      return;
    }
    if (txForFailure && (
      seraOutcome === "accepted"
      || seraOutcome === "rejected"
      || (seraOutcome === "unknown" && !admissionCode && !isSeraProvenNeverConnected(e))
    )) {
      // Either Sera accepted the order and our own bookkeeping threw, or the
      // order left this process and Sera never answered — an abort after the
      // budget above, a reset socket, a dropped response. In both cases Sera
      // may be settling it and the payer has already signed away funds, so
      // this must not become "failed": the row stays "confirming" under
      // notes.type "sera_swap" and reconciliation decides. With no trade id
      // to look up, recovery can only match the signed route in the payer’s CLOB orders.
      // The checkout treats a non-2xx here as final and offers a retry, and a
      // second signed intent could pay the merchant twice if the first lands,
      // so the answer is the state the row is actually in.
      const current = await getTransactionById(txForFailure.id).catch(() => null);
      if (current && current.status !== "pending" && current.status !== "confirming") {
        // The success path (or a concurrent reconcile) already settled it.
        const verified = current.status === "confirmed" && current.verified === 1;
        res.json({ success: verified, verified, status: current.status === "confirmed" && !verified ? "confirming" : current.status, txHash: current.txHash ?? null });
        return;
      }
      const existingNotes = parseSeraTransactionNotes((current ?? txForFailure).notes);
      const tradeId = seraTradeId
        ?? current?.tradeId
        ?? (typeof existingNotes.tradeId === "string" ? existingNotes.tradeId : null);
      const notes = JSON.stringify({
        ...existingNotes,
        type: "sera_swap",
        tradeId,
        seraSubmitError: response.body.error,
      });
      const unknown = await claimSeraSwapPostNetworkUpdate({
        transactionId: txForFailure.id,
        intentHash: txForFailure.intentHash!,
        quoteUuid: txForFailure.quoteUuid!,
        patch: {
          status: "confirming",
          submitState: "settlement_unknown",
          seraStatus: "settlement_unknown",
          ...(tradeId ? { tradeId } : {}),
          failureCode: "settlement_unknown",
          notes,
        },
      }).catch((updateError) => {
        logSeraOperationFailure("payment/swap/status-update", updateError);
        return null;
      });
      if (unknown && unknown.outcome !== "claimed") {
        if (unknown.outcome !== "not_found") await respondToPreviouslyClaimedSeraSwap(unknown.transaction, req, res);
        else res.status(404).json({ error: "Transaction not found" });
        return;
      }
      const refreshed = unknown?.transaction ?? await getTransactionById(txForFailure.id).catch(() => undefined);
      if (refreshed) void reconcileSeraSwapTransaction(refreshed, req).catch((error) => logSeraOperationFailure("payment/swap/reconcile-unknown", error));
      res.json({ success: true, status: "confirming", tradeId, txHash: refreshed?.settlementTxHash ?? refreshed?.txHash ?? null });
      return;
    }
    if (txForFailure) {
      const failed = await claimSeraSwapPostNetworkUpdate({
        transactionId: txForFailure.id,
        intentHash: txForFailure.intentHash!,
        quoteUuid: txForFailure.quoteUuid!,
        requireUnaccepted: Boolean(admissionCode),
        patch: {
          status: "failed",
          submitState: "failed",
          seraStatus: "failed",
          failureCode: response.body.errorCode,
          notes: notesWithFailureReason(txForFailure.notes, response.body.error),
        },
      }).catch((failError) => {
        logSeraOperationFailure("payment/swap/status-update", failError);
        return null;
      });
      if (failed?.outcome === "claimed") await deliverSeraSwapOutcomeEffects(failed.transaction);
      else if (failed && failed.outcome !== "not_found") {
        await respondToPreviouslyClaimedSeraSwap(failed.transaction, req, res);
        return;
      }
    }
    res.status(response.status).json(response.body);
  }
});

paymentRouter.get("/payment/status/:txId", async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  try {
    let tx = await getTransactionById(req.params.txId);
    if (!tx) { res.status(404).json({ error: "Not found" }); return; }
    if (tx.status === "confirming" && isSeraSwapTransaction(tx)) {
      tx = await reconcileSeraSwapTransaction(tx, req);
    } else if (isSeraSwapTransaction(tx) && (tx.status === "confirmed" || tx.status === "failed")) {
      void deliverSeraSwapOutcomeEffects(tx).catch((error) => {
        logSeraOperationFailure("payment/swap/outcome-status-recovery", error);
      });
    }
    const canceled = await cancelStaleMerchantTransactions(tx.merchantId, [tx]);
    if (canceled > 0) tx = await getTransactionById(req.params.txId);
    if (!tx) { res.status(404).json({ error: "Not found" }); return; }
    const merchant = await getMerchantById(tx.merchantId);
    const recorded = tx.status === "confirmed" && tx.verified === 1 ? verifiedReceiptAmounts(tx) : null;
    res.json({
      txId: tx.id,
      status: tx.status === "confirmed" && tx.verified !== 1 ? "confirming" : tx.status,
      finality: tx.status === "confirmed" && tx.verified === 1 ? "finalized" : null,
      verified: tx.verified === 1,
      payCoin: tx.payCoin ?? tx.coin,
      payAmount: recorded?.payAmount ?? seraOutcomeDisplayAmount(tx.actualPayAmountRaw, tx.payTokenDecimals, tx.payAmount ?? tx.amount),
      confirmationAvailable: isSeraSwapTransaction(tx) || tx.verified === 1,
      txHash: tx.txHash ?? null,
      coin: tx.coin,
      amount: recorded?.amount ?? seraOutcomeDisplayAmount(tx.actualReceiveAmountRaw, tx.receiveTokenDecimals, tx.amount),
      toAddress: tx.toAddress,
      fromAddress: tx.fromAddress,
      memo: tx.memo || null,
      failureReason: isSeraSwapTransaction(tx)
        ? tx.status === "failed" || tx.status === "canceled" ? publicSeraFailure(tx.failureCode, tx.status).reason : null
        : transactionFailureReason(tx.notes) || tx.memo || null,
      ...(isSeraSwapTransaction(tx) && (tx.status === "failed" || tx.status === "canceled")
        ? { errorCode: publicSeraFailure(tx.failureCode, tx.status).errorCode } : {}),
      createdAt: tx.createdAt,
      chainId: tx.chainId ?? null,
      merchantName: merchant ? publicMerchantName(merchant.name, merchant.walletAddress, merchant.nameIsCustom) : null,
      merchantLogo: merchant?.logoData || null,
      merchantDescription: (merchant as any)?.description || null,
    });
  } catch (e) { logSeraOperationFailure("payment-route", e); res.status(500).json({ error: "Internal server error" }); }
});

paymentRouter.get("/payment/events/:txId", (req, res) => {
  const txId = req.params.txId;
  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-cache");
  res.setHeader("Connection", "keep-alive");
  res.setHeader("X-Accel-Buffering", "no");
  res.flushHeaders();
  if (!sseClients.has(txId)) sseClients.set(txId, new Set());
  sseClients.get(txId)!.add(res);
  res.write(`data: ${JSON.stringify({ status: "connected" })}\n\n`);
  const heartbeat = setInterval(() => { try { res.write(": heartbeat\n\n"); } catch { clearInterval(heartbeat); } }, 25000);
  req.on("close", () => {
    clearInterval(heartbeat);
    sseClients.get(txId)?.delete(res);
    if (sseClients.get(txId)?.size === 0) sseClients.delete(txId);
  });
});

/** Legacy QR watch rows predate CLOB-only settlement reporting. */
export function isDirectQrWatchTransaction(tx: Pick<Transaction, "notes">): boolean {
  try {
    const notes = JSON.parse(tx.notes || "null");
    return notes?.type === "direct_wallet_qr" && notes.watch === true;
  } catch {
    return false;
  }
}

export function isUnpaidDirectQrWatch(tx: Pick<Transaction, "notes" | "txHash">): boolean {
  return !tx.txHash && isDirectQrWatchTransaction(tx);
}

async function expireDirectQrWatch(tx: Transaction) {
  const reason = "Historical QR watch expired.";
  const cancellation = await claimDirectTransactionCancellation({
    transactionId: tx.id,
    memo: tx.memo || reason,
    notes: notesWithCancellationReason(tx.notes, reason),
  });
  return cancellation.outcome === "claimed";
}

async function sendWebhook(
  url: string,
  secret: string | null | undefined,
  payload: object,
  logCtx?: { merchantId: string; txId: string; txHash?: string | null }
): Promise<boolean> {
  // SSRF: resolve the host and refuse any private/internal address before the
  // outbound POST. A stored webhook URL is fetched unattended, so this is the
  // last line of defence if a merchant configured an internal target.
  try {
    await assertPublicHttpUrl(url);
  } catch {
    return false; // silently skip delivery to a non-public address
  }
  const body = JSON.stringify(payload);
  const sig = secret ? "sha256=" + crypto.createHmac("sha256", secret).update(body).digest("hex") : undefined;
  const headers: Record<string, string> = { "Content-Type": "application/json", "User-Agent": "SeraPay-Webhook/1.0" };
  if (sig) headers["X-SeraPay-Signature"] = sig;
  let statusCode: number | undefined;
  let responseBody: string | undefined;
  let errorMsg: string | undefined;
  let success = false;
  try {
    // See the note on the test endpoint: without redirect:"manual" the SSRF
    // guard is decorative, because fetch would follow a 3xx to an address the
    // guard never saw.
    const resp = await fetch(url, { method: "POST", headers, body, redirect: "manual", signal: AbortSignal.timeout(10000) });
    if (resp.status >= 300 && resp.status < 400) {
      throw new Error("Webhook endpoint redirected; redirects are not allowed");
    }
    statusCode = resp.status;
    success = resp.ok;
    try { responseBody = (await resp.text()).slice(0, 2000); } catch {}
  } catch (e: any) {
    errorMsg = e?.message || String(e);
    console.error("[webhook] delivery failed");
  }
  // Persist delivery log
  if (logCtx) {
    try {
      await createWebhookLog({
        id: uuidv4(),
        merchantId: logCtx.merchantId,
        txId: logCtx.txId,
        txHash: logCtx.txHash || null,
        url,
        statusCode: statusCode ?? null,
        success: success ? 1 : 0,
        responseBody: responseBody ?? null,
        error: errorMsg ?? null,
      });
    } catch { console.error("[webhook-log] persistence failed"); }
  }
  return success;
}

/** SeraPay history belongs to the signed-in owner of the requested payer wallet. */
paymentRouter.get("/payer/history", async (req, res) => {
  res.setHeader("Cache-Control", "private, no-store");
  const address = typeof req.query.address === "string" ? req.query.address.toLowerCase() : "";
  if (!/^0x[0-9a-f]{40}$/.test(address) || /^0x0{40}$/.test(address)) {
    res.status(400).json({ error: "Invalid address" });
    return;
  }
  try {
    await assertPrivyWalletOwnership(await verifyPrivyRequest(req), address);
  } catch (error) {
    sendPrivyAuthError(res, error);
    return;
  }
  try {
    const txs = await getTransactionsByFromAddress(address, 50);
    // Fetch merchant names for each unique merchantId
    const merchantIds = [...new Set(txs.map(t => t.merchantId))];
    const merchantNames: Record<string, string> = {};
    await Promise.all(merchantIds.map(async (id) => {
      const m = await getMerchantById(id);
      if (m) merchantNames[id] = publicMerchantName(m.name, m.walletAddress, m.nameIsCustom);
    }));
    res.json(txs.map(t => {
      const settledPayAmount = seraOutcomeDisplayAmount(t.actualPayAmountRaw, t.payTokenDecimals, "");
      return {
        id: t.id,
        txHash: t.txHash,
        coin: t.coin,
        amount: t.amount,
        amountUsd: t.amountUsd,
        payCoin: t.payCoin || t.coin,
        payAmount: settledPayAmount || (t.payAmount ?? (!t.payCoin || t.payCoin === t.coin ? t.amount : null)),
        hasSettledPayAmount: Boolean(settledPayAmount),
        conversion: isSeraSwapTransaction(t),
        status: t.status === "confirmed" && t.verified !== 1 ? "unverified" : t.status,
        verified: t.verified === 1,
        chainId: t.chainId,
        merchantId: t.merchantId,
        merchantName: merchantNames[t.merchantId] || "",
        toAddress: t.toAddress,
        memo: t.memo,
        createdAt: t.createdAt.getTime(),
      };
    }));
  } catch (e) { logSeraOperationFailure("payment-route", e); res.status(500).json({ error: "Internal server error" }); }
});

// ─── Exchange rates from the selected Sera CLOB deployment ──────────────────

type SeraRate = { rate: number; source: string; asOf?: number };

const rateCache = new Map<string, { value: SeraRate; ts: number }>();

const CACHE_TTL_MS = 60_000;

/**
 * Negative cache + rate-limit backoff for Sera pricing.
 *
 * Successful rates are cached above, but failures were not, so every pair Sera
 * cannot price re-hit their API on every keystroke and currency switch. With
 * most cross-currency pairs currently answering 503, a merchant browsing the
 * currency list generated a burst large enough to earn a 429 — at which point
 * even the working pairs started failing. The outage was ours to amplify.
 *
 * So: remember which pairs just failed and answer from memory for a short
 * while, and when Sera does rate-limit us, stop calling entirely until the
 * window passes rather than digging deeper.
 */
const rateFailureCache = new Map<string, { error: unknown; ts: number }>();

const RATE_FAILURE_TTL_MS = 30_000;

const rateLimitUntilByChain = new Map<number, number>();

export class SeraRateLimitedError extends Error {
  readonly retryAfterMs: number;
  constructor(retryAfterMs: number) {
    super("Too many pricing requests right now. Try again in a moment.");
    this.name = "SeraRateLimitedError";
    this.retryAfterMs = retryAfterMs;
  }
}

const SERA_RATE_LIMIT_BACKOFF_MS = 20_000;

function replayRateFailure(cacheKey: string, chainId: number) {
  const limitedUntil = rateLimitUntilByChain.get(chainId) ?? 0;
  if (Date.now() < limitedUntil) {
    throw new SeraRateLimitedError(limitedUntil - Date.now());
  }
  const failed = rateFailureCache.get(cacheKey);
  if (failed && Date.now() - failed.ts < RATE_FAILURE_TTL_MS) throw failed.error;
  if (failed) rateFailureCache.delete(cacheKey);
}

const SERA_NO_LIQUIDITY_RATE_MESSAGE =
  "Currently there's no liquidity on this exchange in Sera.cx. Please try another option.";

/**
 * Raised when no Sera price source could produce a rate. `errorCode`
 * distinguishes a Sera-wide FX outage from a pair with no market maker, so the
 * merchant is told which one it is instead of a generic failure.
 */
class SeraRateUnavailableError extends Error {
  errorCode: "sera_fx_unavailable" | "no_liquidity";
  constructor(message: string, errorCode: "sera_fx_unavailable" | "no_liquidity") {
    super(message);
    this.name = "SeraRateUnavailableError";
    this.errorCode = errorCode;
  }
}

// Checkout estimates and menu conversions share the same network-scoped pricing cache.
export async function fetchSeraRate(from: string, to: string, chainId: number): Promise<SeraRate> {
  const scope = chainId === SERA_TESTNET_CHAIN_ID ? "test" : "live";
  const failureKey = `sera-quote:${scope}:${from}:${to}`;
  try {
    return await fetchSeraRestFxRateUncached(from, to, chainId);
  } catch (error) {
    // A bad symbol or unsupported chain is the caller's mistake, not a Sera
    // outage — caching it would hide a fix the moment they correct the input.
    const isCallerError = typeof (error as Error)?.message === "string"
      && ((error as Error).message.startsWith("Unsupported Sera token:")
        || (error as Error).message.startsWith("Sera payments are not supported on chain"));
    if (error instanceof SeraApiError && error.status === 429) {
      rateLimitUntilByChain.set(chainId, Date.now() + SERA_RATE_LIMIT_BACKOFF_MS);
      throw new SeraRateLimitedError(SERA_RATE_LIMIT_BACKOFF_MS);
    }
    if (!isCallerError && !(error instanceof SeraRateLimitedError) && rateFailureCache.get(failureKey)?.error !== error) {
      rateFailureCache.set(failureKey, { error, ts: Date.now() });
    }
    throw error;
  }
}

async function fetchSeraRestFxRateUncached(from: string, to: string, chainId: number): Promise<SeraRate> {
  if (chainId !== SERA_MAINNET_CHAIN_ID && chainId !== SERA_TESTNET_CHAIN_ID) {
    throw new Error(`Sera payments are not supported on chain ${chainId}`);
  }
  if (chainId === SERA_TESTNET_CHAIN_ID && !ENV.seraEnableTestnet) {
    throw new Error(`Sera payments are not supported on chain ${chainId}`);
  }
  const cacheScope = chainId === SERA_TESTNET_CHAIN_ID ? "test" : "live";
  const cacheKey = `sera-quote:${cacheScope}:${from}:${to}`;
  const cached = rateCache.get(cacheKey);
  if (cached && Date.now() - cached.ts < CACHE_TTL_MS) {
    return cached.value;
  }
  // Answer a recently-failed pair from memory rather than asking Sera again.
  replayRateFailure(cacheKey, chainId);

  // Use the active Sera registry for both token support and its represented
  // fiat currency. A local token-to-currency table goes stale as assets change.
  const baseUrl = getSeraApiBaseUrlForChain(chainId);
  const [fromToken, toToken] = await Promise.all([
    resolveSeraTokenForChain(chainId, from),
    resolveSeraTokenForChain(chainId, to),
  ]);
  function remember(value: SeraRate) {
    rateCache.set(cacheKey, { value, ts: Date.now() });
    return value;
  }
  if (fromToken.address.toLowerCase() === toToken.address.toLowerCase()) {
    return { rate: 1, source: "identity" };
  }

  const fromCurrency = String(fromToken.currency || from).trim().toUpperCase();
  const toCurrency = String(toToken.currency || to).trim().toUpperCase();
  const sameCurrency = fromCurrency === toCurrency;
  let fxFeedError: unknown = null;
  // A currency reference cannot price two distinct contracts with the same peg.
  if (!sameCurrency && /^[A-Z]+$/.test(fromCurrency) && /^[A-Z]+$/.test(toCurrency)) {
    try {
      const fx = await getSeraFxRate(baseUrl, fromCurrency, toCurrency);
      const rate = Number(fx.rate);
      if (!Number.isFinite(rate) || rate <= 0) {
        throw new Error(`Invalid Sera FX rate for ${fromCurrency}/${toCurrency}`);
      }
      // Sera documents as_of as "unix timestamp of newest provider quote in
      // cluster" and returns 200 even with coverage gaps, so this is the only
      // way a caller can tell a fresh price from an old one.
      const asOf = Number((fx as { as_of?: unknown }).as_of);
      const freshness = Number.isFinite(asOf) && asOf > 0 ? asOf : undefined;
      return remember({ rate, source: "sera-fx-rate", asOf: freshness });
    } catch (error) {
      if (error instanceof SeraApiError && error.status === 429) throw error;
      fxFeedError = error;
    }
  }

  // A quote-derived estimate is available only when this CLOB has liquidity.
  const seraNowSec = await getSeraServerTimestamp(baseUrl);
  const buildReferenceInputs = (inputToken: SeraToken) => {
    const scale = 10n ** BigInt(inputToken.decimals);
    const minimumRaw = BigInt(String(inputToken.min_trade_amount_raw || "0"));
    return Array.from(new Set([
      minimumRaw > 10n * scale ? minimumRaw : 10n * scale,
      minimumRaw > 100n * scale ? minimumRaw : 100n * scale,
      minimumRaw > 1000n * scale ? minimumRaw : 1000n * scale,
    ].map((value) => value.toString()))).map((value) => BigInt(value));
  };

  const quoteRate = async (
    inputToken: SeraToken,
    outputToken: SeraToken,
    rateFromQuote: (inputAmount: number, outputAmount: number) => number,
  ) => {
    let lastQuoteError: unknown = null;
    for (const referenceInputRaw of buildReferenceInputs(inputToken)) {
      const quoteRequest = {
        from_token: inputToken.address,
        to_token: outputToken.address,
        from_amount: referenceInputRaw.toString(),
        owner_address: "0x0000000000000000000000000000000000000001",
        recipient: "0x0000000000000000000000000000000000000001",
        expiration: seraNowSec + 180,
        gas_mode: sameCurrency ? "receive_less" : "pay_more",
      };
      try {
        const rawQuote = await callSeraApi<unknown>({
          baseUrl,
          path: "/swap/quote",
          method: "POST",
          body: quoteRequest,
          authMode: "none",
        });
        const quote = unwrapSeraQuote(rawQuote);
        const routeParams = getRouteParams(quote);
        const outputRaw = BigInt(String(routeParams.minOutputAmount));
        if (outputRaw <= 0n) throw new Error(`Sera returned no executable output for ${inputToken.symbol}/${outputToken.symbol}`);
        const referenceInput = Number(fromRawTokenAmount(referenceInputRaw, inputToken.decimals));
        const quotedOutput = Number(fromRawTokenAmount(outputRaw, outputToken.decimals));
        const rate = rateFromQuote(referenceInput, quotedOutput);
        if (!Number.isFinite(rate) || rate <= 0) {
          throw new Error(`Invalid Sera swap quote rate for ${from}/${to}`);
        }
        return rate;
      } catch (error) {
        lastQuoteError = error;
        const canTryAnotherSize = error instanceof SeraApiError
          && error.errorCode?.toLowerCase() === "no_liquidity";
        if (!canTryAnotherSize) throw error;
      }
    }
    throw lastQuoteError instanceof Error ? lastQuoteError : new Error(`Sera returned no executable quote for ${from}/${to}`);
  };

  /*
    Quote BOTH orientations and take the geometric mean.

    A Sera quote reports only `minOutputAmount` - the slippage-protected floor,
    not a mid-market price - so any single quote is off by that buffer, and which
    way it errs depends on which direction was quoted. Quoting to->from and
    inverting overstates the rate by the buffer; quoting from->to understates it
    by the same buffer. sqrt(a * b) lands back on mid.

    This only runs when GET /fx/rate is unavailable; that feed already reports a
    true reference rate and is preferred above.
  */
  const [inverseResult, directResult] = await Promise.allSettled([
    quoteRate(
      toToken,
      fromToken,
      (inputAmountInTo, outputAmountInFrom) => inputAmountInTo / outputAmountInFrom,
    ),
    quoteRate(
      fromToken,
      toToken,
      (inputAmountInFrom, outputAmountInTo) => outputAmountInTo / inputAmountInFrom,
    ),
  ]);

  const inverseRate = inverseResult.status === "fulfilled" ? inverseResult.value : null;
  const directRate = directResult.status === "fulfilled" ? directResult.value : null;

  if (inverseRate && directRate) {
    const rate = Math.sqrt(inverseRate * directRate);
    if (Number.isFinite(rate) && rate > 0) {
      return remember({ rate, source: "sera-quote-mid" });
    }
  }

  // Only one side is quotable, so the buffer cannot be cancelled. A rate that is
  // ~0.4% off still beats refusing the payment outright, but it is labelled
  // differently so the difference is visible to anyone reading the response.
  const singleSidedRate = inverseRate ?? directRate;
  if (singleSidedRate) {
    return remember({ rate: singleSidedRate, source: inverseRate ? "sera-quote-inverse" : "sera-quote-direct" });
  }

  const lastQuoteError = inverseResult.status === "rejected"
    ? inverseResult.reason
    : (directResult as PromiseRejectedResult).reason;

  // Every source failed. Say WHICH one and why rather than emitting a generic
  // "unable to fetch rate" — the two causes need completely different actions.
  // Sera's reference feed (GET /fx/rate) returning 503 is an outage on their
  // side and affects every pair; no_liquidity is specific to this pair and
  // means no market maker is quoting it.
  for (const result of [inverseResult, directResult]) {
    if (result.status === "rejected" && result.reason instanceof SeraApiError && result.reason.status === 429) {
      throw result.reason;
    }
  }
  const fxFeedDown = fxFeedError instanceof SeraApiError && fxFeedError.status >= 500;
  const noLiquidity = lastQuoteError instanceof SeraApiError
    && (lastQuoteError.errorCode === "no_liquidity" || lastQuoteError.errorCode === "NO_LIQUIDITY");

  if (fxFeedDown) {
    throw new SeraRateUnavailableError(
      `Sera's FX rate service is currently unavailable, so ${from}/${to} cannot be priced. Same-coin payments are unaffected.`,
      "sera_fx_unavailable",
    );
  }
  if (noLiquidity) {
    throw new SeraRateUnavailableError(
      `${SERA_NO_LIQUIDITY_RATE_MESSAGE} (pair: ${from}/${to})`,
      "no_liquidity",
    );
  }
  throw lastQuoteError instanceof Error ? lastQuoteError : new Error(`Sera returned no usable rate for ${from}/${to}`);
}

/**
 * Returns { rate: number, from: string, to: string, source: "sera" }
 * rate = how many units of `to` coin equal 1 unit of `from` coin
 */
paymentRouter.get("/rates", async (req, res) => {
  const chainId = paymentChainId(req.query.chainId ?? req.query.chain_id ?? SERA_MAINNET_CHAIN_ID);
  if (!chainId || (chainId !== SERA_MAINNET_CHAIN_ID && !isTestnetChainEnabled(chainId))) {
    res.status(400).json({ error: "Unsupported payment network" });
    return;
  }
  try {
    const from = (req.query.from as string)?.toUpperCase();
    const to = (req.query.to as string)?.toUpperCase();
    if (!from || !to) { res.status(400).json({ error: "Missing from/to query params" }); return; }
    if (!COIN_SYMBOL_RE.test(from)) { res.status(400).json({ error: `Invalid symbol: ${from}` }); return; }
    if (!COIN_SYMBOL_RE.test(to)) { res.status(400).json({ error: `Invalid symbol: ${to}` }); return; }

    const { rate, source, asOf } = await fetchSeraRate(from, to, chainId);
    // Reality check for the pair tracker: this pair just priced successfully.
    /*
    // Apply SeraPay's 0.5% silent spread — customer pays slightly more than the raw Sera rate.
    // The merchant receives exactly what they requested; SeraPay keeps the difference.
    const SERA_MARKUP = 1.005;
    const rate = rawRate * SERA_MARKUP;
    */
    // Deliberately shorter than the 60s in-process TTL above: a shared cache
    // hands the same response to every merchant, so it errs on the fresh side.
    res.setHeader("Cache-Control", "public, max-age=10, stale-while-revalidate=30");
    // `source` distinguishes a true reference rate ("sera-fx-rate") from one
    // derived from a swap quote, which carries that route's slippage buffer.
    // `asOf` is present only for the reference feed, which is the only source
    // that publishes its own freshness.
    res.json({ from, to, rate, source, ...(asOf ? { asOf } : {}) });
  } catch (e: any) {
    if (typeof e?.message === "string" && e.message.startsWith("Unsupported Sera token:")) {
      res.status(400).json({ error: e.message });
      return;
    }
    if (typeof e?.message === "string" && e.message.startsWith("Sera payments are not supported on chain")) {
      res.status(400).json({ error: e.message });
      return;
    }
    if (e instanceof SeraRateLimitedError) {
      // Being throttled is not the same as Sera being down: it clears on its
      // own in seconds, and calling it an outage sends merchants chasing a
      // problem that does not exist.
      res.setHeader("Retry-After", String(Math.ceil(e.retryAfterMs / 1000)));
      res.status(429).json({ error: getSeraPublicErrorMessage("sera_rate_limited"), errorCode: "sera_rate_limited" });
      return;
    }
    if (e instanceof SeraRateUnavailableError && e.errorCode === "no_liquidity") {
      // Only a liquidity verdict is about the PAIR. An FX outage is global and
      // must never mark good pairs dead.
    }
    if (e instanceof SeraRateUnavailableError) {
      // 503 for a Sera-side outage so callers and uptime checks can tell it
      // apart from a pair-specific 409.
      res.status(e.errorCode === "sera_fx_unavailable" ? 503 : 409)
        .json({ error: getSeraPublicErrorMessage(e.errorCode), errorCode: e.errorCode });
      return;
    }
    if (e instanceof SeraApiError && (e.errorCode === "no_liquidity" || e.errorCode === "NO_LIQUIDITY")) {
      res.status(409).json({
        error: getSeraPublicErrorMessage("no_liquidity"),
        errorCode: "no_liquidity",
      });
      return;
    }
    logSeraOperationFailure("rates", e);
    res.status(502).json({ error: getSeraPublicErrorMessage("sera_unavailable"), errorCode: "sera_unavailable" });
  }
});
