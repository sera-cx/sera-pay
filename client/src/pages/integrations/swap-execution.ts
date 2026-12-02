import { assertSeraSigner, selectSeraChain } from "@/lib/sera-signer";
import { z } from "zod";
import type { WidgetNetwork } from "@shared/integration-widget";
import {
  LIVE_PAYMENT_CHAIN_ID,
  TEST_PAYMENT_CHAIN_ID,
} from "@shared/payment-networks";
import {
  getSeraPublicErrorCode,
  getSeraPublicErrorMessage,
} from "@shared/demo/sera-errors";
import {
  prepareSeraAllowanceChange,
  prepareSeraApproval,
  reviewSeraTransaction,
  signAndSubmitSeraTransaction,
  type SeraWalletProvider,
} from "@/lib/sera-transaction";
import { SERA_INTENT_TYPES } from "../../../../server/sera-intent";
import {
  validateSeraDeploymentConfig,
  validateSeraSwapQuote,
  validateSeraSwapQuoteRequest,
} from "../../../../server/demo/sera-swap-quote";
import {
  validateSeraSettledOrder,
  verifySeraSettledFills,
} from "../../../../server/demo/sera-settlement";

const address = z.string().regex(/^0x[0-9a-f]{40}$/i);
const uint = z.string().regex(/^\d{1,78}$/);
const hash = z.string().regex(/^0x[0-9a-f]{64}$/i);
const tradeIdSchema = z.string().regex(/^[A-Za-z0-9_-]{1,100}$/);
const tokenLabel = z.object({
  address,
  symbol: z.string().min(1).max(32),
  min_trade_amount_raw: uint,
  decimals: z.number().int().min(0).max(36),
});

const swapRecord = z.object({
  owner: address,
  input: tokenLabel,
  output: tokenLabel,
  quoteUuid: z.string().uuid(),
  routeUuid: uint,
  expires: z.number().int().positive(),
  quotedAt: z.number().int().positive(),
  maxInput: uint,
  minOutput: uint,
});
export const swapAttemptSchema = z.discriminatedUnion("kind", [
  swapRecord.extend({
    kind: z.literal("swap"),
    tradeId: tradeIdSchema.nullable(),
    acknowledged: z.boolean().optional(),
  }),
  swapRecord.extend({
    kind: z.literal("approval"),
    hash,
    amount: uint,
    spender: address,
  }),
]);
export type SwapAttempt = z.infer<typeof swapAttemptSchema>;

export function reviewDemoSwap(
  network: WidgetNetwork,
  deployment: unknown,
  rawQuote: unknown,
  rawRequest: unknown,
  quotedAt: number,
  requestedAtMs: number,
  input: z.infer<typeof tokenLabel>,
  output: z.infer<typeof tokenLabel>,
) {
  const config = validateSeraDeploymentConfig(
    deployment,
    network === "live" ? LIVE_PAYMENT_CHAIN_ID : TEST_PAYMENT_CHAIN_ID,
  );
  const request = validateSeraSwapQuoteRequest(rawRequest, {
    serverTime: quotedAt,
    expectedGasMode: "receive_less",
  });
  const { reviewToken } = z
    .object({ reviewToken: z.string().min(1) })
    .parse(rawQuote);
  const quote = validateSeraSwapQuote(rawQuote, {
    request,
    config,
    serverTime: quotedAt,
  });
  const permit = quote.permit;
  if (
    request.recipient !== request.owner_address ||
    request.from_token !== input.address.toLowerCase() ||
    request.to_token !== output.address.toLowerCase() ||
    (permit &&
      (permit.authorizationKind === "permit" ||
        (permit.authorizationKind === "approval" &&
          BigInt(permit.currentAllowanceRaw) <
            BigInt(quote.routeParams.initialDepositAmount))) &&
      permit.valueRaw !== quote.routeParams.initialDepositAmount)
  ) {
    throw new Error(
      "Sera returned authorization for different swap terms. Refresh the quote.",
    );
  }
  const permitDeadline = permit?.typedData?.message.deadline;
  const signingDeadline = Math.min(
    quotedAt + 30,
    quote.expiresAt,
    permitDeadline === undefined ? Infinity : Number(permitDeadline),
  );
  const expiresAt = requestedAtMs + (signingDeadline - quotedAt) * 1000;
  return {
    network,
    quote,
    config,
    reviewToken,
    quotedAt,
    expiresAt,
    input,
    output,
  };
}
export type DemoSwapReview = ReturnType<typeof reviewDemoSwap>;

export class DemoSwapReadError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code: string | null,
    readonly rejectedBeforeSubmission: boolean,
  ) {
    super(message);
  }
}

async function request(
  network: WidgetNetwork,
  path: string,
  signal: AbortSignal,
  bearer: string,
  body?: object,
) {
  const response = await fetch("/api/integration-demo/" + network + path, {
    method: body ? "POST" : "GET",
    credentials: "same-origin",
    headers: {
      Authorization: "Bearer " + bearer,
      ...(body ? { "Content-Type": "application/json" } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.any([signal, AbortSignal.timeout(15000)]),
  });
  const data = await response.json().catch(() => null);
  if (!response.ok) {
    const code = getSeraPublicErrorCode(data);
    const text =
      data?.code === "CLOB_CREDENTIAL_REQUIRED"
        ? "Enable wallet access on this network to continue."
        : response.status === 429
          ? "Sera is receiving too many requests. Wait a moment, then check again."
        : response.status === 401
          ? "Log in again to continue."
          : code
            ? getSeraPublicErrorMessage(code)
            : "Sera could not return the swap status.";
    // A consumed/expired quote (410), a lost reply, or a server error can
    // follow an accepted swap. Only discard records for definite rejections.
    const rejected =
      path === "/swap" &&
      (data?.submitted === false ||
        data?.code === "CLOB_CREDENTIAL_REQUIRED" ||
        [401, 403].includes(response.status) ||
        (response.status === 400 && !!code && ["invalid_signature", "insufficient_equity", "stp_blocked", "slippage_exceeded", "intent_deadline_expired"].includes(code)) ||
        (response.status === 409 && code === "quote_stale"));
    throw new DemoSwapReadError(text, response.status, code, rejected);
  }
  return data;
}

const eip712DomainFields = [
  { name: "name", type: "string" },
  { name: "version", type: "string" },
  { name: "chainId", type: "uint256" },
  { name: "verifyingContract", type: "address" },
];

export function swapApprovalAmount(review: DemoSwapReview) {
  const permission = review.quote.permit;
  const required = BigInt(review.quote.routeParams.initialDepositAmount);
  if (
    permission?.authorizationKind !== "approval" ||
    BigInt(permission.currentAllowanceRaw) >= required
  )
    return null;
  return required;
}

export async function prepareDemoSwapApproval(
  review: DemoSwapReview,
  owner: string,
  bearer: string,
) {
  const amount = swapApprovalAmount(review);
  if (
    amount === null ||
    owner.toLowerCase() !== review.quote.routeParams.taker ||
    Date.now() >= review.expiresAt
  ) {
    throw new Error("Refresh the quote to review the token approval.");
  }
  const token = review.quote.routeParams.inputToken;
  const spender = review.config.sorAddress;
  if (BigInt(review.quote.permit!.currentAllowanceRaw) > 0n) {
    return prepareSeraAllowanceChange(
      review.network,
      owner,
      token,
      spender,
      amount,
      bearer,
    );
  }
  return {
    reset: false,
    transaction: await prepareSeraApproval(
      review.network,
      owner,
      token,
      spender,
      amount,
      bearer,
    ),
  };
}

export async function executeDemoSwap({
  review,
  owner,
  provider,
  bearer,
  signal,
  onAttempt,
  onStep,
  reviewedApproval,
}: {
  reviewedApproval?: Awaited<ReturnType<typeof prepareDemoSwapApproval>>;
  review: DemoSwapReview;
  owner: string;
  provider: SeraWalletProvider;
  bearer: string;
  signal: AbortSignal;
  onAttempt: (attempt: SwapAttempt) => void;
  onStep: (message: string) => void;
}) {
  const { quote, config, network } = review;
  const route = quote.routeParams;
  if (owner.toLowerCase() !== route.taker || route.recipient !== route.taker) {
    throw new Error("Select the wallet shown in the quote.");
  }
  const checkTime = async () => {
    signal.throwIfAborted();
    const expired = () =>
      new Error("Quote expired. Get a new quote before signing.");
    if (Date.now() >= review.expiresAt) throw expired();
    const { timestamp } = z
      .object({ timestamp: z.number().int().positive() })
      .parse(await request(network, "/system/time", signal, bearer));
    if (
      timestamp < review.quotedAt ||
      timestamp >=
        Math.min(
          quote.expiresAt,
          Number(route.deadline),
          review.quotedAt + 30,
        ) ||
      (quote.permit?.typedData &&
        timestamp >= Number(quote.permit.typedData.message.deadline))
    )
      throw expired();
  };
  await checkTime();
  await selectSeraChain(provider, config.chainId);
  await assertSeraSigner(provider, owner, config.chainId, signal);

  const attempt = {
    owner: route.taker,
    input: review.input,
    output: review.output,
    routeUuid: route.uuid,
    quoteUuid: quote.uuid,
    expires: Number(route.deadline),
    quotedAt: review.quotedAt,
    maxInput: route.maxInputAmount,
    minOutput: route.minOutputAmount,
  };
  const permit = quote.permit;
  const required = swapApprovalAmount(review);
  if (required !== null) {
    if (!reviewedApproval)
      throw new Error(
        "Review the approval amount and network fee before signing.",
      );
    if (reviewedApproval.reset && BigInt(permit!.currentAllowanceRaw) === 0n) {
      throw new Error(
        "The allowance is already zero. Review the exact approval amount.",
      );
    }
    const amount = reviewedApproval.reset ? 0n : required;
    const tx = reviewSeraTransaction(
      reviewedApproval.transaction,
      network,
      "approval",
      route.inputToken,
      config.sorAddress,
      amount,
    );
    onStep(
      amount === 0n
        ? "Reset the token allowance in your wallet."
        : "Approve the exact token amount in your wallet.",
    );
    await checkTime();
    return signAndSubmitSeraTransaction({
      network,
      kind: "approval",
      transaction: tx,
      owner,
      provider,
      bearer,
      onSigned: (hash) => {
        signal.throwIfAborted();
        onAttempt({
          ...attempt,
          kind: "approval",
          amount: amount.toString(),
          hash,
          spender: config.sorAddress,
        });
      },
    });
  }
  async function sign(typed: {
    domain: unknown;
    primaryType: string;
    types: object;
    message: object;
  }) {
    await checkTime();
    await assertSeraSigner(provider, owner, config.chainId, signal);
    const payload = {
      ...typed,
      types: { ...typed.types, EIP712Domain: eip712DomainFields },
    };
    const signature = await provider.request({
      method: "eth_signTypedData_v4",
      params: [owner, JSON.stringify(payload)],
    });
    signal.throwIfAborted();
    if (
      typeof signature !== "string" ||
      !(
        typed.primaryType === "Permit"
          ? /^0x(?:[a-f0-9]{2}){64,65}$/i
          : /^0x(?:[a-f0-9]{2}){65,512}$/i
      ).test(signature)
    ) {
      throw new Error("Your wallet did not return a valid signature.");
    }
    return signature;
  }
  let permission:
    | { permit_signature: string; permit_deadline: number }
    | undefined;
  if (permit?.authorizationKind === "permit" && permit.typedData) {
    onStep("Sign the token permit in your wallet.");
    permission = {
      permit_signature: await sign(permit.typedData),
      permit_deadline: Number(permit.typedData.message.deadline),
    };
  }
  onStep("Confirm the swap intent in your wallet.");
  const signature = await sign({
    domain: config.eip712Domain,
    primaryType: "Intent",
    types: SERA_INTENT_TYPES,
    message: route,
  });
  await checkTime();
  await assertSeraSigner(provider, owner, config.chainId, signal);
  onAttempt({ ...attempt, kind: "swap", tradeId: null });
  onStep("Submitting the signed swap…");
  const data = await request(network, "/swap", signal, bearer, {
    owner_address: route.taker,
    uuid: quote.uuid,
    signature,
    reviewToken: review.reviewToken,
    ...permission,
  });
  const id = tradeIdSchema.safeParse(data?.trade_id);
  if (!id.success)
    throw new Error(
      "The acknowledgment is incomplete. Checking your signed swap.",
    );
  onAttempt({
    ...attempt,
    kind: "swap",
    tradeId: id.data,
    ...(data.success === true ? {} : { acknowledged: false }),
  });
}

const orderIdentity = z
  .object({
    trade_id: tradeIdSchema,
    status: z.string(),
    owner_address: address,
    order_type: z.string(),
    from_token: address,
    to_token: address,
    uuid_int: uint.optional(),
    settlement_summary: z.record(z.string(), z.unknown()).nullish(),
    error_code: z.string().nullish(),
  })
  .passthrough();
type TrackedSwap = Extract<SwapAttempt, { kind: "swap" }>;

function matchesAttempt(
  order: z.infer<typeof orderIdentity>,
  attempt: TrackedSwap,
) {
  return (
    order.order_type === "swap" &&
    order.owner_address.toLowerCase() === attempt.owner &&
    order.from_token.toLowerCase() === attempt.input.address.toLowerCase() &&
    order.to_token.toLowerCase() === attempt.output.address.toLowerCase() &&
    order.uuid_int === attempt.routeUuid
  );
}

export async function readDemoSwapStatus(
  network: WidgetNetwork,
  attempt: TrackedSwap,
  bearer: string,
  signal: AbortSignal,
) {
  const ownerQuery = "owner_address=" + encodeURIComponent(attempt.owner);
  let tradeId = attempt.tradeId;
  if (!tradeId) {
    const query = new URLSearchParams({
      owner_address: attempt.owner,
      type: "swap",
      from_token: attempt.input.address,
      to_token: attempt.output.address,
      created_after: new Date((attempt.quotedAt - 300) * 1000).toISOString(),
      created_before: new Date((attempt.expires + 300) * 1000).toISOString(),
      limit: "100",
    });
    const matches = new Set<string>();
    for (let offset = 0; ; ) {
      query.set("offset", String(offset));
      const page = z
        .object({
          trades: z.array(z.unknown()),
          total: z.number().int().nonnegative().safe(),
        })
        .parse(await request(network, "/orders?" + query, signal, bearer));
      for (const raw of page.trades) {
        const item = orderIdentity.safeParse(raw);
        if (
          item.success &&
          item.data.uuid_int === attempt.routeUuid &&
          matchesAttempt(item.data, attempt)
        )
          matches.add(item.data.trade_id);
      }
      offset += page.trades.length;
      if (!page.trades.length || offset >= page.total) break;
    }
    if (matches.size !== 1) return { status: "unknown" as const };
    [tradeId] = matches;
  }
  const id = encodeURIComponent(tradeId);
  const order = orderIdentity.parse(
    await request(network, "/orders/" + id + "?" + ownerQuery, signal, bearer),
  );
  if (order.trade_id !== tradeId || !matchesAttempt(order, attempt))
    throw new Error("Sera returned a different swap.");
  const summary = order.settlement_summary;
  if (
    ["failed", "cancelled", "canceled", "expired"].includes(order.status) &&
    order.error_code !== "TRANSIENT_SETTLEMENT_FAILURE" &&
    summary?.settled_fill_count === 0 &&
    summary?.pending_fill_count === 0 &&
    !summary.latest_tx_hash
  ) {
    const outcome = order.status === "expired" ? "expired" : order.status === "failed" ? "failed" : "canceled";
    return { tradeId, status: "failed" as const, outcome };
  }
  if (order.status === "settled" && summary?.status === "settled") {
    const settled = validateSeraSettledOrder(order, {
      tradeId,
      payerAddress: attempt.owner,
      inputTokenAddress: attempt.input.address,
      outputTokenAddress: attempt.output.address,
      targetOutputAmountRaw: attempt.minOutput,
    });
    if (BigInt(settled.actualPayRaw) > BigInt(attempt.maxInput))
      throw new Error("The settlement exceeds the signed spend limit.");
    const verified = await verifySeraSettledFills(
      summary,
      settled,
      async (offset, limit) =>
        z
          .object({ items: z.array(z.unknown()) })
          .parse(
            await request(
              network,
              "/fills/" +
                id +
                "?" +
                ownerQuery +
                "&offset=" +
                offset +
                "&limit=" +
                limit,
              signal,
              bearer,
            ),
          ),
    );
    if (verified) return { tradeId, status: "settled" as const, settled };
  }
  const settling = order.status === "matched" || order.status === "settled" ||
    (typeof summary?.pending_fill_count === "number" && summary.pending_fill_count > 0);
  return { tradeId, status: "pending" as const, settling };
}
