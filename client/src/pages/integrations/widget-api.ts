import { reviewDemoSwap } from "./swap-execution";
import { amountStringSchema } from "@shared/demo/gateway";
import { reviewSeraTransaction } from "@/lib/sera-transaction";
import {
  formatUnits,
  getAddress,
  isAddress,
  parseUnits,
  zeroAddress,
} from "viem";
import { z } from "zod";
import { loadSeraCurrencies } from "@/pages/integrations/checkout/currencyCalculator";
import {
  getSeraPublicErrorCode,
  getSeraPublicErrorMessage,
} from "@shared/demo/sera-errors";
import { publicPreviewOwner, type WidgetNetwork } from "@shared/integration-widget";
import {
  decodeCheckoutPayload,
  PaymentApiError,
  requestSeraSwapPreflight,
  LIVE_PAYMENT_CHAIN_ID,
  TEST_PAYMENT_CHAIN_ID,
} from "@/pages/integrations/checkout/payment";

export const widgetNetworkConfig = {
  sepolia: {
    label: "Sepolia",
    name: "Sepolia testnet",
    chainId: TEST_PAYMENT_CHAIN_ID,
  },
  live: {
    label: "Live",
    name: "Ethereum mainnet",
    chainId: LIVE_PAYMENT_CHAIN_ID,
  },
} as const;

const address = z
  .string()
  .regex(/^0x[0-9a-fA-F]{40}$/)
  .transform((value) => value.toLowerCase());
const uint = z.string().regex(/^\d+$/);
const tokenSchema = z.object({
  symbol: z
    .string()
    .trim()
    .min(1)
    .max(32)
    .refine((symbol) => symbol.toUpperCase() !== "ETH"),
  address: address.refine((value) => value !== zeroAddress),
  currency: z.string().optional(),
  decimals: z.number().int().min(0).max(36),
  min_trade_amount_raw: uint,
});
export type WidgetToken = z.infer<typeof tokenSchema>;

class OrderPreviewUnavailable extends Error {}
let mainnetPreviewAbsentUntil = 0;

export const mainnetOrderDeployment = {
  sera: "0xb5c50c5d5f038404f85970b7f5b7259c4ac0e198",
  vault: "0xc7d4fd2638e6630c8c61329878676b88a8a24d43",
} as const;

export const orderTypes = [
  { name: "user", type: "address" },
  { name: "expiration", type: "uint48" },
  { name: "feeBps", type: "uint48" },
  { name: "recipient", type: "address" },
  { name: "fromToken", type: "address" },
  { name: "toToken", type: "address" },
  { name: "fromAmount", type: "uint256" },
  { name: "toAmount", type: "uint256" },
  { name: "initialDepositAmount", type: "uint256" },
  { name: "uuid", type: "uint256" },
];
async function sera<T>(
  network: WidgetNetwork,
  path: string,
  shape: z.ZodType<T>,
  body?: object,
  signal?: AbortSignal,
  accessToken?: string,
) {
  const response = await fetch(`/api/integration-demo/${network}${path}`, {
    method: body ? "POST" : "GET",
    headers: body
      ? {
          "Content-Type": "application/json",
          ...(accessToken ? { Authorization: `Bearer ${accessToken}` } : {}),
        }
      : undefined,
    body: body ? JSON.stringify(body) : undefined,
    credentials: accessToken ? "same-origin" : "omit",
    signal: signal
      ? AbortSignal.any([signal, AbortSignal.timeout(12000)])
      : AbortSignal.timeout(12000),
  });
  const data = await response.json().catch(() => null);
  if (!response.ok) {
    if (data?.code === "PRIVY_WALLET_MISMATCH") {
      throw new Error(
        "This wallet is no longer linked. Log out and log in again.",
      );
    }
    if (response.status === 401 && data?.code?.startsWith("PRIVY_")) {
      throw new Error("Your session expired. Log out and log in again.");
    }
    if (response.status === 429)
      throw new Error("Sera is busy. Try again shortly.");
    if (response.status === 405 && (path === "/orders/preview" || path === "/preview/order")) {
      throw new OrderPreviewUnavailable(`Sera order previews are unavailable on ${widgetNetworkConfig[network].name}.`);
    }
    if (data?.error_code === "NO_LIQUIDITY") {
      throw new Error(
        "No quote is available for this amount. Try a different amount or pair.",
      );
    }
    if (data?.error_code === "INVALID_PRECISION") {
      throw new Error(
        "Use a price or amount that matches this market’s steps.",
      );
    }
    if (data?.error_code === "AMOUNT_BELOW_MIN")
      throw new Error("This amount is below the market minimum.");
    if (response.status >= 500) throw new Error("Sera is temporarily unavailable. Try again shortly.");
    throw new Error(
      "Sera could not complete this preview. Check the details and try again.",
    );
  }
  return shape.parse(data);
}

export async function loadWidgetTokens(
  network: WidgetNetwork,
  signal: AbortSignal,
) {
  const [, registry] = await Promise.all([
    sera(
      network,
      "/config",
      z.object({ chain_id: z.literal(widgetNetworkConfig[network].chainId) }),
      undefined,
      signal,
    ),
    sera(
      network,
      "/tokens",
      z.object({ tokens: z.array(z.unknown()) }),
      undefined,
      signal,
    ),
  ]);
  const seen = new Set<string>();
  const tokens: WidgetToken[] = [];
  for (const item of registry.tokens) {
    const token = tokenSchema.safeParse(item);
    if (!token.success || seen.has(token.data.address)) continue;
    seen.add(token.data.address);
    tokens.push(token.data);
  }
  if (tokens.length === 0) throw new Error("The token list is unavailable.");
  return tokens;
}

export function widgetAmount(value: string, decimals: number) {
  const amount = value.trim();
  if (amount.length > 50 || !/^\d+(\.\d+)?$/.test(amount)) {
    throw new Error("Enter an amount using digits and a decimal point.");
  }
  if ((amount.split(".")[1]?.length ?? 0) > decimals) {
    throw new Error(`Use up to ${decimals} decimal places.`);
  }
  const raw = parseUnits(amount, decimals);
  if (raw <= 0n || raw >= 2n ** 256n)
    throw new Error("Enter a valid amount greater than zero.");
  return { amount, raw };
}

export function widgetRate(
  send: WidgetToken,
  receive: WidgetToken,
  sendRaw: bigint,
  receiveRaw: bigint,
) {
  const places = 8;
  const rate =
    (receiveRaw * 10n ** BigInt(send.decimals + places)) /
    (sendRaw * 10n ** BigInt(receive.decimals));
  return rate === 0n
    ? `1 ${send.symbol} gives less than 0.00000001 ${receive.symbol}`
    : `1 ${send.symbol} ≈ ${formatUnits(rate, places)} ${receive.symbol}`;
}

export function widgetReceiver(value: string) {
  const receiver = value.trim();
  if (!isAddress(receiver) || receiver.toLowerCase() === zeroAddress) {
    throw new Error("Enter a valid recipient wallet address.");
  }
  return getAddress(receiver);
}

const timeSchema = z.object({ timestamp: z.number().int().positive().max(2 ** 48 - 3601) });
const quoteSchema = z.object({
  reviewToken: z.string().min(1).optional(),
  expires_at: z.number().int().positive(),
  route_params: z.object({
    taker: address,
    recipient: address,
    inputToken: address,
    outputToken: address,
    maxInputAmount: uint,
    minOutputAmount: uint,
  }).passthrough(),
}).passthrough();

export async function getWidgetQuote(
  network: WidgetNetwork,
  walletAddress: string | null,
  accessToken: string | undefined,
  input: WidgetToken,
  output: WidgetToken,
  amount: bigint,
  signal: AbortSignal,
) {
  if (walletAddress && !accessToken) throw new Error("Your session expired. Log in again.");
  const owner = walletAddress ? widgetReceiver(walletAddress).toLowerCase() : publicPreviewOwner;
  if (input.address === output.address)
    throw new Error("Choose two different tokens.");
  if (amount < BigInt(input.min_trade_amount_raw))
    throw new Error("This amount is below the token minimum.");
  const requestedAtMs = Date.now();
  const { timestamp } = await sera(
    network,
    "/system/time",
    timeSchema,
    undefined,
    signal,
  );
  const request = {
    from_token: input.address,
    to_token: output.address,
    owner_address: owner,
    recipient: owner,
    from_amount: amount.toString(),
    expiration: timestamp + 300,
    gas_mode: "receive_less",
  };
  const quote = await sera(network, walletAddress ? "/swap/quote" : "/preview/swap", quoteSchema, request, signal, walletAddress ? accessToken : undefined);
  const route = quote.route_params;
  if (
    route.inputToken !== input.address ||
    route.outputToken !== output.address ||
    route.taker !== owner ||
    route.recipient !== owner ||
    BigInt(route.maxInputAmount) !== amount ||
    BigInt(route.minOutputAmount) <= 0n ||
    quote.expires_at <= timestamp
  )
    throw new Error("Sera returned a quote that could not be displayed.");
  const review = walletAddress && quote.reviewToken
    ? reviewDemoSwap(
        network,
        quote.deployment ?? await sera(network, "/config", z.unknown(), undefined, signal),
        quote,
        request,
        timestamp,
        requestedAtMs,
        input,
        output,
      )
    : null;
  return {
    review,
    spend: route.maxInputAmount,
    minimum: route.minOutputAmount,
    expiresAt: review?.expiresAt ?? requestedAtMs + Math.min(30, quote.expires_at - timestamp) * 1000,
  };
}

const marketPairSchema = z.object({
  base_address: address,
  quote_address: address,
});
const precisionSchema = z.number().int().min(0).max(36).optional();
function marketStep(step: string | undefined, precision: number | undefined) {
  if (step !== undefined) return step;
  if (precision === undefined) throw new Error("Sera has not provided precision for this market.");
  return formatUnits(1n, precision);
}
const marketSchema = marketPairSchema.extend({
  amount_step: z.string().optional(),
  price_step: z.string().optional(),
  base_decimals: precisionSchema,
  quote_decimals: precisionSchema,
  quantity_precision: precisionSchema,
  tick_precision: precisionSchema,
  min_ask_amount_raw: uint.optional(),
  min_bid_quote_amount_raw: uint.optional(),
}).transform(market => ({
  ...market,
  amount_step: marketStep(market.amount_step, market.quantity_precision),
  price_step: marketStep(market.price_step, market.tick_precision),
}));
type WidgetMarket = z.infer<typeof marketSchema>;
const orderPreviewSchema = z.object({
  ok: z.literal(true),
  side: z.enum(["bid", "ask"]),
  normalized_amount: z.string(),
  normalized_price: z.string(),
  from_token: address,
  to_token: address,
  from_amount: uint,
  to_amount: uint,
  eip712_order: z.record(z.string(), z.unknown()).optional(),
  eip712_types: z.record(z.string(), z.array(z.object({ name: z.string(), type: z.string() }))).optional(),
});

function decimalStep(step: string) {
  if (!/^\d+(\.\d{1,36})?$/.test(step) || step.length > 50)
    throw new Error("This market has an invalid price or amount increment.");
  const decimals = step.split(".")[1]?.length ?? 0;
  const atoms = widgetAmount(step, decimals).raw;
  return { atoms, decimals };
}

export function widgetOrderTerms(
  market: WidgetMarket,
  send: WidgetToken,
  receive: WidgetToken,
  sendAmount: string,
  receiveAmount: string,
) {
  const side = market.base_address === send.address ? "ask" : "bid";
  const spend = widgetAmount(sendAmount, send.decimals);
  const target = widgetAmount(receiveAmount, receive.decimals);
  const [base, quote] = side === "ask" ? [send, receive] : [receive, send];
  const [baseAmount, quoteAmount] =
    side === "ask" ? [spend, target] : [target, spend];
  const quantity = decimalStep(market.amount_step);
  if (
    (baseAmount.raw * 10n ** BigInt(quantity.decimals)) %
      (quantity.atoms * 10n ** BigInt(base.decimals)) !==
    0n
  ) {
    throw new Error(
      `Enter an amount in increments of ${market.amount_step} ${base.symbol}.`,
    );
  }
  const minimum =
    side === "ask"
      ? market.min_ask_amount_raw
      : market.min_bid_quote_amount_raw;
  if (minimum && spend.raw < BigInt(minimum)) {
    throw new Error(
      `You must send at least ${formatUnits(BigInt(minimum), send.decimals)} ${send.symbol} in this market.`,
    );
  }
  const step = decimalStep(market.price_step);
  const numerator =
    quoteAmount.raw * 10n ** BigInt(base.decimals + step.decimals);
  const denominator =
    baseAmount.raw * step.atoms * 10n ** BigInt(quote.decimals);
  // For an ask, round up to preserve the requested minimum receive. For a
  // bid, round down to stay within the requested spending cap.
  const ticks =
    (numerator + (side === "ask" ? denominator - 1n : 0n)) / denominator;
  if (ticks === 0n)
    throw new Error(
      "This rate is below the market’s smallest price increment.",
    );
  const price = formatUnits(ticks * step.atoms, step.decimals);
  if (price.length > 50)
    throw new Error("This rate is outside the supported range.");
  return {
    side,
    base,
    amount: baseAmount.amount,
    price,
    spend,
    target,
  } as const;
}

export async function getWidgetOrder(
  network: WidgetNetwork,
  walletAddress: string | null,
  accessToken: string | undefined,
  send: WidgetToken,
  receive: WidgetToken,
  sendAmount: string,
  receiveAmount: string,
  signal: AbortSignal,
) {
  if (walletAddress && !accessToken) throw new Error("Your session expired. Log in again.");
  const owner = walletAddress ? widgetReceiver(walletAddress).toLowerCase() : publicPreviewOwner;
  if (send.address === receive.address)
    throw new Error("Choose two different tokens.");
  widgetAmount(sendAmount, send.decimals);
  widgetAmount(receiveAmount, receive.decimals);
  const [{ markets }, health, clock] = await Promise.all([
    sera(
      network,
      "/markets",
      z.object({ markets: z.array(z.unknown()) }),
      undefined,
      signal,
    ),
    sera(
      network,
      "/health",
      z.object({ executor_id: z.number().int().min(0).max(15), status: z.string().optional(),
        relayer_executor_id: z.number().int().nullable().optional(), signature_ready: z.boolean().optional() }),
      undefined,
      signal,
    ),
    sera(network, "/system/time", timeSchema, undefined, signal),
  ]);
  const matchingMarkets = markets.filter((item) => {
    const market = marketPairSchema.safeParse(item);
    return (
      market.success &&
      ((market.data.base_address === send.address &&
        market.data.quote_address === receive.address) ||
        (market.data.base_address === receive.address &&
          market.data.quote_address === send.address))
    );
  });
  if (matchingMarkets.length === 0) throw new Error("This pair has no Sera limit-order market.");
  if (matchingMarkets.length !== 1) throw new Error("Sera returned more than one market for this pair. Refresh the token list.");
  const market = marketSchema.safeParse(matchingMarkets[0]);
  if (!market.success)
    throw new Error("Sera returned invalid precision or minimums for this market.");
  const validatedMarket = market.data;
  const { base_address, quote_address } = validatedMarket;
  const { side, base, amount, price, spend, target } = widgetOrderTerms(
    market.data,
    send,
    receive,
    sendAmount,
    receiveAmount,
  );
  const orderId = crypto.randomUUID();
  const bits = BigInt("0x" + orderId.replaceAll("-", ""));
  const draft = {
    owner_address: owner,
    side,
    amount,
    price,
    order_type: "limit" as const,
    from_address: base_address,
    to_address: quote_address,
    order_id: orderId,
    uuid_int: (
      (BigInt(health.executor_id) << 252n) |
      (bits << 124n) |
      ((bits >> 16n) << 12n)
    ).toString(),
    expiration: clock.timestamp + 3600,
  };
  type OrderPreview = z.infer<typeof orderPreviewSchema>;
  async function mainnetPreview(): Promise<OrderPreview> {
    // Mainnet documents constructing the standalone Vault Order locally. Only
    // use this contract when its preview route explicitly reports HTTP 405.
    if (health.status !== "healthy" || health.signature_ready !== true || health.relayer_executor_id !== health.executor_id) {
      throw new Error("Sera’s order signer is unavailable. Try again shortly.");
    }
    const deployment = z.object({
      chain_id: z.literal(1), sera_address: address.pipe(z.literal(mainnetOrderDeployment.sera)),
      vault_address: address.pipe(z.literal(mainnetOrderDeployment.vault)),
      eip712_domain: z.object({ name: z.literal("Sera"), version: z.literal("1"), chainId: z.literal(1),
        verifyingContract: address.pipe(z.literal(mainnetOrderDeployment.sera)) }),
    }).safeParse(await sera(network, "/config", z.unknown(), undefined, signal));
    if (!deployment.success) {
      mainnetPreviewAbsentUntil = 0;
      throw new Error("Sera's current deployment does not match the documented Mainnet Order. Refresh before signing.");
    }
    const quote = side === "ask" ? receive : send;
    if (validatedMarket.base_decimals !== base.decimals || validatedMarket.quote_decimals !== quote.decimals ||
        !validatedMarket.min_ask_amount_raw || !validatedMarket.min_bid_quote_amount_raw) {
      throw new Error("Sera’s market and token registry do not agree. Refresh this pair before continuing.");
    }
    const baseRaw = side === "ask" ? spend.raw : target.raw;
    const quoteRaw = side === "ask" ? target.raw : spend.raw;
    const rate = decimalStep(price);
    if (baseRaw * rate.atoms * (10n ** BigInt(quote.decimals)) !==
        quoteRaw * (10n ** BigInt(base.decimals + rate.decimals)) ||
        baseRaw.toString().length > 50 || quoteRaw.toString().length > 50) {
      throw new Error("Choose amounts that give an exact price on this market’s price increment.");
    }
    return {
      ok: true, side, normalized_amount: amount, normalized_price: price,
      from_token: send.address, to_token: receive.address, from_amount: spend.raw.toString(), to_amount: target.raw.toString(),
      ...(walletAddress && { eip712_types: { Order: orderTypes }, eip712_order: {
        user: owner, expiration: String(draft.expiration), feeBps: "0", recipient: zeroAddress,
        fromToken: send.address, toToken: receive.address, fromAmount: spend.raw.toString(),
        toAmount: target.raw.toString(), initialDepositAmount: "0", uuid: draft.uuid_int,
      } }),
    };
  }
  let preview: OrderPreview;
  let mainnetLocal = false;
  if (network === "live" && mainnetPreviewAbsentUntil > Date.now()) {
    // Recheck current metadata even when the endpoint capability is cached.
    preview = await mainnetPreview();
    mainnetLocal = true;
  } else {
    try {
      preview = await sera(network, walletAddress ? "/orders/preview" : "/preview/order",
        orderPreviewSchema, draft, signal, walletAddress ? accessToken : undefined);
    } catch (error) {
      if (network !== "live" || !(error instanceof OrderPreviewUnavailable)) throw error;
      preview = await mainnetPreview();
      mainnetPreviewAbsentUntil = Date.now() + 5 * 60_000;
      mainnetLocal = true;
    }
  }
  const normalizedAmount = widgetAmount(
    preview.normalized_amount,
    base.decimals,
  ).raw;
  const priceDecimals = decimalStep(market.data.price_step).decimals;
  if (
    preview.side !== side ||
    preview.from_token !== send.address ||
    preview.to_token !== receive.address ||
    BigInt(preview.from_amount) <= 0n ||
    BigInt(preview.from_amount) > spend.raw ||
    BigInt(preview.to_amount) < target.raw ||
    normalizedAmount !== widgetAmount(amount, base.decimals).raw ||
    normalizedAmount !==
      BigInt(side === "ask" ? preview.from_amount : preview.to_amount) ||
    widgetAmount(preview.normalized_price, priceDecimals).raw !==
      widgetAmount(price, priceDecimals).raw
  ) {
    throw new Error(
      "Sera returned an order preview that could not be displayed.",
    );
  }
  return { ...preview, draft, ...(mainnetLocal && { mainnetLocal: true as const }) };
}

// The demo calls Sera from its backend. The copied request runs on the integrator's backend.
export async function prepareTransfer(
  network: WidgetNetwork,
  token: Pick<WidgetToken, "address" | "decimals">,
  amount: string,
  recipient: string,
  owner: string,
  accessToken: string,
  signal: AbortSignal,
  checkout?: { txId: string; authorization: string },
) {
  const raw = widgetAmount(amount, token.decimals).raw;
  const body = {
    token: token.address,
    to: widgetReceiver(recipient),
    amount: raw.toString(),
    from_address: widgetReceiver(owner).toLowerCase(),
  };
  const base =
    network === "sepolia"
      ? "https://api.testnet.sera.cx/api/v1"
      : "https://api.sera.cx/api/v1";
  const request = `// In your server handler, use authenticatedOwner and walletBearer from the guide.
const body = ${JSON.stringify(body, null, 2)};
const network = request.params.network;
if (network !== ${JSON.stringify(network)}) throw new Error("Check the wallet session network");
const owner = authenticatedOwner(request, body.from_address);
const bearer = await walletBearer(request, network, owner);
if (!bearer) throw new Error("Enable Sera wallet access");
const response = await fetch(${JSON.stringify(base + "/transfer")}, {
  method: "POST",
  headers: { "Content-Type": "application/json", Authorization: "Bearer " + bearer },
  body: JSON.stringify(body),
  redirect: "error",
  signal: AbortSignal.timeout(15000),
});
if (!response.ok) throw new Error("Transfer build failed: " + response.status);
const { tx } = await response.json();
// Review tx against the token, recipient, amount and chain before asking the wallet to sign.`;
  const response = await fetch(`/api/integration-demo/${network}/transfer`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: "Bearer " + accessToken,
    },
    credentials: "same-origin",
    body: JSON.stringify(checkout ? { ...body, checkout } : body),
    signal,
  });
  const data = await response.json().catch(() => null);
  if (response.status === 409 && data?.code === "CLOB_CREDENTIAL_REQUIRED")
    return { request, built: false as const };
  if (checkout && response.status === 410 && data?.errorCode === "checkout_link_expired") {
    throw new PaymentApiError(410, data.errorCode);
  }
  if (!response.ok)
    throw new Error(
      response.status === 401
        ? "Your session expired. Log in again."
        : "Sera could not build the transfer. Check your balance, gas and wallet credential.",
    );
  try {
    const transaction = reviewSeraTransaction(data?.tx, network, "transfer", token.address, body.to, raw);
    return { request, built: true as const, transaction };
  } catch {
    throw new Error("The unsigned transaction differs from the reviewed transfer.");
  }
}

function sameInvoiceAmount(actual: string | undefined, expected: ReturnType<typeof widgetAmount> | undefined, decimals: number) {
  if (actual === undefined || expected === undefined) return actual === undefined && expected === undefined;
  return widgetAmount(actual, decimals).raw === expected.raw;
}

function sameInvoiceToken(actual: { address: string; decimals: number } | undefined, expected: WidgetToken | undefined) {
  if (!actual || !expected) return actual === undefined && expected === undefined;
  return typeof actual.address === "string" && actual.address.toLowerCase() === expected.address.toLowerCase() && actual.decimals === expected.decimals;
}

// The local app owns the invoice and its signed payer page. The public CLOB
// supplies token discovery and conversion, not a merchant invoice URL.
export async function createDemoInvoice({
  network,
  coin,
  amount,
  reference,
  owner,
  accessToken,
  requestId,
  expiresAt,
  singleUse,
  signal,
  payment,
}: {
  network: WidgetNetwork;
  coin: WidgetToken;
  amount?: string;
  reference: string;
  owner: string;
  accessToken: string;
  requestId: string;
  expiresAt?: number;
  singleUse: boolean;
  signal: AbortSignal;
  payment?: { coin: WidgetToken; amount?: string; quotedInput?: string };
}) {
  const chainId = widgetNetworkConfig[network].chainId;
  const receiver = widgetReceiver(owner);
  const units = amount === undefined ? undefined : widgetAmount(amount, Math.min(coin.decimals, 6));
  const payUnits = payment?.amount === undefined ? undefined : widgetAmount(payment.amount, Math.min(payment.coin.decimals, 6));
  const conversion = payment && payment.coin.address !== coin.address;
  if (conversion && Boolean(units) !== Boolean(payUnits)) throw new Error("A fixed conversion needs both the receiving amount and the estimated payment amount.");
  if (payment && !conversion && units?.raw !== payUnits?.raw) throw new Error("The sending and receiving amounts must match for the same token.");
  if ((units && !amountStringSchema.safeParse(units.amount).success) ||
      (payUnits && !amountStringSchema.safeParse(payUnits.amount).success)) {
    throw new Error("Payment link amounts allow up to 18 whole-number digits.");
  }
  const registry = await loadSeraCurrencies(chainId);
  for (const selected of payment ? [coin, payment.coin] : [coin]) {
    const accepted = registry.find(
      (token) => token.symbol === selected.symbol.toUpperCase(),
    );
    if (
      accepted?.contractAddress?.toLowerCase() !== selected.address ||
      accepted.decimals !== selected.decimals
    ) {
      throw new Error(
        "This token is unavailable for customer payments on the selected network.",
      );
    }
  }
  signal.throwIfAborted();
  const invoicePath = `/api/integration-demo/${network}/invoices`;
  async function post(path: string, body: object) {
    const response = await fetch(path, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer " + accessToken },
      credentials: "same-origin",
      body: JSON.stringify({ ...body, owner }),
      signal,
    });
    if (!response.ok) {
      const problem = await response.json().catch(() => null);
      if (response.status === 401) throw new Error("Your session expired. Log in again.");
      if (response.status === 403) throw new Error("This merchant wallet cannot receive this payment.");
      if (response.status === 429) throw new Error("Too many payment link requests. Wait a moment and try again.");
      if (problem?.errorCode === "single_use_link_storage_limit") {
        throw new Error("This single-use link is too long for this checkout. Shorten the reference or contact the site operator.");
      }
      if (problem?.errorCode === "screening_unavailable") {
        throw new Error("The receiving wallet could not be verified. Try again shortly.");
      }
      const seraCode = getSeraPublicErrorCode(problem);
      if (seraCode) throw new Error(getSeraPublicErrorMessage(seraCode));
      if (response.status >= 500) {
        throw new Error("The payment link service is temporarily unavailable. Keep your details and try again shortly.");
      }
      if (response.status === 409) throw new Error("The invoice terms have changed. Review the form again.");
      throw new Error("The payment link details could not be accepted. Check the form and try again.");
    }
    return response.json();
  }
  if (conversion && payUnits && units) {
    await requestSeraSwapPreflight(
      {
        receiverAddress: receiver,
        payCoin: payment.coin.symbol,
        receiveCoin: coin.symbol,
        estimatedPayAmount: payment.quotedInput ?? payUnits.amount,
        receiveAmount: units.amount,
        chainId,
      },
      (body) => post(invoicePath + "/preflight", body),
    );
  }
  const invoice = await post(invoicePath, {
    requestId,
    singleUse,
    expiresAt:
      expiresAt === undefined ? undefined : new Date(expiresAt).toISOString(),
    chainId,
    coin: coin.symbol,
    receiveToken: { address: coin.address, decimals: coin.decimals },
    amount: units?.amount,
    ...(payment ? {
      payCoin: payment.coin.symbol, payAmount: payUnits?.amount,
      payToken: { address: payment.coin.address, decimals: payment.coin.decimals },
    } : {}),
    description: reference.trim(),
  });
  const url = new URL(invoice.checkoutUrl);
  const match = /^\/pay\/demo\/([A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)$/.exec(url.pathname);
  const decoded = match && decodeCheckoutPayload(match[1]);
  const terms = decoded && decoded.request;
  if (
    !decoded?.signed ||
    !terms ||
    !z.string().uuid().safeParse(invoice.qrRequestId).success ||
    (terms.qrRequestId ?? (singleUse ? terms.paymentIntentId : undefined)) !== invoice.qrRequestId ||
    (singleUse
      ? !terms.paymentIntentId ||
        terms.paymentIntentId !== invoice.paymentIntent?.id
      : terms.paymentIntentId !== undefined || invoice.paymentIntent != null) ||
    terms.singleUse !== singleUse ||
    terms.expiresAt !== expiresAt ||
    (terms.description ?? "") !== reference.trim() ||
    terms.chainId !== chainId ||
    terms.receiverAddress.toLowerCase() !== receiver.toLowerCase() ||
    terms.receiveCoin !== coin.symbol.toUpperCase() ||
    terms.payCoin !== payment?.coin.symbol.toUpperCase() ||
    !sameInvoiceToken(terms.receiveToken, coin) ||
    !sameInvoiceToken(terms.payToken, payment?.coin) ||
    !sameInvoiceAmount(terms.amount, units, coin.decimals) ||
    !sameInvoiceAmount(terms.payAmount, payUnits, payment?.coin.decimals ?? coin.decimals)
  ) {
    throw new Error(
      "The issued invoice differs from the payment you reviewed.",
    );
  }
  return {
    url: new URL(url.pathname, window.location.origin).href,
    qrRequestId: invoice.qrRequestId as string,
    reference: terms.description ?? "",
  };
}
