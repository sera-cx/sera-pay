import { assertSeraSigner, selectSeraChain } from "@/lib/sera-signer";
import { formatUnits, isAddress, zeroAddress, type Hex } from "viem";
import { z } from "zod";
import {
  prepareSeraApproval,
  prepareSeraAllowanceChange,
  reviewSeraDeposit,
  signAndSubmitSeraTransaction,
  type SeraWalletProvider,
  type SeraUnsignedTransaction,
} from "@/lib/sera-transaction";
import type { WidgetNetwork } from "@shared/integration-widget";
import { widgetBalancesSchema } from "@shared/widget-balances";
import {
  widgetNetworkConfig,
  mainnetOrderDeployment,
  orderTypes,
  type getWidgetOrder,
  type WidgetToken,
} from "./widget-api";

type Preview = Awaited<ReturnType<typeof getWidgetOrder>>;
const addr = z
  .string()
  .refine((value) => isAddress(value, { strict: false }))
  .transform((value) => value.toLowerCase());
const positiveAddress = addr.refine((value) => value !== zeroAddress);
const units = z
  .string()
  .regex(/^\d{1,78}$/)
  .refine((value) => BigInt(value) < 1n << 256n);
const decimal = z
  .string()
  .regex(/^\d+(?:\.\d+)?$/)
  .max(100);
// Order progress is serialized by Python Decimal, including values such as 0E-18.
export const orderProgressAmount = z.string().max(100)
  .regex(/^\d+(?:\.\d+)?(?:e[+-]?\d{1,2})?$/i)
  .transform(value => {
    const [coefficient, exponent = "0"] = value.toLowerCase().split("e");
    const [whole, fraction = ""] = coefficient.split(".");
    const digits = BigInt(whole + fraction);
    const places = fraction.length - Number(exponent);
    if (digits === 0n) return "0";
    if (places < 0) return digits.toString() + "0".repeat(-places);
    return formatUnits(digits, places);
  })
  .pipe(decimal);
const hash = z.string().regex(/^0x[0-9a-f]{64}$/i);
const token = z.object({
  address: positiveAddress,
  symbol: z.string().min(1).max(32),
  decimals: z.number().int().min(0).max(36),
});
const domainTypes = [
  { name: "name", type: "string" },
  { name: "version", type: "string" },
  { name: "chainId", type: "uint256" },
  { name: "verifyingContract", type: "address" },
];
const domainSchema = z.object({
  name: z.string().min(1),
  version: z.string().min(1),
  chainId: z.number().int(),
  verifyingContract: positiveAddress,
});
const orderData = z.object({
  owner_address: positiveAddress,
  from_address: positiveAddress,
  to_address: positiveAddress,
  order_id: z.string().uuid(),
  uuid_int: units,
  side: z.enum(["ask", "bid"]),
  order_type: z.literal("limit"),
  price: decimal,
  amount: decimal,
  expiration: z.number().int().positive().safe(),
});
const reviewSchema = z.object({
  network: z.enum(["live", "sepolia"]),
  draft: orderData,
  send: token,
  receive: token,
  spend: units,
  target: units,
  mainnetLocal: z.literal(true).optional(),
});
type Review = z.infer<typeof reviewSchema>;
export type RateOrderPreview = Preview;
const progressSchema = z.object({
  review: reviewSchema,
  stage: z.enum(["reset", "approve", "deposit", "publish"]),
  hash: hash.optional(),
  acknowledged: z.literal(true).optional(),
});
export type RateProgress = z.infer<typeof progressSchema>;

// A recovery record contains public order terms and, for funding, the transaction hash.
// Save synchronously before sending so a lost HTTP acknowledgement cannot trigger a second deposit.
function storageKey(network: WidgetNetwork, owner: string) {
  return "sera:set-rate:" + network + ":" + owner.toLowerCase();
}
export function recentRateOrders(
  network: WidgetNetwork,
  owner: string,
): Review[] {
  try {
    const raw = sessionStorage.getItem(storageKey(network, owner) + ":recent");
    return reviewSchema
      .array()
      .max(10)
      .parse(JSON.parse(raw ?? "[]"))
      .filter(
        (r) =>
          r.network === network &&
          r.draft.owner_address === owner.toLowerCase(),
      );
  } catch {
    return [];
  }
}
export function rememberRateOrder(
  network: WidgetNetwork,
  owner: string,
  review: Review,
) {
  const recent = [
    review,
    ...recentRateOrders(network, owner).filter(
      (r) => r.draft.order_id !== review.draft.order_id,
    ),
  ].slice(0, 10);
  sessionStorage.setItem(
    storageKey(network, owner) + ":recent",
    JSON.stringify(recent),
  );
  return recent;
}
export function readRateProgress(
  network: WidgetNetwork,
  owner: string,
): RateProgress | null {
  try {
    const saved = progressSchema.parse(
      JSON.parse(sessionStorage.getItem(storageKey(network, owner)) ?? "null"),
    );
    return saved.review.draft.owner_address === owner.toLowerCase() &&
      saved.review.network === network
      ? saved
      : null;
  } catch {
    return null;
  }
}
export function storeRateProgress(
  network: WidgetNetwork,
  owner: string,
  value: RateProgress | null,
) {
  const key = storageKey(network, owner);
  if (value) sessionStorage.setItem(key, JSON.stringify(value));
  else sessionStorage.removeItem(key);
}

function orderMessage(review: Review) {
  return {
    user: review.draft.owner_address,
    expiration: String(review.draft.expiration),
    feeBps: "0",
    recipient: zeroAddress,
    fromToken: review.send.address,
    toToken: review.receive.address,
    fromAmount: review.spend,
    toAmount: review.target,
    initialDepositAmount: "0",
    uuid: review.draft.uuid_int,
  };
}
export function reviewRateOrder(
  network: WidgetNetwork,
  owner: string,
  preview: Preview,
  send: WidgetToken,
  receive: WidgetToken,
): Review {
  const review = reviewSchema.parse({
    network,
    send,
    receive,
    spend: preview.from_amount,
    target: preview.to_amount,
    mainnetLocal: preview.mainnetLocal,
    draft: {
      ...preview.draft,
      amount: preview.normalized_amount,
      price: preview.normalized_price,
    },
  });
  const { draft } = review;
  const [base, quote] =
    draft.side === "ask"
      ? [review.send, review.receive]
      : [review.receive, review.send];
  if (
    draft.owner_address !== owner.toLowerCase() ||
    draft.from_address !== base.address ||
    draft.to_address !== quote.address ||
    preview.side !== draft.side ||
    preview.from_token !== review.send.address ||
    preview.to_token !== review.receive.address ||
    base.address === quote.address ||
    BigInt(review.spend) === 0n ||
    BigInt(review.target) === 0n
  )
    throw new Error(
      "The reviewed order does not match this wallet or token pair.",
    );
  const expected = Object.entries(orderMessage(review));
  const supplied = preview.eip712_order;
  const fields = preview.eip712_types?.Order;
  if (
    !fields ||
    fields.length !== orderTypes.length ||
    fields.some(
      (v, i) => v.name !== orderTypes[i].name || v.type !== orderTypes[i].type,
    ) ||
    !supplied ||
    Object.keys(supplied).length !== expected.length ||
    expected.some(
      ([k, v]) => String(supplied[k]).toLowerCase() !== v.toLowerCase(),
    )
  )
    throw new Error(
      "Sera's signing preview does not match these order terms. Get a new preview.",
    );
  return review;
}

type Access = {
  network: WidgetNetwork;
  owner: string;
  bearer: string;
  signal: AbortSignal;
};
async function request(access: Access, path: string, body?: object) {
  const response = await fetch(
    "/api/integration-demo/" + access.network + path,
    {
      method: body ? "POST" : "GET",
      credentials: "same-origin",
      headers: {
        Authorization: "Bearer " + access.bearer,
        ...(body ? { "Content-Type": "application/json" } : {}),
      },
      body: body && JSON.stringify(body),
      signal: AbortSignal.any([access.signal, AbortSignal.timeout(45000)]),
    },
  );
  const result = await response.json().catch(() => null);
  if (!response.ok) {
    const orderErrors: Record<string, string> = {
      INSUFFICIENT_EQUITY: "Your Sera vault has insufficient available funds. Check the vault balance and deposit the shortfall.",
      STP_BLOCKED: "This rate would trade against your own order. Review a different rate.",
      COMPLIANCE_BLOCKED: "Sera declined this order after its compliance check.",
    };
    const text = (path === "/orders" && orderErrors[result?.error_code]) || (
      result?.code === "CLOB_CREDENTIAL_REQUIRED"
        ? "Enable Sera access for this wallet first."
        : response.status === 429
          ? path === "/orders/cancel"
            ? "Cancellation is temporarily limited. Wait before checking the order and trying again."
            : "Sera is receiving too many requests. Wait a moment, then refresh."
          : response.status === 401 || response.status === 403
            ? "Reconnect the signed-in wallet and check its Sera access."
            : response.status === 404
              ? "Sera has no record of this order yet."
              : "Sera could not complete this request. Refresh to check its status.");
    const retryAfter = Number(response.headers.get("Retry-After"));
    throw Object.assign(new Error(text), {
      retryAt: response.status === 429 && Number.isFinite(retryAfter) && retryAfter > 0 ? Date.now() + retryAfter * 1000 : undefined,
      submitted: result?.submitted,
      missingOrder:
        response.status === 404 && path.startsWith("/orders/") && !body,
    });
  }
  return result;
}
async function loadConfig(access: Access, review: Review) {
  const chainId = widgetNetworkConfig[access.network].chainId;
  const config = z
    .object({
      chain_id: z.literal(chainId),
      sera_address: positiveAddress,
      vault_address: positiveAddress,
      eip712_domain: domainSchema,
    })
    .parse(await request(access, "/config"));
  const d = config.eip712_domain;
  if (
    d.chainId !== chainId ||
    d.name !== "Sera" ||
    d.version !== "1" ||
    d.verifyingContract !== config.sera_address ||
    (review.mainnetLocal && (access.network !== "live" || config.sera_address !== mainnetOrderDeployment.sera || config.vault_address !== mainnetOrderDeployment.vault))
  )
    throw new Error("The signing configuration does not match this network.");
  return config;
}
type Config = Awaited<ReturnType<typeof loadConfig>>;
const allowanceSchema = z.object({
  owner: addr,
  spender: addr,
  token: addr,
  current_allowance_raw: units,
  permit_supported: z.boolean(),
  nonce: z
    .union([units, z.number().int().nonnegative().safe()])
    .nullable()
    .optional(),
  domain: z.unknown().optional(),
});
type Allowance = z.infer<typeof allowanceSchema>;
export type RateStep = {
  kind:
    | "reset"
    | "approve"
    | "permit-deposit"
    | "deposit"
    | "publish"
    | "waiting"
    | "expired"
    | "insufficient";
  shortfall: bigint;
  available: bigint;
  config: Config;
  allowance?: Allowance;
  approval?: SeraUnsignedTransaction;
  now: number;
};
export async function planRateStep(
  access: Access,
  review: Review,
  progress: RateProgress | null,
): Promise<RateStep> {
  if (
    access.network !== review.network ||
    review.draft.owner_address !== access.owner.toLowerCase()
  )
    throw new Error("The reviewed wallet or network changed.");
  const [config, clock, raw] = await Promise.all([
    loadConfig(access, review),
    request(access, "/system/time"),
    request(access, "/balances?owner_address=" + access.owner.toLowerCase()),
  ]);
  const snapshot = widgetBalancesSchema.parse(raw);
  const now = z
    .object({ timestamp: z.number().int().positive().safe() })
    .parse(clock).timestamp;
  const address = review.send.address;
  if (
    snapshot.owner !== review.draft.owner_address ||
    snapshot.chainId !== config.chain_id ||
    snapshot.vault[address] === undefined
  )
    throw new Error(
      "Sera has not returned an available vault balance for this token.",
    );
  const available = BigInt(snapshot.vault[address]);
  const shortfall =
    BigInt(review.spend) > available ? BigInt(review.spend) - available : 0n;
  const step = { config, now, available, shortfall };
  if (now >= review.draft.expiration) return { ...step, kind: "expired" };
  if (shortfall === 0n) return { ...step, kind: "publish" };
  if (progress?.stage === "deposit") return { ...step, kind: "waiting" };
  if (snapshot.wallet[address] === undefined)
    throw new Error(
      "The spending wallet balance is unavailable. Refresh to check again.",
    );
  if (BigInt(snapshot.wallet[address]) < shortfall)
    return { ...step, kind: "insufficient" };
  const query = new URLSearchParams({
    owner: review.draft.owner_address,
    spender: config.vault_address,
    token: address,
    amount: shortfall.toString(),
  });
  const allowance = allowanceSchema.parse(
    await request(access, "/permit/metadata?" + query),
  );
  if (
    allowance.owner !== review.draft.owner_address ||
    allowance.spender !== config.vault_address ||
    allowance.token !== address
  )
    throw new Error(
      "Sera returned an allowance for a different token or wallet.",
    );
  const currentAllowance = BigInt(allowance.current_allowance_raw);
  const allowed = currentAllowance >= shortfall;
  if (!allowed && progress?.stage === "reset" && currentAllowance > 0n)
    return { ...step, kind: "waiting" };
  if (!allowed && progress?.stage === "approve")
    return { ...step, kind: "waiting" };
  // Some ERC-20s reject a nonzero-to-nonzero allowance update. A successful
  // unsigned build means the wallet can replace its allowance in one transaction.
  if (!allowed && currentAllowance > 0n && !allowance.permit_supported) {
    const change = await prepareSeraAllowanceChange(
      access.network,
      access.owner,
      address,
      config.vault_address,
      shortfall,
      access.bearer,
    );
    return {
      ...step,
      allowance,
      kind: change.reset ? "reset" : "approve",
      approval: change.transaction,
    };
  }
  return {
    ...step,
    allowance,
    kind: allowed
      ? "deposit"
      : allowance.permit_supported
        ? "permit-deposit"
        : "approve",
  };
}

async function sign(
  access: Access,
  wallet: SeraWalletProvider,
  domain: z.infer<typeof domainSchema>,
  primaryType: string,
  fields: typeof orderTypes,
  message: object,
): Promise<Hex> {
  access.signal.throwIfAborted();
  const id = widgetNetworkConfig[access.network].chainId;
  await selectSeraChain(wallet, id);
  await assertSeraSigner(wallet, access.owner, id, access.signal);
  const typed = {
    domain,
    primaryType,
    types: { EIP712Domain: domainTypes, [primaryType]: fields },
    message,
  };
  const sig = await wallet.request({
    method: "eth_signTypedData_v4",
    params: [access.owner, JSON.stringify(typed)],
  });
  access.signal.throwIfAborted();
  const signatureFormat =
    primaryType === "Permit"
      ? /^0x(?:[a-f0-9]{2}){64,65}$/i
      : /^0x(?:[a-f0-9]{2}){65,512}$/i;
  if (typeof sig !== "string" || !signatureFormat.test(sig))
    throw new Error("The wallet did not return a valid signature.");
  await assertSeraSigner(wallet, access.owner, id, access.signal);
  return sig as Hex;
}

export type RateFundingReview = {
  kind: "reset" | "approve" | "deposit";
  transaction: SeraUnsignedTransaction;
  amount: string;
  spender: string;
};
export async function publishRateOrder(
  access: Access, wallet: SeraWalletProvider, review: Review, previous: RateProgress | null,
  save: (progress: RateProgress | null) => void,
) {
  if (access.network !== review.network || access.owner.toLowerCase() !== review.draft.owner_address)
    throw new Error("The reviewed wallet or network changed.");
  const config = await loadConfig(access, review);
  const checkExpiry = async () => {
    const time = z.object({ timestamp: z.number().int().positive().safe() }).parse(await request(access, "/system/time"));
    if (time.timestamp >= review.draft.expiration) throw new Error("This order preview expired. Review a new rate.");
  };
  await checkExpiry();
  const signature = await sign(access, wallet, config.eip712_domain, "Order", orderTypes, orderMessage(review));
  await checkExpiry();
  await assertSeraSigner(wallet, access.owner, config.chain_id, access.signal);
  save({ stage: "publish", review });
  let result;
  try {
    result = await request(access, "/orders", { ...review.draft, signature });
  } catch (err) {
    if (err instanceof Error && "submitted" in err && err.submitted === false && previous?.stage !== "publish") save(previous);
    throw err;
  }
  if (result?.order_id !== review.draft.order_id)
    throw new Error("Sera has not acknowledged this order ID yet. Check its status before placing another order.");
  save({ stage: "publish", review, acknowledged: true });
}

export async function performRateStep(
  access: Access,
  wallet: SeraWalletProvider,
  review: Review,
  previous: RateProgress | null,
  displayed: RateStep,
  save: (progress: RateProgress | null) => void,
  confirmFunding: (funding: RateFundingReview) => Promise<boolean>,
) {
  const step = await planRateStep(access, review, previous);
  if (
    step.kind !== displayed.kind ||
    step.shortfall !== displayed.shortfall ||
    step.config.sera_address !== displayed.config.sera_address ||
    step.config.vault_address !== displayed.config.vault_address
  )
    throw new Error(
      "Funding changed. Review the refreshed amount before continuing.",
    );
  if (step.kind === "publish") {
    await publishRateOrder(access, wallet, review, previous, save);
    return;
  }
  if (
    !["reset", "approve", "permit-deposit", "deposit"].includes(step.kind) ||
    !step.allowance
  )
    throw new Error("This order is not ready for that funding step.");
  const common = {
    network: access.network,
    owner: access.owner,
    provider: wallet,
    bearer: access.bearer,
  };
  async function confirmTransaction(
    kind: RateFundingReview["kind"],
    transaction: SeraUnsignedTransaction,
    deadline?: number,
  ) {
    access.signal.throwIfAborted();
    const confirmed = await confirmFunding({
      kind,
      transaction,
      spender: step.config.vault_address,
      amount: displayRateUnits(
        kind === "reset" ? 0n : step.shortfall,
        review.send,
      ),
    });
    access.signal.throwIfAborted();
    if (!confirmed) throw new Error("Funding review cancelled.");
    const current = await planRateStep(access, review, previous);
    if (
      current.kind !== step.kind ||
      current.shortfall !== step.shortfall ||
      current.config.vault_address !== step.config.vault_address ||
      current.config.sera_address !== step.config.sera_address ||
      (deadline &&
        (current.now >= deadline ||
          current.allowance?.nonce !== step.allowance?.nonce))
    )
      throw new Error(
        "Funding changed while you reviewed the transaction. Check the new details.",
      );
  }
  if (step.kind === "approve" || step.kind === "reset") {
    const stage = step.kind;
    const tx =
      step.approval ??
      (await prepareSeraApproval(
        access.network,
        access.owner,
        review.send.address,
        step.config.vault_address,
        step.shortfall,
        access.bearer,
      ));
    await confirmTransaction(stage, tx);
    await signAndSubmitSeraTransaction({
      ...common,
      kind: "approval",
      transaction: tx,
      onSigned: (hash) => {
        access.signal.throwIfAborted();
        save({ stage, hash, review });
      },
    });
    return;
  }
  let permit: { deadline: number; signature: Hex } | undefined;
  if (step.kind === "permit-deposit") {
    const allowance = step.allowance;
    const domain = domainSchema.parse(allowance.domain);
    if (
      domain.chainId !== step.config.chain_id ||
      domain.verifyingContract !== review.send.address ||
      allowance.nonce == null
    )
      throw new Error(
        "The token permit does not match this network or spending token.",
      );
    const deadline = Math.min(review.draft.expiration, step.now + 600);
    const signature = await sign(
      access,
      wallet,
      domain,
      "Permit",
      [
        { name: "owner", type: "address" },
        { name: "spender", type: "address" },
        { name: "value", type: "uint256" },
        { name: "nonce", type: "uint256" },
        { name: "deadline", type: "uint256" },
      ],
      {
        owner: access.owner,
        spender: step.config.vault_address,
        value: step.shortfall.toString(),
        nonce: String(allowance.nonce),
        deadline,
      },
    );
    permit = { signature, deadline };
  }
  const built = await request(access, "/deposit", {
    owner: access.owner,
    token: review.send.address,
    amount: step.shortfall.toString(),
    ...(permit && {
      permit_signature: permit.signature,
      permit_deadline: permit.deadline,
      permit_amount: step.shortfall.toString(),
    }),
  });
  const transaction = reviewSeraDeposit(
    built?.tx,
    access.network,
    step.config.sera_address,
    access.owner,
    review.send.address,
    step.shortfall,
    permit,
  );
  await confirmTransaction("deposit", transaction, permit?.deadline);
  await signAndSubmitSeraTransaction({
    ...common,
    kind: "deposit",
    transaction,
    onSigned: (hash) => {
      access.signal.throwIfAborted();
      save({ stage: "deposit", hash, review });
    },
  });
}

export async function readRateStatus(access: Access, review: Review) {
  const id = review.draft.order_id;
  const query = "?owner_address=" + review.draft.owner_address;
  const data = await request(access, "/orders/" + id + query);
  if (
    data?.trade_id !== id ||
    data?.order_type !== "limit" ||
    data?.owner_address?.toLowerCase() !== access.owner.toLowerCase() ||
    data?.side !== review.draft.side ||
    data?.from_token?.toLowerCase() !== review.send.address ||
    data?.to_token?.toLowerCase() !== review.receive.address ||
    String(data?.uuid_int) !== review.draft.uuid_int
  )
    throw new Error("The returned order differs from the reviewed order.");
  const order = z
    .object({
      status: z.enum([
        "pending",
        "matched",
        "settled",
        "failed",
        "cancelled",
        "canceled",
        "expired",
      ]).transform(status => status === "canceled" ? "cancelled" as const : status),
      error_code: z.string().nullish(),
      filled_base_amount: orderProgressAmount,
      remaining_amount: orderProgressAmount,
    })
    .parse(data);
  let settled = 0,
    pending = 0,
    failed = 0;
  for (let offset = 0; ; offset += 100) {
    const page = await request(
      access,
      "/fills/" + id + query + "&limit=100&offset=" + offset,
    );
    if (
      !Array.isArray(page?.items) ||
      page.items.length > 100 ||
      offset >= 100_000
    )
      throw new Error("Sera returned an incomplete fill history.");
    for (const fill of page.items) {
      if (
        ![fill?.maker_order_id, fill?.taker_order_id].includes(id) ||
        (fill.settlement_economics?.perspective_order_id != null &&
          fill.settlement_economics.perspective_order_id !== id)
      )
        throw new Error("A fill belongs to a different order.");
      if (fill.settlement_status === "settled") settled++;
      else if (["failed", "reverted"].includes(fill.settlement_status))
        failed++;
      else pending++;
    }
    if (page.items.length < 100) break;
  }
  const status = order.status === "failed" && order.error_code === "TRANSIENT_SETTLEMENT_FAILURE"
    ? "checking-settlement" as const : order.status;
  return { ...order, status, settled, pending, failed };
}
export async function cancelRateOrder(
  access: Access,
  wallet: SeraWalletProvider,
  review: Review,
) {
  if (
    review.network !== access.network ||
    review.draft.owner_address !== access.owner.toLowerCase()
  )
    throw new Error("The reviewed wallet or network changed.");
  const config = await loadConfig(access, review);
  const { owner_address: owner, order_id, uuid_int } = review.draft;
  const signature = await sign(
    access,
    wallet,
    config.eip712_domain,
    "CancelOrder",
    [
      { name: "owner", type: "address" },
      { name: "orderId", type: "uint256" },
    ],
    { owner, orderId: uuid_int },
  );
  await request(access, "/orders/cancel", {
    owner_address: owner,
    order_id,
    uuid_int,
    signature,
  });
}
export function displayRateUnits(amount: bigint, token: Review["send"]) {
  return formatUnits(amount, token.decimals) + " " + token.symbol;
}
