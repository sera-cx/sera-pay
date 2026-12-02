import { paymentChainId } from "../payment-networks";
import { z } from "zod";

export const DEFAULT_SERA_API_BASE_URL = "https://api.sera.cx/api/v1";

export const DEFAULT_SERA_API_TESTNET_BASE_URL = "https://api.testnet.sera.cx/api/v1";

export const seraPublicBaseUrlSchema = z.string().trim()
  .transform((value) => value.replace(/\/+$/, ""))
  .pipe(z.enum([DEFAULT_SERA_API_BASE_URL, DEFAULT_SERA_API_TESTNET_BASE_URL]));

/** SeraPay's hosted same-token transfer limit, in whole tokens. */
export const DIRECT_CHECKOUT_LIMIT = 1_000_000;

export const directCheckoutLimitMessage = "Same-token checkout supports up to 1,000,000 tokens. Choose another payment token for conversion.";

export function exceedsDirectCheckoutLimit(amount?: string | null) {
  // Checkout amounts have at most six decimal places, exactly distinguishable at this boundary.
  return Number(amount?.replace(/,/g, "")) > DIRECT_CHECKOUT_LIMIT;
}

export const evmAddressSchema = z
  .string()
  .regex(/^0x[0-9a-fA-F]{40}$/, "Expected an EVM address")
  .transform((value) => value.toLowerCase());

export const coinSymbolSchema = z
  .string()
  .trim()
  .min(2)
  .max(20)
  .regex(/^[A-Za-z0-9]+$/)
  .transform((value) => value.toUpperCase());

export const amountStringSchema = z
  .string()
  .trim()
  .regex(/^\d+(\.\d{1,6})?$/, "Expected a positive decimal amount with max 6 decimals")
  .transform((value) => value.replace(/^0+(?=\d)/, ""))
  .refine((value) => value.split(".")[0].length <= 18, "Amount exceeds 18 whole-number digits")
  .refine((value) => /[1-9]/.test(value), "Amount must be greater than zero");

export const seraApiKeyGenerationInputSchema = z.object({
  owner: evmAddressSchema,
  action: z.literal("create"),
  walletAccess: z.literal(true).optional(),
  timestamp: z.coerce.number().int().positive(),
  signature: z.string().trim().regex(/^0x[0-9a-fA-F]+$/, "Expected a hex EIP-712 signature"),
  label: z.string().trim().min(1).max(80).default("pay.sera dashboard"),
  seraApiBaseUrl: seraPublicBaseUrlSchema.default(DEFAULT_SERA_API_BASE_URL),
});

const paymentNetworkSchema = z.union([z.number(), z.string()]).transform(paymentChainId).pipe(z.union([z.literal(1), z.literal(11155111)])).default(1);

function decimalKey(amount: string) {
  const [whole, fraction = ""] = amount.split(".");
  return whole.replace(/^0+(?=\d)/, "") + "." + fraction.replace(/0+$/, "");
}

const fixedPaymentIntentSchema = z.object({
  requestId: z.string().uuid().optional(),
  singleUse: z.boolean().optional(),
  receiverAddress: evmAddressSchema.optional(),
  amount: amountStringSchema,
  coin: coinSymbolSchema.default("USDC"),
  chainId: paymentNetworkSchema,
  subWalletId: z.string().uuid().optional().or(z.literal("")),
  payCoin: coinSymbolSchema.optional(),
  payAmount: amountStringSchema.optional(),
  customerEmail: z.string().trim().email().max(320).optional().or(z.literal("")),
  customerName: z.string().trim().max(120).optional().or(z.literal("")),
  description: z.string().trim().max(500).optional().or(z.literal("")),
  metadata: z.record(z.string(), z.unknown()).optional(),
  // Coercion preserves the gateway's existing timestamp inputs. JSON null
  // also coerces to the Unix epoch and consequently fails the future check.
  expiresAt: z.coerce.date().refine(value => value.getTime() > Date.now(), "Link expiry must be in the future").optional(),
});

function checkFixedPaymentAmounts(terms: z.infer<typeof fixedPaymentIntentSchema>, ctx: z.RefinementCtx) {
  if (!!terms.payCoin !== !!terms.payAmount) {
    ctx.addIssue({ code: "custom", message: "Supply the customer token and amount together" });
  } else if (terms.payCoin === terms.coin && terms.payAmount &&
    decimalKey(terms.payAmount) !== decimalKey(terms.amount)) {
    ctx.addIssue({ code: "custom", message: "Same-token payments must match the receiving amount" });
  } else if (terms.payCoin === terms.coin && exceedsDirectCheckoutLimit(terms.amount)) {
    ctx.addIssue({ code: "custom", message: directCheckoutLimitMessage });
  }
}

export const acceptPaymentLinkInputSchema = fixedPaymentIntentSchema.extend({
  amount: amountStringSchema.optional(),
  singleUse: z.boolean(),
}).superRefine((terms, ctx) => {
  if (terms.amount !== undefined) {
    checkFixedPaymentAmounts({ ...terms, amount: terms.amount }, ctx);
  } else if (terms.payAmount !== undefined) {
    ctx.addIssue({ code: "custom", message: "For an open amount, leave the customer payment amount empty." });
  }
});

export const checkoutLinkStatusSchema = z.enum(["open", "expired", "paid", "canceled", "replace-legacy", "processing"]);
export type CheckoutLinkStatus = z.infer<typeof checkoutLinkStatusSchema>;
export type { SeraApiMode } from "../gateway";
