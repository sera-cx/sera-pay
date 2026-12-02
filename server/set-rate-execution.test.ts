import { afterEach, describe, expect, it, vi } from "vitest";
import {
  encodeFunctionData,
  erc20Abi,
  keccak256,
  parseTransaction,
  verifyTypedData,
  zeroAddress,
} from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import {
  cancelRateOrder,
  performRateStep,
  planRateStep,
  readRateStatus,
  reviewRateOrder,
  type RateProgress,
} from "../client/src/pages/integrations/set-rate-execution";
import {
  reviewSeraDeposit,
  seraDepositAbi,
} from "../client/src/lib/sera-transaction";

const account = privateKeyToAccount(generatePrivateKey());
const owner = account.address.toLowerCase();
const send = {
  address: "0x1111111111111111111111111111111111111111",
  symbol: "USDC",
  decimals: 6,
  min_trade_amount_raw: "0",
} as const;
const receive = {
  ...send,
  address: "0x2222222222222222222222222222222222222222",
  symbol: "EURC",
} as const;
const contract = "0x3333333333333333333333333333333333333333";
const vault = "0x4444444444444444444444444444444444444444";
const id = crypto.randomUUID();
const orderFields = Object.entries({
  user: "address",
  expiration: "uint48",
  feeBps: "uint48",
  recipient: "address",
  fromToken: "address",
  toToken: "address",
  fromAmount: "uint256",
  toAmount: "uint256",
  initialDepositAmount: "uint256",
  uuid: "uint256",
}).map(([name, type]) => ({ name, type }));
const draft = {
  owner_address: owner,
  from_address: send.address,
  to_address: receive.address,
  order_id: id,
  uuid_int: "123",
  side: "ask" as const,
  order_type: "limit" as const,
  expiration: 2_000_000_000,
  price: "1",
  amount: "1",
};
const preview = {
  ok: true as const,
  side: "ask" as const,
  normalized_amount: "1",
  normalized_price: "1",
  from_token: send.address,
  to_token: receive.address,
  from_amount: "1000000",
  to_amount: "1000000",
  draft,
  eip712_types: { Order: orderFields },
  eip712_order: {
    user: owner,
    expiration: String(draft.expiration),
    feeBps: "0",
    recipient: zeroAddress,
    fromToken: send.address,
    toToken: receive.address,
    fromAmount: "1000000",
    toAmount: "1000000",
    initialDepositAmount: "0",
    uuid: "123",
  },
};
const review = reviewRateOrder("sepolia", owner, preview, send, receive);
const access = {
  network: "sepolia" as const,
  owner,
  bearer: "test-session",
  signal: new AbortController().signal,
};

function fixture(permit = false) {
  const publicState = {
    available: 0n,
    allowance: 0n,
    liquid: 1000000n,
    clock: draft.expiration - 3600,
    zeroFirst: false,
    opaque: false,
    noZero: false,
    unknown: false,
    denied: false, insufficient: false, cancelLimited: false,
    missingFills: false,
    emptyFills: false,
    singleSettledFill: false,
    orderStatus: "pending",
    orderError: null as string | null,
    orderAmounts: { filled_base_amount: "0.5", remaining_amount: "0.5" },
  };
  const posted: any[] = [];
  const records: RateProgress[] = [];
  const config = {
    chain_id: 11155111,
    sera_address: contract,
    vault_address: vault,
    eip712_domain: {
      name: "Sera",
      version: "1",
      chainId: 11155111,
      verifyingContract: contract,
    },
  };
  const signed: any[] = [];
  function envelope(to: string, data: string) {
    return {
      to,
      data,
      type: 2,
      nonce: 0,
      gas: 120000,
      chainId: 11155111,
      value: 0,
      maxFeePerGas: 10,
      maxPriorityFeePerGas: 1,
    };
  }
  const wallet = {
    request: vi.fn(async ({ method, params }: any) => {
      if (method === "wallet_switchEthereumChain") throw new Error("This test wallet cannot switch networks");
      if (method === "eth_chainId") return "0xaa36a7";
      if (method === "eth_accounts") return [owner];
      if (method === "eth_signTypedData_v4") {
        const data = JSON.parse(params[1]);
        expect(data.domain.chainId).toBe(11155111);
        signed.push(data);
        return await account.signTypedData(data);
      }
      if (method === "eth_signTransaction") {
        const tx = params[0];
        return account.signTransaction({
          type: "eip1559",
          chainId: Number(tx.chainId),
          nonce: Number(tx.nonce),
          gas: BigInt(tx.gas),
          maxFeePerGas: BigInt(tx.maxFeePerGas),
          maxPriorityFeePerGas: BigInt(tx.maxPriorityFeePerGas),
          to: tx.to,
          data: tx.data,
          value: 0n,
        });
      }
      throw new Error(method);
    }),
  };
  const fetchMock = vi.fn(async (input: string, init: RequestInit) => {
    const url = new URL(input, "http://local");
    expect(url.pathname.startsWith("/api/integration-demo/sepolia/")).toBe(
      true,
    );
    expect(init.headers).toMatchObject({
      Authorization: "Bearer test-session",
    });
    const path = url.pathname.slice("/api/integration-demo/sepolia".length);
    const body = init.body ? JSON.parse(String(init.body)) : null;
    if (body) posted.push({ path, body });
    if (path === "/config") return Response.json(config);
    if (path === "/system/time")
      return Response.json({ timestamp: publicState.clock });
    if (path === "/balances")
      return Response.json({
        owner,
        chainId: 11155111,
        wallet: { [send.address]: String(publicState.liquid) },
        vault: { [send.address]: String(publicState.available) },
      });
    if (path === "/permit/metadata")
      return Response.json({
        owner: owner,
        token: send.address,
        spender: vault,
        permit_supported: permit,
        current_allowance_raw: String(publicState.allowance),
        domain: {
          name: "USDC",
          version: "2",
          chainId: 11155111,
          verifyingContract: send.address,
        },
        nonce: 2,
      });
    if (path === "/approve") {
      if (
        (publicState.zeroFirst &&
          publicState.allowance > 0n &&
          BigInt(body.amount) > 0n) ||
        (publicState.noZero && body.amount === "0")
      )
        return Response.json(
          publicState.opaque ? {} : { error_code: "APPROVAL_RESET_REQUIRED" },
          { status: 400 },
        );
      expect(body).toMatchObject({
        owner,
        spender: vault,
        token: send.address,
      });
      return Response.json({
        tx: envelope(
          send.address,
          encodeFunctionData({
            abi: erc20Abi,
            functionName: "approve",
            args: [vault, BigInt(body.amount)],
          }),
        ),
      });
    }
    if (path === "/deposit") {
      expect(body.owner).toBe(owner);
      const qty = BigInt(body.amount);
      const data = body.permit_signature
        ? encodeFunctionData({
            abi: seraDepositAbi,
            functionName: "depositFundWithPermit",
            args: [
              send.address,
              account.address,
              qty,
              qty,
              BigInt(body.permit_deadline),
              body.permit_signature,
            ],
          })
        : encodeFunctionData({
            abi: seraDepositAbi,
            functionName: "depositFund",
            args: [send.address, account.address, qty],
          });
      return Response.json({ tx: envelope(contract, data) });
    }
    if (path === "/tx/send") {
      const hash = keccak256(body.raw_tx);
      expect(records.at(-1)?.hash).toBe(hash);
      expect(parseTransaction(body.raw_tx).chainId).toBe(11155111);
      return Response.json({ tx_hash: hash });
    }
    if (path === "/orders") {
      expect(records.at(-1)?.stage).toBe("publish");
      expect(body.order_id).toBe(id);
      expect(
        await verifyTypedData({
          ...signed.at(-1),
          address: account.address,
          signature: body.signature,
        }),
      ).toBe(true);
      if (publicState.insufficient)
        return Response.json({ submitted: false, error_code: "INSUFFICIENT_EQUITY" }, { status: 400 });
      if (publicState.denied)
        return Response.json(
          { submitted: false, code: "CLOB_CREDENTIAL_REQUIRED" },
          { status: 409 },
        );
      return publicState.unknown
        ? new Response(null, { status: 503 })
        : Response.json({ order_id: id });
    }
    if (path === "/orders/" + id)
      return Response.json({
        trade_id: id,
        owner_address: owner,
        order_type: "limit",
        side: "ask",
        uuid_int: "123",
        from_token: send.address,
        to_token: receive.address,
        status: publicState.orderStatus,
        error_code: publicState.orderError,
        ...publicState.orderAmounts,
      });
    if (path === "/fills/" + id) {
      if (publicState.missingFills) return new Response(null, { status: 404 });
      if (publicState.emptyFills) return Response.json({ items: [] });
      const one = {
        maker_order_id: id,
        taker_order_id: "another",
        settlement_economics: { perspective_order_id: id },
      };
      if (publicState.singleSettledFill) return Response.json({ items: [{ ...one, settlement_status: "settled" }] });
      return Response.json({
        items:
          url.searchParams.get("offset") === "0"
            ? Array.from({ length: 100 }, (_, i) => ({
                ...one,
                settlement_status: i ? "settled" : "pending",
              }))
            : [{ ...one, settlement_status: "failed" }],
      });
    }
    if (path === "/orders/cancel") {
      if (publicState.cancelLimited) return new Response(null, { status: 429, headers: { "Retry-After": "30" } });
      expect(body.uuid_int).toBe("123");
      return Response.json({ order_id: id });
    }
    throw new Error("Unexpected " + path);
  });
  vi.stubGlobal("fetch", fetchMock);
  const save = (p: RateProgress | null) => {
    if (p) records.push(p);
    else records.length = 0;
  };
  async function run() {
    const step = await planRateStep(access, review, records.at(-1) ?? null);
    await performRateStep(
      access,
      wallet,
      review,
      records.at(-1) ?? null,
      step,
      save,
      async (fee) => {
        expect(
          BigInt(fee.transaction.gas) * BigInt(fee.transaction.maxFeePerGas),
        ).toBe(1200000n);
        expect(fee.spender).toBe(vault);
        if (fee.kind === "reset") expect(fee.amount).toBe("0 USDC");
        expect(
          wallet.request.mock.calls.filter(
            ([c]) => c.method === "eth_signTransaction",
          ),
        ).toHaveLength(records.filter((r) => r.hash).length);
        return true;
      },
    );
    return step;
  }
  return {
    run,
    save,
    records,
    config,
    posted,
    wallet,
    signed,
    publicState,
    fetchMock,
  };
}
afterEach(() => vi.unstubAllGlobals());
describe("Set Rate CLOB execution", () => {
  it("pins the full typed preview before funding or signing", () => {
    for (const mismatch of [
      { eip712_order: { ...preview.eip712_order, recipient: owner } },
      { eip712_order: { ...preview.eip712_order, feeBps: "1" } },
      { eip712_order: { ...preview.eip712_order, fromAmount: "1000001" } },
      { eip712_types: { Order: orderFields.slice(1) } },
    ])
      expect(() =>
        reviewRateOrder(
          "sepolia",
          owner,
          { ...preview, ...mismatch },
          send,
          receive,
        ),
      ).toThrow("signing preview");
  });
  it("approves and deposits only the shortfall, waits for Sera, then places the same order and tracks all fills", async () => {
    const f = fixture();
    f.publicState.available = 600000n;
    expect((await f.run()).kind).toBe("approve");
    expect(f.posted.find((p) => p.path === "/approve")?.body.amount).toBe(
      "400000",
    );
    expect((await planRateStep(access, review, f.records.at(-1)!)).kind).toBe(
      "waiting",
    );
    f.publicState.allowance = 400000n;
    expect((await f.run()).kind).toBe("deposit");
    expect(f.posted.find((p) => p.path === "/deposit")?.body.amount).toBe(
      "400000",
    );
    expect((await planRateStep(access, review, f.records.at(-1)!)).kind).toBe(
      "waiting",
    );
    f.publicState.available = 1000000n;
    expect((await f.run()).kind).toBe("publish");
    const status = await readRateStatus(access, review);
    expect(status).toMatchObject({
      status: "pending",
      settled: 99,
      pending: 1,
      failed: 1,
      remaining_amount: "0.5",
    });
    await cancelRateOrder(access, f.wallet, review);
    expect(f.signed.map((s) => s.primaryType)).toEqual([
      "Order",
      "CancelOrder",
    ]);
  });
  it.each([
    ["0E-18", "3.000000000000000000", "0", "3"],
    ["1.234567890123456789E-7", "2E+1", "0.0000001234567890123456789", "20"],
  ])("reads CLOB decimal quantities exactly and continues to fills", async (filled, remaining, expectedFilled, expectedRemaining) => {
    const f = fixture();
    f.publicState.orderAmounts = { filled_base_amount: filled, remaining_amount: remaining };
    f.publicState.emptyFills = expectedFilled === "0";
    await expect(readRateStatus(access, review)).resolves.toMatchObject({
      status: "pending", filled_base_amount: expectedFilled, remaining_amount: expectedRemaining,
      settled: f.publicState.emptyFills ? 0 : 99,
    });
  });
  it.each(["", "NaN", "-1", "1e-99999999"])("rejects invalid status quantities before requesting fills (%s)", async value => {
    const f = fixture();
    f.publicState.orderAmounts.remaining_amount = value;
    await expect(readRateStatus(access, review)).rejects.toThrow();
    expect(f.fetchMock.mock.calls).toHaveLength(1);
  });
  it("reports the cancellation retry window without claiming the order was canceled", async () => {
    const f = fixture();
    f.publicState.cancelLimited = true;
    const lowerBound = Date.now() + 30_000;
    const error = await cancelRateOrder(access, f.wallet, review).catch(failure => failure);
    expect(error.message).toContain("Cancellation is temporarily limited");
    expect(error.retryAt).toBeGreaterThanOrEqual(lowerBound);
    expect(f.fetchMock.mock.calls.some(([url]) => url.includes("/balances") || url.includes("/fills/"))).toBe(false);
  });
  it.each(["eth_accounts", "eth_chainId"])("stops order submission if %s changes during signing", async (changed) => {
    const f = fixture();
    f.publicState.available = 1000000n;
    const request = f.wallet.request.getMockImplementation()!;
    f.wallet.request.mockImplementation(async (input) => {
      if (input.method === changed && f.signed.length > 0) return changed === "eth_accounts" ? [] : "0x1";
      return request(input);
    });
    await expect(f.run()).rejects.toThrow("network shown in the review");
    expect(f.signed).toHaveLength(1);
    expect(f.posted).toHaveLength(0);
    expect(f.records).toHaveLength(0);
  });
  it("uses a bounded permit for a token that supports it", async () => {
    const f = fixture(true);
    expect((await f.run()).kind).toBe("permit-deposit");
    expect(f.signed[0]).toMatchObject({
      primaryType: "Permit",
      message: { owner, spender: vault, value: "1000000", nonce: "2" },
    });
    expect(f.posted.map((x) => x.path)).toEqual(["/deposit", "/tx/send"]);
  });
  it("blocks funding changes, expiry and insufficient funds before a wallet request", async () => {
    const f = fixture(),
      step = await planRateStep(access, review, null);
    f.publicState.available = 10n;
    await expect(
      performRateStep(
        access,
        f.wallet,
        review,
        null,
        step,
        f.save,
        async () => true,
      ),
    ).rejects.toThrow("Funding changed");
    f.publicState.liquid = 0n;
    expect((await planRateStep(access, review, null)).kind).toBe(
      "insufficient",
    );
    f.publicState.clock = draft.expiration;
    expect((await planRateStep(access, review, null)).kind).toBe("expired");
    expect(f.wallet.request).not.toHaveBeenCalled();
  });
  it("retains the order ID before an ambiguous submit and never confuses a missing fills page with a missing order", async () => {
    const f = fixture();
    f.publicState.available = 1000000n;
    f.publicState.unknown = true;
    await expect(f.run()).rejects.toThrow();
    expect(f.records[0]).toMatchObject({
      stage: "publish",
      review: { draft: { order_id: id } },
    });
    f.publicState.missingFills = true;
    await expect(readRateStatus(access, review)).rejects.toMatchObject({
      missingOrder: false,
    });
  });
  it("rejects a deposit to the wrong destination or payee", () => {
    const tx = {
      type: 2,
      gas: 100000,
      nonce: 0,
      chainId: 11155111,
      value: 0,
      maxFeePerGas: 10,
      maxPriorityFeePerGas: 1,
      to: contract,
      data: encodeFunctionData({
        abi: seraDepositAbi,
        functionName: "depositFund",
        args: [send.address, account.address, 100n],
      }),
    };
    expect(() =>
      reviewSeraDeposit(
        { ...tx, to: vault },
        "sepolia",
        contract,
        owner,
        send.address,
        100n,
      ),
    ).toThrow();
    expect(() =>
      reviewSeraDeposit(
        tx,
        "sepolia",
        contract,
        receive.address,
        send.address,
        100n,
      ),
    ).toThrow();
    expect(() =>
      reviewSeraDeposit(tx, "sepolia", contract, owner, send.address, 90n),
    ).toThrow();
  });
});

import React from "react";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { SetRateExecution } from "../client/src/pages/integrations/SetRateExecution";
const session = vi.hoisted(() => ({
  getAccessToken: vi.fn(),
  getWalletProvider: vi.fn(),
}));
vi.mock("../client/src/pages/integrations/WidgetSession", () => ({
  useWidgetSession: () => session,
}));

it("places from the review, suppresses double-clicks, and restores status after a reload", async () => {
  const f = fixture();
  f.publicState.available = 1000000n;
  const storage = new Map<string, string>();
  vi.stubGlobal("React", React);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("sessionStorage", {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => {
      storage.set(key, value);
      f.records.push(JSON.parse(value));
    },
    removeItem: (key: string) => storage.delete(key),
  });
  session.getAccessToken.mockResolvedValue("test-session");
  session.getWalletProvider.mockResolvedValue(f.wallet);
  const client = new QueryClient();
  let renderer: ReactTestRenderer;
  const onLockChange = vi.fn(),
    onReset = vi.fn(), onEnableAccess = vi.fn();
  const mount = async (order: typeof preview | null, hasWalletAccess: boolean) => {
    await act(async () => {
      renderer = create(
        React.createElement(
          QueryClientProvider,
          { client },
          React.createElement(SetRateExecution, {
            network: "sepolia",
            owner,
            order,
            hasWalletAccess,
            onEnableAccess,
            send,
            receive,
            onLockChange,
            onReset,
          }),
        ),
      );
    });
  };
  try {
    await mount(preview, false);
    const submit = renderer!.root
      .findAllByType("button")
      .find((b) => b.children.includes("Sign and place order"))!;
    await act(async () => {
      submit.props.onClick();
      submit.props.onClick();
    });
    await vi.waitFor(() =>
      expect(f.posted.filter((p) => p.path === "/orders")).toHaveLength(1),
    );
    expect(f.fetchMock.mock.calls.map(([url]) => new URL(url, "http://local").pathname.split("/sepolia/")[1]))
      .toEqual(["config", "system/time", "system/time", "orders"]);
    expect(JSON.stringify(renderer!.toJSON())).toContain("Order submitted");
    const enable = renderer!.root.findAllByType("button").find(button => button.children.includes("Enable status tracking"));
    await act(async () => enable!.props.onClick());
    expect(onEnableAccess).toHaveBeenCalledOnce();
    const cancel = renderer!.root.findAllByType("button").find(button => button.children.includes("Cancel remaining order"));
    await act(async () => cancel!.props.onClick());
    expect(JSON.stringify(renderer!.toJSON())).toContain("Cancellation requested");
    expect(f.posted.map(action => action.path)).toEqual(["/orders", "/orders/cancel"]);
    expect(f.fetchMock.mock.calls.some(([url]) => url.includes("/balances") || url.includes("/fills/"))).toBe(false);
    await act(async () => renderer!.unmount());
    f.publicState.orderAmounts = { filled_base_amount: "0E-18", remaining_amount: "3.000000000000000000" };
    f.publicState.emptyFills = true;
    await mount(null, true);
    const hasStatusLine = (line: string) => renderer!.root.findAllByType("p").some(el => el.children.join("") === line);
    expect(renderer!.root.findAllByType("strong").some(el => el.children.includes("Open"))).toBe(true);
    expect(hasStatusLine("0 settled fills · 0 settling · 0 failed")).toBe(true);
    expect(renderer!.root.findAllByType("p").some(el => el.children.join("") === "0 filled · 3 remaining (USDC)")).toBe(true);
    await act(async () => renderer!.unmount());
    f.publicState.orderAmounts = { filled_base_amount: "0.5", remaining_amount: "0.5" };
    f.publicState.emptyFills = false;
    await mount(null, true);
    expect(JSON.stringify(renderer!.toJSON())).toContain("Partially filled");
    expect(hasStatusLine("99 settled fills · 1 settling · 1 failed")).toBe(true);
    expect(
      renderer!.root
        .findAllByType("button")
        .some((b) => b.children.includes("Cancel remaining order")),
    ).toBe(true);
    expect(f.signed.map((s) => s.primaryType)).toEqual(["Order", "CancelOrder"]);
    await act(async () => renderer!.unmount());
    f.publicState.singleSettledFill = true;
    await mount(null, true);
    expect(hasStatusLine("1 settled fill · 0 settling · 0 failed")).toBe(true);
  } finally {
    await act(async () => renderer?.unmount());
    client.clear();
  }
});

it.each([
  ["TRANSIENT_SETTLEMENT_FAILURE", "Checking settlement", true],
  ["INVALID_SIGNATURE", "Failed", false],
] as const)("tracks the original order after %s", async (code, label, shouldPoll) => {
  const f = fixture();
  f.publicState.orderStatus = "failed";
  f.publicState.orderError = code;
  f.publicState.emptyFills = true;
  const saved = JSON.stringify({ stage: "publish", review, acknowledged: true });
  vi.stubGlobal("sessionStorage", { getItem: (key: string) => key.endsWith(":recent") ? null : saved });
  vi.stubGlobal("React", React);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  session.getAccessToken.mockResolvedValue("test-session");
  vi.useFakeTimers();
  const client = new QueryClient();
  let renderer: ReactTestRenderer | undefined;
  try {
    await act(async () => {
      renderer = create(React.createElement(QueryClientProvider, { client },
        React.createElement(SetRateExecution, { network: "sepolia", owner, order: null, hasWalletAccess: true })));
    });
    const labels = () => renderer!.root.findAllByType("strong").map(node => node.children.join(""));
    expect(labels()).toContain(label);
    const reads = () => f.fetchMock.mock.calls.filter(([url]) => url.includes("/orders/" + id)).length;
    const initialReads = reads();
    expect(initialReads).toBe(1);
    f.publicState.orderStatus = "settled";
    f.publicState.orderError = null;
    f.publicState.emptyFills = false;
    f.publicState.singleSettledFill = true;
    await act(async () => { await vi.advanceTimersByTimeAsync(15_000); });
    expect(reads()).toBe(initialReads + Number(shouldPoll));
    expect(labels()).toContain(shouldPoll ? "Settled" : "Failed");
    expect(f.signed).toHaveLength(0);
  } finally {
    await act(async () => renderer?.unmount());
    client.clear();
    vi.useRealTimers();
  }
});

it("shows the maximum ETH funding fee and can decline before the first raw signature", async () => {
  const f = fixture();
  vi.stubGlobal("React", React);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("sessionStorage", { getItem: () => null });
  session.getAccessToken.mockResolvedValue("test-session");
  session.getWalletProvider.mockResolvedValue(f.wallet);
  const client = new QueryClient();
  let renderer: ReactTestRenderer;
  try {
    await act(async () => {
      renderer = create(
        React.createElement(
          QueryClientProvider,
          { client },
          React.createElement(SetRateExecution, {
            network: "sepolia",
            owner,
            order: preview,
            send,
            receive,
          }),
        ),
      );
    });
    await act(async () =>
      renderer!.root
        .findAllByType("button")
        .find((b) => b.children.includes("Approve vault allowance"))!
        .props.onClick(),
    );
    expect(JSON.stringify(renderer!.toJSON())).toContain("0.0000000000012");
    expect(JSON.stringify(renderer!.toJSON())).toContain(vault);
    expect(f.wallet.request).not.toHaveBeenCalled();
    await act(async () =>
      renderer!.root
        .findAllByType("button")
        .find((b) => b.children.includes("Back"))!
        .props.onClick(),
    );
    expect(f.wallet.request).not.toHaveBeenCalled();
    expect(f.posted.filter((p) => p.path === "/tx/send")).toHaveLength(0);
  } finally {
    await act(async () => renderer?.unmount());
    client.clear();
  }
});

it("allows the first attempt to be reviewed again after a proven pre-submit rejection, preserving an earlier ambiguous order ID", async () => {
  const f = fixture();
  f.publicState.available = 1000000n;
  f.publicState.insufficient = true;
  await expect(f.run()).rejects.toThrow("Your Sera vault has insufficient available funds");
  expect(f.records).toHaveLength(0);
  f.publicState.insufficient = false;
  f.publicState.denied = true;
  await expect(f.run()).rejects.toThrow("Enable Sera access");
  expect(f.records).toHaveLength(0);
  f.publicState.denied = false;
  f.publicState.unknown = true;
  await expect(f.run()).rejects.toThrow();
  f.publicState.denied = true;
  await expect(f.run()).rejects.toThrow();
  expect(f.records.at(-1)).toMatchObject({
    stage: "publish",
    review: { draft: { order_id: id } },
  });
});

it("preflights a partial allowance, reviews a zero-first reset, waits for visibility, then approves the exact shortfall", async () => {
  const f = fixture();
  f.publicState.allowance = 10n;
  f.publicState.zeroFirst = true;
  expect((await f.run()).kind).toBe("reset");
  expect(f.records.at(-1)?.stage).toBe("reset");
  expect((await planRateStep(access, review, f.records.at(-1)!)).kind).toBe(
    "waiting",
  );
  f.publicState.allowance = 0n;
  expect((await f.run()).kind).toBe("approve");
  expect(
    f.posted.filter((p) => p.path === "/approve").at(-1)?.body.amount,
  ).toBe("1000000");
  expect(f.posted.filter((p) => p.path === "/tx/send")).toHaveLength(2);
  f.publicState.allowance = 1000000n;
  expect((await planRateStep(access, review, f.records.at(-1)!)).kind).toBe(
    "deposit",
  );
});
it("does not require a reset when the token accepts replacement; unsupported reset stays unsigned", async () => {
  const f = fixture();
  f.publicState.allowance = 10n;
  expect((await planRateStep(access, review, null)).kind).toBe("approve");
  expect(
    f.posted.filter((p) => p.path === "/approve").map((p) => p.body.amount),
  ).toEqual(["1000000"]);
  f.publicState.zeroFirst = true;
  f.publicState.noZero = true;
  await expect(planRateStep(access, review, null)).rejects.toThrow(
    "Clear the existing allowance",
  );
  expect(f.wallet.request).not.toHaveBeenCalled();
});

it("does not propose any zero approval on an unrelated or unspecified CLOB rejection", async () => {
  const f = fixture();
  f.publicState.allowance = 10n;
  f.publicState.zeroFirst = true;
  f.publicState.opaque = true;
  await expect(planRateStep(access, review, null)).rejects.toThrow(
    "Check the existing token allowance",
  );
  expect(
    f.posted.filter((p) => p.path === "/approve").map((p) => p.body.amount),
  ).toEqual(["1000000"]);
  expect(f.wallet.request).not.toHaveBeenCalled();
});
