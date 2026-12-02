import { decodeFunctionData, encodeFunctionData, parseAbi, type Hex, zeroAddress } from "viem";
import { z } from "zod";
import { getSeraPublicErrorCode } from "../../shared/demo/sera-errors";
import { evmAddressSchema } from "../../shared/demo/gateway";
import { type WidgetNetwork } from "../../shared/integration-widget";
import { signCheckoutPayload, verifyCheckoutPayload } from "./checkout-payload";
import {
  validateSeraDeploymentConfig,
  validateSeraSwapQuote,
  validateSeraSwapQuoteRequest,
  type SeraDeploymentConfig,
} from "./sera-swap-quote";

export const rawUnits = z.string().refine(value => /^\d{1,78}$/.test(value) && BigInt(value) < (1n << 256n));

const positiveUnits = rawUnits.refine(value => /[1-9]/.test(value));

const signature = z.string().regex(/^0x(?:[a-f0-9]{2}){65,512}$/i);

const permitSignature = z.string().regex(/^0x(?:[a-f0-9]{2}){64,65}$/i);

const unixTime = z.number().int().positive().max(2 ** 48 - 1);

const decimal = z.string().max(50).regex(/^\d+(\.\d+)?$/);

export const quoteRequest = z.strictObject({
  owner_address: evmAddressSchema, recipient: evmAddressSchema,
  from_token: evmAddressSchema, to_token: evmAddressSchema, from_amount: positiveUnits,
  expiration: unixTime, gas_mode: z.literal("receive_less"),
}).refine(value => value.owner_address === value.recipient && value.from_token !== value.to_token);

export const orderRequest = z.strictObject({
  owner_address: evmAddressSchema, from_address: evmAddressSchema, to_address: evmAddressSchema,
  side: z.enum(["ask", "bid"]), amount: decimal, price: decimal, order_type: z.literal("limit"),
  order_id: z.string().uuid(), uuid_int: rawUnits, expiration: unixTime,
});

export const placeOrderRequest = orderRequest.extend({ signature })
  .refine(value => value.from_address !== value.to_address && /[1-9]/.test(value.price) && /[1-9]/.test(value.amount));

export const cancelOrderRequest = z.strictObject({
  owner_address: evmAddressSchema, order_id: z.string().uuid(), uuid_int: rawUnits, signature,
});

export const depositRequest = z.strictObject({
  owner: evmAddressSchema, token: evmAddressSchema, amount: positiveUnits,
  permit_amount: positiveUnits.optional(), permit_deadline: unixTime.optional(), permit_signature: permitSignature.optional(),
}).refine(value => value.permit_signature
  ? !!value.permit_deadline && (!value.permit_amount || value.permit_amount === value.amount)
  : !value.permit_deadline && !value.permit_amount);

const swapSubmission = z.strictObject({
  owner_address: evmAddressSchema, uuid: z.string().uuid(), reviewToken: z.string().min(45).max(1400),
  signature, permit_signature: permitSignature.optional(), permit_deadline: unixTime.optional(),
});

export const swapRequest = swapSubmission.refine(value => !!value.permit_signature === !!value.permit_deadline);

function checkedSwapQuote(data: unknown, input: unknown, config: SeraDeploymentConfig, now: number) {
  const request = validateSeraSwapQuoteRequest(input, { serverTime: now, expectedGasMode: "receive_less" });
  return validateSeraSwapQuote(data, { request, config, serverTime: now });
}

export function addSwapReview(data: unknown, input: unknown, config: SeraDeploymentConfig, now: number) {
  const quote = checkedSwapQuote(data, input, config, now);
  const permit = quote.permit;
  const hasAllowance = !!permit && BigInt(permit.currentAllowanceRaw) >= BigInt(quote.routeParams.initialDepositAmount);
  const authorization = permit?.authorizationKind === "approval" && hasAllowance ? "none" : permit?.authorizationKind ?? "none";
  if (authorization !== "none" && permit?.valueRaw !== quote.routeParams.initialDepositAmount) {
    throw new Error("Sera requested a token authorization above the reviewed wallet deposit.");
  }
  const reviewToken = signCheckoutPayload({
    scope: "integration-swap", chain: config.chainId, owner: quote.routeParams.taker.toLowerCase(),
    uuid: quote.uuid, expires: quote.expiresAt, authorization,
    permitDeadline: quote.permit?.typedData?.message.deadline ?? null,
  });
  const deployment = {
    chain_id: config.chainId, sera_address: config.seraAddress, vault_address: config.vaultAddress,
    sor_address: config.sorAddress, domain_separator: config.domainSeparator, eip712_domain: config.eip712Domain,
  };
  return { ...data as Record<string, unknown>, reviewToken, deployment };
}

export function publicSwapReview(data: unknown, input: unknown, config: SeraDeploymentConfig, now: number) {
  const quote = checkedSwapQuote(data, input, config, now);
  const { taker, recipient, inputToken, outputToken, maxInputAmount, minOutputAmount } = quote.routeParams;
  return { expires_at: quote.expiresAt, route_params: { taker, recipient, inputToken, outputToken, maxInputAmount, minOutputAmount } };
}

const publicOrderSummary = z.object({
  ok: z.literal(true), side: orderRequest.shape.side,
  normalized_amount: decimal, normalized_price: decimal,
  from_token: evmAddressSchema, to_token: evmAddressSchema,
  from_amount: positiveUnits, to_amount: positiveUnits,
});

export function publicOrderReview(data: unknown, input: unknown) {
  const result = publicOrderSummary.parse(data);
  const order = orderRequest.parse(input);
  const from = order.side === "ask" ? order.from_address : order.to_address;
  const to = order.side === "ask" ? order.to_address : order.from_address;
  if (result.side !== order.side || result.from_token !== from || result.to_token !== to) {
    throw new Error("Sera returned a different order preview.");
  }
  return result;
}

export function reviewedSwapBody(input: z.infer<typeof swapRequest>, chain: number, now: number) {
  const review = verifyCheckoutPayload(input.reviewToken);
  if (!review || review.scope !== "integration-swap" || review.owner !== input.owner_address ||
      review.chain !== chain || review.uuid !== input.uuid.toLowerCase() ||
      typeof review.expires !== "number" || review.expires <= now ||
      (review.authorization !== "permit" && review.authorization !== "none")) return null;
  if (review.authorization === "permit") {
    if (!input.permit_signature || !input.permit_deadline || input.permit_deadline <= now ||
        String(input.permit_deadline) !== review.permitDeadline) return null;
  } else if (input.permit_signature) return null;
  return {
    uuid: input.uuid, signature: input.signature,
    ...(input.permit_signature && { permit_signature: input.permit_signature, permit_deadline: input.permit_deadline }),
  };
}

const depositAbi = parseAbi([
  "function depositFund(address token,address owner,uint256 amount)",
  "function depositFundWithPermit(address token,address owner,uint256 permitAmount,uint256 amount,uint256 deadline,bytes signature)",
]);

// Raw broadcasts may target Sera only with the reviewed depositor's canonical calldata.
export function isOwnDeposit(data: Hex, signer: string) {
  const decoded = decodeFunctionData({ abi: depositAbi, data });
  const [token, owner] = decoded.args;
  if (owner.toLowerCase() !== signer || token === zeroAddress) return false;
  if (decoded.functionName === "depositFund") {
    return decoded.args[2] > 0n &&
      encodeFunctionData({ abi: depositAbi, functionName: decoded.functionName, args: decoded.args }) === data.toLowerCase();
  }
  const [, , permitAmount, amount, deadline, permit] = decoded.args;
  return amount > 0n && amount === permitAmount && deadline > BigInt(Math.floor(Date.now() / 1000)) &&
    permitSignature.safeParse(permit).success &&
    encodeFunctionData({ abi: depositAbi, functionName: decoded.functionName, args: decoded.args }) === data.toLowerCase();
}

export async function tradingConfig(network: WidgetNetwork, base: string) {
  const response = await fetch(base + "/config", { redirect: "error", signal: AbortSignal.timeout(8000) });
  if (!response.ok) throw new Error("Sera configuration unavailable");
  return validateSeraDeploymentConfig(await response.json(), network === "live" ? 1 : 11155111);
}

const orderIdentity = z.object({ trade_id: z.string().min(1), owner_address: evmAddressSchema });

const orderHistory = z.object({ trades: z.array(orderIdentity), total: z.number().int().nonnegative() });

const fillHistory = z.object({ items: z.array(z.object({
  maker_order_id: z.string(), taker_order_id: z.string(),
  settlement_economics: z.object({ perspective_order_id: z.string() }).nullish(),
})) });

export function validTradingRead(path: string, owner: string, data: unknown, query?: Record<string, string>) {
  if (path === "/permit/metadata") {
    const response = z.object({ owner: evmAddressSchema, token: evmAddressSchema, spender: evmAddressSchema }).safeParse(data);
    return response.success && response.data.owner === owner &&
      response.data.token === query?.token && response.data.spender === query?.spender;
  }
  if (path === "/orders") {
    const response = orderHistory.safeParse(data);
    return response.success && response.data.trades.every(order => order.owner_address === owner);
  }
  const id = path.split("/")[2];
  if (path.startsWith("/orders/")) {
    const response = orderIdentity.safeParse(data);
    return response.success && response.data.trade_id === id && response.data.owner_address === owner;
  }
  const response = fillHistory.safeParse(data);
  return response.success && response.data.items.every(fill =>
    (fill.maker_order_id === id || fill.taker_order_id === id) &&
    (!fill.settlement_economics || fill.settlement_economics.perspective_order_id === id));
}

// Retain the CLOB's public machine codes while suppressing diagnostic provider prose.
const rejectedOrderCode = z.enum(["INSUFFICIENT_EQUITY", "STP_BLOCKED", "COMPLIANCE_BLOCKED"]);

const rejectedOrder = z.union([
  z.object({ error_code: rejectedOrderCode }),
  z.object({ detail: z.object({ error_code: rejectedOrderCode }) }),
]);

export function isRejectedOrder(data: unknown) {
  return rejectedOrder.safeParse(data).success;
}

export function tradingErrorCode(data: unknown): string | undefined {
  const known = getSeraPublicErrorCode(data);
  if (known) return known.toUpperCase();
  const error = z.object({
    error_code: z.string().optional(), code: z.string().optional(), detail: z.unknown().optional(),
  }).safeParse(data);
  if (!error.success) return undefined;
  const nested = z.object({ code: z.string().optional(), error_code: z.string().optional() }).safeParse(error.data.detail);
  const code = error.data.error_code ?? error.data.code ?? (nested.success ? nested.data.error_code ?? nested.data.code : undefined);
  if (code && ["INVALID_PRECISION", "PAIR_INACTIVE", "COMPLIANCE_BLOCKED", "APPROVAL_RESET_REQUIRED"].includes(code.toUpperCase())) {
    return code.toUpperCase();
  }
  if (!code && typeof error.data.detail === "string" && /no[ _-]liquidity/i.test(error.data.detail)) return "NO_LIQUIDITY";
  return undefined;
}
