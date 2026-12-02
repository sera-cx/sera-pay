import React from "react";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { SwapExecution } from "../client/src/pages/integrations/SwapExecution";
const widgetSession = vi.hoisted(() => ({ current: {} }));
vi.mock("../client/src/pages/integrations/WidgetSession", () => ({
  useWidgetSession: () => widgetSession.current,
}));
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  encodeFunctionData,
  erc20Abi,
  keccak256,
  recoverTypedDataAddress,
} from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import {
  executeDemoSwap,
  prepareDemoSwapApproval,
  readDemoSwapStatus,
  reviewDemoSwap,
  type SwapAttempt,
} from "../client/src/pages/integrations/swap-execution";
import { getWidgetQuote } from "../client/src/pages/integrations/widget-api";

const account = privateKeyToAccount(generatePrivateKey());
const owner = account.address.toLowerCase();
const token = (digit: string, symbol: string) => ({
  address: "0x" + digit.repeat(40),
  symbol,
  min_trade_amount_raw: "1",
  decimals: 6,
});
const input = token("1", "USDC");
const output = token("2", "XSGD");
const sor = token("3", "").address;
const sera = token("4", "").address;
const chainId = 11155111;
const now = Math.floor(Date.now() / 1000);
const domain = { name: "Sera", version: "1", chainId, verifyingContract: sera };
const config = {
  chain_id: chainId,
  eip712_domain: domain,
  sera_address: sera,
  sor_address: sor,
  vault_address: token("5", "").address,
};
const rawRequest = {
  from_token: input.address,
  to_token: output.address,
  from_amount: "1000000",
  owner_address: owner,
  recipient: owner,
  expiration: now + 300,
  gas_mode: "receive_less",
};
const quoteId = "3e977d17-2341-43be-888a-27ca766beb1b";
const tradeId = "3e977d17-2341-43be-888a-27ca766beb1c";
const hash = "0x" + "ab".repeat(32);
const raw = {
  uuid: quoteId,
  expires_at: now + 30,
  reviewToken: "local-synthetic-review",
  route_params: {
    taker: owner,
    inputToken: input.address,
    outputToken: output.address,
    maxInputAmount: "1000000",
    minOutputAmount: "970000",
    recipient: owner,
    initialDepositAmount: "0",
    uuid: "984012",
    deadline: now + 300,
  },
  fee_breakdown: { gas_cost_usd: "0.02", gas_cost_from_token: "0.02" },
};
const permitDomain = {
  ...domain,
  name: "USDC",
  verifyingContract: input.address,
};
const approval = {
  permit_supported: false,
  permit_required: true,
  token: input.address,
  spender: sor,
  value_raw: "1000000",
  current_allowance_raw: "0",
};
const permit = {
  ...approval,
  owner,
  permit_supported: true,
  nonce: 0,
  suggested_deadline: now + 300,
  domain: permitDomain,
  eip712: {
    primaryType: "Permit",
    domain: permitDomain,
    types: {
      Permit: [
        { name: "owner", type: "address" },
        { name: "spender", type: "address" },
        { name: "value", type: "uint256" },
        { name: "nonce", type: "uint256" },
        { name: "deadline", type: "uint256" },
      ],
    },
    message: {
      owner,
      spender: sor,
      nonce: 0,
      deadline: now + 300,
      value: "1000000",
    },
  },
};
const walletQuote = (permission: unknown) => ({
  ...raw,
  route_params: {
    ...raw.route_params,
    initialDepositAmount: rawRequest.from_amount,
  },
  permit: permission,
});
const makeReview = (quote: unknown = raw) =>
  reviewDemoSwap(
    "sepolia",
    config,
    quote,
    rawRequest,
    now,
    Date.now(),
    input,
    output,
  );
const recorded: Extract<SwapAttempt, { kind: "swap" }> = {
  kind: "swap",
  tradeId,
  input,
  output,
  owner,
  routeUuid: raw.route_params.uuid,
  quoteUuid: quoteId,
  quotedAt: now,
  expires: now + 300,
  maxInput: "1000000",
  minOutput: "970000",
};
const economics = {
  perspective_order_id: tradeId,
  balance_debits: [{ token_address: input.address, amount_raw: "1000000" }],
  balance_credits: [{ token_address: output.address, amount_raw: "980000" }],
  fees_paid: [],
};
const order = {
  trade_id: tradeId,
  status: "settled",
  remaining_amount: "0E-18",
  order_type: "swap",
  owner_address: owner,
  from_token: input.address,
  to_token: output.address,
  uuid_int: raw.route_params.uuid,
  settlement_economics: economics,
  settlement_summary: {
    status: "settled",
    latest_tx_hash: hash,
    settled_fill_count: 1,
    pending_fill_count: 0,
    total_fill_count: 1,
  },
};
const fill = {
  taker_order_id: tradeId,
  settlement_status: "settled",
  tx_hash: hash,
  settlement_economics: economics,
};

const signal = () => new AbortController().signal;
function makeWallet() {
  return {
    request: vi.fn(async ({ method, params }: any) => {
      if (method === "eth_accounts") return [owner];
      if (method === "wallet_switchEthereumChain") return null;
      if (method === "eth_chainId") return "0xaa36a7";
      if (method === "eth_signTypedData_v4")
        return account.signTypedData(JSON.parse(params[1]));
      if (method === "eth_signTransaction") {
        const tx = params[0];
        return account.signTransaction({
          type: "eip1559",
          chainId,
          nonce: Number(tx.nonce),
          gas: BigInt(tx.gas),
          to: tx.to,
          data: tx.data,
          value: BigInt(tx.value),
          maxFeePerGas: BigInt(tx.maxFeePerGas),
          maxPriorityFeePerGas: BigInt(tx.maxPriorityFeePerGas),
        });
      }
      throw new Error("Unexpected wallet method " + method);
    }),
  };
}
afterEach(() => vi.unstubAllGlobals());

describe("Sepolia swap demo with a synthetic wallet and isolated CLOB", () => {
  it.each([false, true])(
    "signs and submits the reviewed quote (permit required: %s), and confirms the same order and fills",
    async (usePermit) => {
      const pending: SwapAttempt[] = [];
      const provider = makeWallet();
      const fetch = vi.fn(async (url: string, opts: RequestInit) => {
        expect(url.startsWith("/api/integration-demo/sepolia/")).toBe(true);
        if (url.endsWith("/system/time"))
          return Response.json({ timestamp: now });
        if (url.endsWith("/config")) return Response.json(config);
        if (url.endsWith("/swap/quote"))
          return Response.json({
            ...(usePermit ? walletQuote(permit) : raw),
            deployment: config,
          });
        expect(opts.headers).toMatchObject({ Authorization: "Bearer session" });
        if (url.includes("/fills/")) return Response.json({ items: [fill] });
        if (url.includes("/orders/")) return Response.json(order);
        expect(url.endsWith("/swap")).toBe(true);
        const body = JSON.parse(String(opts.body));
        expect(pending[0]).toMatchObject({
          kind: "swap",
          tradeId: null,
          routeUuid: raw.route_params.uuid,
        });
        expect(body).toMatchObject({
          uuid: quoteId,
          reviewToken: raw.reviewToken,
          owner_address: owner,
        });
        const typed = provider.request.mock.calls
          .filter(([p]) => p.method === "eth_signTypedData_v4")
          .map(([p]) => JSON.parse(p.params[1]));
        expect(typed.map((x) => x.primaryType)).toEqual(
          usePermit ? ["Permit", "Intent"] : ["Intent"],
        );
        expect(
          (
            await recoverTypedDataAddress({
              ...typed.at(-1),
              signature: body.signature,
            })
          ).toLowerCase(),
        ).toBe(owner);
        if (usePermit) {
          expect(
            (
              await recoverTypedDataAddress({
                ...typed[0],
                signature: body.permit_signature,
              })
            ).toLowerCase(),
          ).toBe(owner);
          expect(body.permit_deadline).toBe(permit.suggested_deadline);
        } else expect(body.permit_signature).toBeUndefined();
        return Response.json({
          success: true,
          trade_id: tradeId,
          status: "settled",
        });
      });
      vi.stubGlobal("fetch", fetch);
      const { review } = await getWidgetQuote(
        "sepolia",
        owner,
        "session",
        input,
        output,
        1000000n,
        signal(),
      );
      expect(review).toBeTruthy();
      await executeDemoSwap({
        review: review!,
        owner,
        bearer: "session",
        signal: signal(),
        provider,
        onAttempt: (a) => pending.push(a),
        onStep: vi.fn(),
      });
      expect(pending.at(-1)).toEqual(recorded);
      expect(
        await readDemoSwapStatus("sepolia", recorded, "session", signal()),
      ).toMatchObject({
        status: "settled",
        settled: { actualReceiveRaw: "980000", txHash: hash },
      });
    },
  );

  it.each([
    ["0", false, 1000000n],
    ["200000", false, 1000000n],
    ["200000", true, 0n],
  ])(
    "builds and broadcasts only the reviewed approval from allowance %s",
    async (existing, requiresReset, expected) => {
      const fetch = vi.fn(async (url: string, opts: RequestInit) => {
        if (url.endsWith("/system/time"))
          return Response.json({ timestamp: now });
        if (url.endsWith("/approve")) {
          const body = JSON.parse(String(opts.body));
          if (requiresReset && body.amount === rawRequest.from_amount) {
            return Response.json(
              { error_code: "APPROVAL_RESET_REQUIRED" },
              { status: 400 },
            );
          }
          expect(body).toMatchObject({
            amount: String(expected),
            spender: sor,
          });
          return Response.json({
            tx: {
              chainId,
              nonce: 0,
              gas: 50000,
              type: 2,
              maxFeePerGas: 100,
              maxPriorityFeePerGas: 1,
              value: 0,
              to: input.address,
              data: encodeFunctionData({
                abi: erc20Abi,
                functionName: "approve",
                args: [sor as `0x${string}`, expected as bigint],
              }),
            },
          });
        }
        expect(url.endsWith("/tx/send")).toBe(true);
        return Response.json({
          tx_hash: keccak256(JSON.parse(String(opts.body)).raw_tx),
        });
      });
      vi.stubGlobal("fetch", fetch);
      const onAttempt = vi.fn();
      const review = makeReview(
        walletQuote({ ...approval, current_allowance_raw: existing }),
      );
      const reviewedApproval = await prepareDemoSwapApproval(
        review,
        owner,
        "session",
      );
      expect(
        BigInt(reviewedApproval.transaction.gas) *
          BigInt(reviewedApproval.transaction.maxFeePerGas),
      ).toBe(5_000_000n);
      await executeDemoSwap({
        review,
        reviewedApproval,
        owner,
        bearer: "session",
        signal: signal(),
        provider: makeWallet(),
        onAttempt,
        onStep: vi.fn(),
      });
      expect(
        fetch.mock.calls
          .filter(([url]) => url.endsWith("/approve"))
          .map(([, opts]) => JSON.parse(String(opts.body)).amount),
      ).toEqual(
        requiresReset
          ? [rawRequest.from_amount, "0"]
          : [rawRequest.from_amount],
      );
      expect(onAttempt).toHaveBeenCalledWith(
        expect.objectContaining({ kind: "approval", amount: String(expected) }),
      );
      expect(fetch.mock.calls.some(([url]) => url.endsWith("/swap"))).toBe(
        false,
      );
    },
  );

  it.each([
    ["reset unavailable", 400, "APPROVAL_RESET_REQUIRED", ["1000000", "0"]],
    ["validation error", 422, "INVALID_REQUEST", ["1000000"]],
    ["unclassified rejection", 400, null, ["1000000"]],
    ["rate limit", 429, null, ["1000000"]],
    ["provider unavailable", 503, null, ["1000000"]],
  ])(
    "never asks for a signature when the approval builder reports %s",
    async (_label, status, reason, expectedRequests) => {
      const amounts: string[] = [];
      vi.stubGlobal(
        "fetch",
        vi.fn(async (url: string, opts: RequestInit) => {
          expect(url.endsWith("/approve")).toBe(true);
          const amount = JSON.parse(String(opts.body)).amount;
          amounts.push(amount);
          if (amount === "0")
            return Response.json(
              { error_code: "INVALID_REQUEST" },
              { status: 422 },
            );
          return Response.json(
            { error_code: reason },
            { status: Number(status) },
          );
        }),
      );
      const review = makeReview(
        walletQuote({ ...approval, current_allowance_raw: "123" }),
      );
      const preparation = prepareDemoSwapApproval(review, owner, "session");
      if (reason === "APPROVAL_RESET_REQUIRED")
        await expect(preparation).rejects.toThrow(/wallet/i);
      else await expect(preparation).rejects.toThrow();
      expect(amounts).toEqual(expectedRequests);
    },
  );

  it("rejects a changed recipient, spender, authorization value or selected network", () => {
    expect(() =>
      makeReview({
        ...raw,
        route_params: { ...raw.route_params, recipient: input.address },
      }),
    ).toThrow();
    expect(() =>
      makeReview(walletQuote({ ...approval, spender: input.address })),
    ).toThrow();
    expect(() =>
      makeReview(walletQuote({ ...approval, value_raw: "9999999999999" })),
    ).toThrow();
    expect(() =>
      reviewDemoSwap(
        "live",
        config,
        raw,
        rawRequest,
        now,
        Date.now(),
        input,
        output,
      ),
    ).toThrow();
  });

  it("expires the displayed quote and signing review together when the permit expires first", async () => {
    const deadline = now + 5;
    const permission = {
      ...permit, suggested_deadline: deadline,
      eip712: { ...permit.eip712, message: { ...permit.eip712.message, deadline } },
    };
    const quote = { ...walletQuote(permission), deployment: config };
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      if (url.endsWith("/system/time")) return Response.json({ timestamp: now });
      expect(url.endsWith("/swap/quote")).toBe(true);
      return Response.json(quote);
    }));
    const clock = vi.spyOn(Date, "now").mockReturnValue(now * 1000);
    try {
      const preview = await getWidgetQuote("sepolia", owner, "session", input, output, 1_000_000n, signal());
      expect(preview.expiresAt).toBe(deadline * 1000);
      expect(preview.review?.expiresAt).toBe(preview.expiresAt);
      clock.mockReturnValue(preview.expiresAt);
      const provider = makeWallet();
      await expect(executeDemoSwap({
        review: preview.review!, owner, bearer: "session", provider, signal: signal(),
        onStep: vi.fn(), onAttempt: vi.fn(),
      })).rejects.toThrow("expired");
      expect(provider.request).not.toHaveBeenCalled();
    } finally {
      clock.mockRestore();
    }
  });

  it("stops before submission if a wallet signature outlives the quote", async () => {
    const provider = makeWallet();
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        expect(url.endsWith("/system/time")).toBe(true);
        const signed = provider.request.mock.calls.some(
          ([p]) => p.method === "eth_signTypedData_v4",
        );
        return Response.json({ timestamp: now + (signed ? 31 : 0) });
      }),
    );
    const onAttempt = vi.fn();
    await expect(
      executeDemoSwap({
        review: makeReview(),
        owner,
        provider,
        bearer: "session",
        signal: signal(),
        onAttempt,
        onStep: vi.fn(),
      }),
    ).rejects.toThrow("expired");
    expect(onAttempt).not.toHaveBeenCalled();
  });

  it.each([
    [409, { error_code: "QUOTE_STALE" }, true],
    [503, { submitted: false }, true],
    [409, { code: "CLOB_CREDENTIAL_REQUIRED" }, true],
    [410, { error_code: "QUOTE_STALE" }, false],
    [502, {}, false],
    [400, {}, false],
    [400, { error_code: "TRANSIENT_SETTLEMENT_FAILURE" }, false],
    [400, { error_code: "INSUFFICIENT_EQUITY" }, true],
  ])(
    "tracks lost responses and releases a definite rejection (status %s)",
    async (status, body, rejectedBeforeSubmission) => {
      vi.stubGlobal(
        "fetch",
        vi.fn(async (url: string) =>
          url.endsWith("/system/time")
            ? Response.json({ timestamp: now })
            : Response.json(body, { status: Number(status) }),
        ),
      );
      const review = makeReview();
      const onAttempt = vi.fn();
      await expect(
        executeDemoSwap({
          review,
          owner,
          bearer: "session",
          signal: signal(),
          provider: makeWallet(),
          onStep: vi.fn(),
          onAttempt,
        }),
      ).rejects.toMatchObject({ rejectedBeforeSubmission });
      expect(onAttempt).toHaveBeenCalledWith(
        expect.objectContaining({ quoteUuid: quoteId, tradeId: null }),
      );
    },
  );

  it("preserves an unknown acknowledgment and recovers only the exact signed swap", async () => {
    let posted = false;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (url.endsWith("/system/time"))
          return Response.json({ timestamp: now });
        if (url.endsWith("/swap")) {
          posted = true;
          throw new Error("Disconnected after submit");
        }
        if (url.includes("/orders?")) {
          expect(
            new URL(url, "http://localhost").searchParams.get("owner_address"),
          ).toBe(owner);
          return Response.json({
            total: 2,
            trades: [{ ...order, trade_id: "other", uuid_int: "123" }, order],
          });
        }
        if (url.includes("/orders/")) return Response.json(order);
        if (url.includes("/fills/")) return Response.json({ items: [fill] });
        throw new Error(url);
      }),
    );
    const onAttempt = vi.fn();
    await expect(
      executeDemoSwap({
        review: makeReview(),
        owner,
        bearer: "session",
        provider: makeWallet(),
        signal: signal(),
        onAttempt,
        onStep: vi.fn(),
      }),
    ).rejects.toThrow("Disconnected");
    expect(posted).toBe(true);
    const attempt = onAttempt.mock.calls[0][0];
    expect(attempt.tradeId).toBeNull();
    expect(
      await readDemoSwapStatus("sepolia", attempt, "session", signal()),
    ).toMatchObject({ tradeId, status: "settled" });
  });

  it("keeps an acknowledged swap unconfirmed when Sera omits the signed route ID", async () => {
    const read = vi.fn(async () => Response.json({ ...order, uuid_int: undefined }));
    vi.stubGlobal("fetch", read);
    await expect(readDemoSwapStatus("sepolia", recorded, "session", signal())).rejects.toThrow("different swap");
    expect(read).toHaveBeenCalledTimes(1);
  });

  it.each(["expired", "canceled", "cancelled", "failed"])("reports a terminal %s swap only after ruling out pending and settled fills", async (status) => {
    const settlement_summary = { ...order.settlement_summary, pending_fill_count: 0, settled_fill_count: 0, latest_tx_hash: null };
    const read = vi.fn(async () => Response.json({ ...order, status, settlement_summary }));
    vi.stubGlobal("fetch", read);
    const outcome = status === "cancelled" ? "canceled" : status;
    expect(await readDemoSwapStatus("sepolia", recorded, "session", signal())).toMatchObject({ status: "failed", outcome });
    settlement_summary.pending_fill_count = 1;
    expect(await readDemoSwapStatus("sepolia", recorded, "session", signal())).toMatchObject({ status: "pending" });
  });

  it("keeps a settled order pending if the fills don't establish the reviewed economics", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) =>
        Response.json(url.includes("/orders/") ? order : { items: [] }),
      ),
    );
    expect(
      await readDemoSwapStatus("sepolia", recorded, "session", signal()),
    ).toMatchObject({ status: "pending" });
  });
});

it("mounts a signed quote, blocks insufficient wallet-funded amounts, and recovers its settlement after a reload", async () => {
  const provider = makeWallet();
  widgetSession.current = {
    getAccessToken: async () => "test-session",
    getWalletProvider: async () => provider,
  };
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("React", React);
  vi.stubGlobal("window", { setTimeout, clearTimeout });
  const storage = new Map<string, string>();
  vi.stubGlobal("sessionStorage", {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
    removeItem: (key: string) => storage.delete(key),
  });
  let settled = false;
  const fetch = vi.fn(async (url: string) => {
    if (url.endsWith("/system/time")) return Response.json({ timestamp: now });
    if (url.endsWith("/swap"))
      return Response.json({ success: true, trade_id: tradeId });
    if (url.includes("/orders/"))
      return Response.json(settled ? order : { ...order, status: "matched" });
    if (url.includes("/fills/")) return Response.json({ items: [fill] });
    throw new Error(url);
  });
  vi.stubGlobal("fetch", fetch);
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const props = {
    network: "sepolia" as const,
    owner,
    review: makeReview(walletQuote(permit)),
    canSign: false,
    walletBalance: 100n,
    hasWalletAccess: false,
    onEnableAccess: vi.fn(),
    onRefresh: vi.fn(),
    onReset: vi.fn(),
    onLockChange: vi.fn(),
  };
  let root: ReactTestRenderer | null = null;
  async function render(next: typeof props) {
    await act(async () => {
      const element = React.createElement(QueryClientProvider, {
        client,
        children: React.createElement(SwapExecution, next),
      });
      if (root) root.update(element);
      else root = create(element);
    });
  }
  const text = () => JSON.stringify(root!.toJSON());
  try {
    await render(props);
    expect(root!.root.findByType("button").props.disabled).toBe(true);
    expect(text()).toContain("Reconnect the wallet");
    await render({ ...props, canSign: true });
    expect(root!.root.findByType("button").props.disabled).toBe(true);
    expect(text()).toContain("wallet balance is below");
    await render({ ...props, canSign: true, walletBalance: 1000000n });
    await act(async () => {
      root!.root.findByType("button").props.onClick();
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(text()).toContain("Swap submitted");
    expect(text()).toContain(tradeId);
    expect(fetch.mock.calls.filter(([url]) => url.includes("/orders/") || url.includes("/fills/"))).toHaveLength(0);
    const enable = root!.root.findAllByType("button").find(button => button.children.includes("Enable status tracking"));
    await act(async () => enable!.props.onClick());
    expect(props.onEnableAccess).toHaveBeenCalledOnce();
    await render({ ...props, canSign: true, hasWalletAccess: true, walletBalance: 1000000n });
    expect(text()).toContain("Swap matched · settling");
    expect([...storage.values()][0]).not.toContain("signature");
    await act(async () => root!.unmount());
    root = null;
    settled = true;
    await render({ ...props, review: null as any, hasWalletAccess: true });
    expect(text()).toContain("Swap settled");
    expect(text()).toContain("0.98");
    expect(
      fetch.mock.calls.filter(([url]) => url.endsWith("/swap")),
    ).toHaveLength(1);
    await act(async () => root!.root.findByType("button").props.onClick());
    expect(props.onReset).toHaveBeenCalledOnce();
    expect(storage.size).toBe(0);
  } finally {
    await act(async () => root?.unmount());
    client.clear();
  }
});
