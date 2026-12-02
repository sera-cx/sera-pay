import { afterEach, describe, expect, it, vi } from "vitest";
import { reviewRateOrder } from "../client/src/pages/integrations/set-rate-execution";
import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { widgetTokenQuery } from "../client/src/pages/integrations/widget-data";
import {
  readWidgetNetwork,
  publicPreviewOwner,
  widgetDemoPath,
  widgetFlows,
  widgetGuidePath,
} from "../shared/integration-widget";
import {
  prepareTransfer,
  getWidgetOrder,
  getWidgetQuote,
  loadWidgetTokens,
  widgetAmount,
  widgetReceiver,
  widgetOrderTerms,
} from "../client/src/pages/integrations/widget-api";

const account = "0x" + "42".repeat(20);
const receiver = "0x" + "88".repeat(20);
const base = {
  address: "0x" + "11".repeat(20),
  symbol: "USDC",
  decimals: 6,
  min_trade_amount_raw: "1000000",
};
const quote = {
  address: "0x" + "22".repeat(20),
  symbol: "EURC",
  decimals: 6,
  min_trade_amount_raw: "1000000",
};
const clock = 1_800_000_000;
const signal = () => new AbortController().signal;
afterEach(() => vi.unstubAllGlobals());

it("shows a failed token preload once and lets the public demo retry", async () => {
  const client = new QueryClient();
  const query = widgetTokenQuery("sepolia");
  let available = false;
  const read = vi.fn(async (url: string) => {
    if (!available) return Response.json({}, { status: 502 });
    return Response.json(url.endsWith("/config") ? { chain_id: 11155111 } : { tokens: [base, quote] });
  });
  vi.stubGlobal("fetch", read);
  await client.prefetchQuery(query);
  const observer = new QueryObserver(client, query);
  const unsubscribe = observer.subscribe(() => {});
  try {
    expect(observer.getCurrentResult().isError).toBe(true);
    expect(read).toHaveBeenCalledTimes(2);
    available = true;
    expect((await observer.refetch()).data).toEqual([base, quote]);
    expect(read.mock.calls.map(([url]) => url)).toEqual([
      "/api/integration-demo/sepolia/config", "/api/integration-demo/sepolia/tokens",
      "/api/integration-demo/sepolia/config", "/api/integration-demo/sepolia/tokens",
    ]);
  } finally {
    unsubscribe();
    client.clear();
  }
});

it("links each demo to its API guide on the selected network", () => {
  for (const flow of widgetFlows) {
    for (const network of ["sepolia", "live"] as const) {
      const priorPreference = network === "sepolia" ? "live" : "sepolia";
      for (const path of [widgetDemoPath(flow, network), widgetGuidePath(flow, network)]) {
        const url = new URL(path, "http://localhost");
        expect(url.pathname).toMatch(new RegExp("^/" + flow + "(?:/guide)?$"));
        expect(readWidgetNetwork(url.searchParams, priorPreference)).toBe(network);
      }
    }
  }
});

it("defaults existing links to Sepolia and rejects ambiguous or unknown networks", () => {
  expect(readWidgetNetwork(new URLSearchParams())).toBe("sepolia");
  expect(readWidgetNetwork(new URLSearchParams("network=live"))).toBe("live");
  expect(readWidgetNetwork(new URLSearchParams(), "live")).toBe("live");
  expect(
    readWidgetNetwork(new URLSearchParams("network=sepolia"), "live"),
  ).toBe("sepolia");
  expect(widgetGuidePath("transfer", "live")).toBe(
    "/transfer/guide?network=live",
  );
  expect(widgetGuidePath("transfer", "sepolia")).toBe("/transfer/guide?network=sepolia");
  for (const search of [
    "network=",
    "network=mainnet",
    "network=live&network=sepolia",
  ]) {
    expect(readWidgetNetwork(new URLSearchParams(search))).toBeNull();
    expect(readWidgetNetwork(new URLSearchParams(search), "live")).toBeNull();
  }
});

describe.each([
  {
    network: "sepolia",
    expectedChainId: 11155111,
  },
  { network: "live", expectedChainId: 1 },
] as const)(
  "$network widget data and requests",
  ({ network, expectedChainId }) => {
    const api = `/api/integration-demo/${network}`;
    it("fails closed on a wrong chain and drops invalid or repeated token entries", async () => {
      let chainId: number = expectedChainId;
      vi.stubGlobal(
        "fetch",
        vi.fn(async (url) => {
          expect(url.startsWith(api)).toBe(true);
          return url.endsWith("/config")
            ? Response.json({ chain_id: chainId })
            : Response.json({
                tokens: [base, quote, base, { ...base, decimals: -1 }],
              });
        }),
      );
      await expect(loadWidgetTokens(network, signal())).resolves.toEqual([
        base,
        quote,
      ]);
      chainId = expectedChainId === 1 ? 11155111 : 1;
      await expect(loadWidgetTokens(network, signal())).rejects.toThrow();
    });

    it("rejects zero, invalid amounts and over-precision", () => {
      expect(() => widgetAmount("0", 6)).toThrow();
      expect(() => widgetAmount("1e3", 6)).toThrow();
      expect(() => widgetAmount("1.2345678", 6)).toThrow();
      expect(() => widgetReceiver("0x" + "0".repeat(40))).toThrow();
    });

    it("builds the exact transfer request and verifies the unsigned result", async () => {
      const { encodeFunctionData, erc20Abi } = await import("viem");
      const body = {
        token: base.address,
        to: receiver,
        from_address: account,
        amount: "1250000",
      };
      const tx = {
        chainId: expectedChainId,
        type: "0x2", nonce: "0x0", gas: "0xc350", maxFeePerGas: "0x100", maxPriorityFeePerGas: "0x1",
        to: base.address,
        value: "0x0",
        data: encodeFunctionData({
          abi: erc20Abi,
          functionName: "transfer",
          args: [receiver as `0x${string}`, 1250000n],
        }),
      };
      const call = vi
        .fn()
        .mockResolvedValueOnce(
          Response.json({ code: "CLOB_CREDENTIAL_REQUIRED" }, { status: 409 }),
        )
        .mockResolvedValueOnce(Response.json({ tx }))
        .mockResolvedValueOnce(
          Response.json({ tx: { ...tx, to: quote.address } }),
        );
      vi.stubGlobal("fetch", call);
      const build = () =>
        prepareTransfer(
          network,
          base,
          "1.25",
          receiver,
          account,
          "session",
          signal(),
        );
      const preview = await build();
      expect(preview.built).toBe(false);
      expect(preview.request).toContain("/api/v1/transfer");
      expect(JSON.parse(call.mock.calls[0][1].body)).toEqual(body);
      expect((await build()).built).toBe(true);
      await expect(build()).rejects.toThrow("differs");

      const runCopiedRequest = new Function("request", "authenticatedOwner", "walletBearer", "fetch",
        "return (async () => {\n" + preview.request + "\nreturn tx; })()");
      const signedInRequest = { params: { network } };
      const requireOwner = vi.fn(() => account);
      const readBearer = vi.fn().mockResolvedValueOnce(null).mockResolvedValue("test-key:test-secret");
      const upstream = vi.fn().mockResolvedValue(Response.json({ tx }));
      const run = (request = signedInRequest) => runCopiedRequest(request, requireOwner, readBearer, upstream);
      await expect(run({ params: { network: network === "live" ? "sepolia" : "live" } })).rejects.toThrow("session network");
      expect(readBearer).not.toHaveBeenCalled();
      await expect(run()).rejects.toThrow("wallet access");
      expect(upstream).not.toHaveBeenCalled();
      await expect(run()).resolves.toEqual(tx);
      expect(requireOwner).toHaveBeenCalledWith(signedInRequest, account);
      expect(readBearer).toHaveBeenCalledWith(signedInRequest, network, account);
      const [url, options] = upstream.mock.calls[0];
      expect(url).toBe((network === "live" ? "https://api.sera.cx" : "https://api.testnet.sera.cx") + "/api/v1/transfer");
      expect(options.headers.Authorization).toBe("Bearer test-key:test-secret");
      expect(JSON.parse(options.body)).toEqual(body);
    });
    it("uses the authenticated quote endpoint and rejects changed token, recipient or amounts", async () => {
      let returnedRecipient = account;
      const call = vi.fn(async (url, options) => {
        if (url.endsWith("/system/time"))
          return Response.json({ timestamp: clock });
        expect(url).toBe(api + "/swap/quote");
        expect(options.credentials).toBe("same-origin");
        expect(JSON.parse(options.body)).toMatchObject({
          from_amount: "1000000",
          owner_address: account,
          recipient: account,
          gas_mode: "receive_less",
        });
        return Response.json({
          expires_at: clock + 30,
          route_params: {
            taker: account,
            recipient: returnedRecipient,
            inputToken: base.address,
            outputToken: quote.address,
            maxInputAmount: "1000000",
            minOutputAmount: "990000",
          },
        });
      });
      vi.stubGlobal("fetch", call);
      const requestedAt = Date.now();
      const preview = await getWidgetQuote(network, account, "test-session", base, quote, 1_000_000n, signal());
      expect(preview.minimum).toBe("990000");
      expect(preview.expiresAt).toBeGreaterThanOrEqual(requestedAt + 30_000);
      expect(preview.expiresAt).toBeLessThanOrEqual(Date.now() + 30_000);
      returnedRecipient = receiver;
      await expect(
        getWidgetQuote(
          network,
          account,
          "test-session",
          base,
          quote,
          1_000_000n,
          signal(),
        ),
      ).rejects.toThrow("could not be displayed");
      await expect(
        getWidgetQuote(
          network,
          account,
          "test-session",
          base,
          base,
          1_000_000n,
          signal(),
        ),
      ).rejects.toThrow("different tokens");
    });

    it("validates public estimates and never turns one into an executable wallet review", async () => {
      let recipient = publicPreviewOwner as string;
      const call = vi.fn(async (url: string, options: RequestInit) => {
        if (url.endsWith("/system/time")) return Response.json({ timestamp: clock });
        expect(url.endsWith("/preview/swap")).toBe(true);
        expect(options.credentials).toBe("omit");
        expect(new Headers(options.headers).has("Authorization")).toBe(false);
        expect(JSON.parse(String(options.body))).toMatchObject({ owner_address: publicPreviewOwner, recipient: publicPreviewOwner });
        return Response.json({
          expires_at: clock + 25, reviewToken: "ignored-on-every-public-preview",
          route_params: { taker: publicPreviewOwner, recipient, inputToken: base.address, outputToken: quote.address,
            maxInputAmount: "1000000", minOutputAmount: "990000" },
        });
      });
      vi.stubGlobal("fetch", call);
      const preview = () => getWidgetQuote(network, null, undefined, base, quote, 1000000n, signal());
      await expect(preview()).resolves.toMatchObject({ review: null, minimum: "990000" });
      recipient = receiver;
      await expect(preview()).rejects.toThrow("could not be displayed");
      call.mockClear();
      await expect(getWidgetQuote(network, account, undefined, base, quote, 1000000n, signal())).rejects.toThrow("session expired");
      expect(call).not.toHaveBeenCalled();
    });

    it("derives both order directions while keeping the canonical market and rejecting unsafe amounts", async () => {
      let exceedBudget = false;
      const call = vi.fn(async (url, options) => {
        if (url.endsWith("/markets"))
          return Response.json({
            markets: [
              {
                base_address: base.address,
                quote_address: quote.address,
                ...(network === "live"
                  ? { quantity_precision: 6, tick_precision: 6 }
                  : { amount_step: "0.000001", price_step: "0.000001" }),
              },
            ],
          });
        if (url.endsWith("/health")) return Response.json({ executor_id: 4 });
        if (url.endsWith("/system/time"))
          return Response.json({ timestamp: clock });
        expect(url).toBe(api + "/orders/preview");
        const body = JSON.parse(options.body);
        const bid = body.side === "bid";
        expect(body).toMatchObject({
          amount: "100",
          price: "0.92",
          owner_address: account,
          from_address: base.address,
          to_address: quote.address,
        });
        return Response.json({
          ok: true,
          side: body.side,
          normalized_amount: "100",
          normalized_price: "0.92",
          from_token: bid ? quote.address : base.address,
          to_token: bid ? base.address : quote.address,
          from_amount: exceedBudget
            ? "92000001"
            : bid
              ? "92000000"
              : "100000000",
          to_amount: bid ? "100000000" : "92000000",
        });
      });
      vi.stubGlobal("fetch", call);
      await expect(
        getWidgetOrder(
          network,
          account,
          "test-session",
          quote,
          base,
          "92",
          "100",
          signal(),
        ),
      ).resolves.toMatchObject({ from_token: quote.address });
      await expect(
        getWidgetOrder(
          network,
          account,
          "test-session",
          base,
          quote,
          "100",
          "92",
          signal(),
        ),
      ).resolves.toMatchObject({ from_token: base.address, side: "ask" });
      expect(
        call.mock.calls.filter(([url]) => url.endsWith("/orders/preview")),
      ).toHaveLength(2);
      exceedBudget = true;
      await expect(
        getWidgetOrder(
          network,
          account,
          "test-session",
          quote,
          base,
          "92",
          "100",
          signal(),
        ),
      ).rejects.toThrow("could not be displayed");
    });
  },
);

it("uses the documented exact Mainnet Order only when canonical preview returns 405", async () => {
  const contract = "0xb5c50c5d5f038404f85970b7f5b7259c4ac0e198";
  const vault = "0xc7d4fd2638e6630c8c61329878676b88a8a24d43";
  let reportedContract = contract, quoteDecimals = 18, status = 405;
  const currency = { ...quote, decimals: 18 };
  const call = vi.fn(async (url: string) => {
    if (url.endsWith("/markets")) return Response.json({ markets: [{
      base_address: base.address, quote_address: quote.address, quantity_precision: 0, tick_precision: 2,
      base_decimals: 6, quote_decimals: quoteDecimals, min_ask_amount_raw: "1", min_bid_quote_amount_raw: "1",
    }] });
    if (url.endsWith("/health")) return Response.json({ executor_id: 0, relayer_executor_id: 0, signature_ready: true, status: "healthy" });
    if (url.endsWith("/config")) return Response.json({ chain_id: 1, sera_address: contract, vault_address: vault,
      eip712_domain: { name: "Sera", version: "1", chainId: 1, verifyingContract: reportedContract } });
    if (url.endsWith("/system/time")) return Response.json({ timestamp: clock });
    if (url.endsWith("/orders/preview") || url.endsWith("/preview/order")) return Response.json({}, { status });
    throw new Error("Unexpected request " + url);
  });
  vi.stubGlobal("fetch", call);
  const preview = (amount: string, target: string, wallet: string | null, bid = false, network: "sepolia" | "live" = "live") =>
    getWidgetOrder(network, wallet, wallet ? "test-session" : undefined, bid ? currency : base, bid ? base : currency, amount, target, signal());
  await expect(preview("3.1", "1", null)).rejects.toThrow("increments of 1 USDC");
  await expect(preview("3", "1", null)).rejects.toThrow("exact price");
  const guest = await preview("2", "1", null);
  expect(guest).toMatchObject({ from_amount: "2000000", to_amount: "1000000000000000000", normalized_price: "0.5" });
  expect(guest).not.toHaveProperty("eip712_order");
  for (const bid of [true, false]) {
    const order = await preview(bid ? "1" : "2", bid ? "2" : "1", account, bid);
    const from = bid ? currency : base, to = bid ? base : currency;
    const review = reviewRateOrder("live", account, order, from, to);
    expect(review).toMatchObject({ spend: bid ? "1000000000000000000" : "2000000", target: bid ? "2000000" : "1000000000000000000" });
    expect(order.eip712_order).toMatchObject({ uuid: order.draft.uuid_int, user: account, feeBps: "0", initialDepositAmount: "0",
      recipient: "0x" + "0".repeat(40), fromToken: from.address, toToken: to.address });
  }
  // Both connected previews reused the public capability result and rechecked the deployment.
  expect(call.mock.calls.filter(([url]) => url.includes("live/orders/preview"))).toHaveLength(0);
  expect(call.mock.calls.filter(([url]) => url.endsWith("/config")).length).toBeGreaterThanOrEqual(3);
  await expect(preview("2", "1", account, false, "sepolia")).rejects.toThrow("order previews are unavailable");
  quoteDecimals = 6;
  await expect(preview("2", "1", account)).rejects.toThrow("token registry");
  quoteDecimals = 18;
  reportedContract = receiver;
  await expect(preview("2", "1", account)).rejects.toThrow();
  for (const failure of [401, 429, 502]) {
    status = failure;
    const before = call.mock.calls.filter(([url]) => url.endsWith("/config")).length;
    await expect(preview("2", "1", account)).rejects.toThrow();
    expect(call.mock.calls.filter(([url]) => url.endsWith("/config"))).toHaveLength(before);
  }
  expect(call.mock.calls.some(([url]) => url.endsWith("/orders"))).toBe(false);
});

it("uses exact market increments without increasing spend or reducing the target", () => {
  const market = {
    base_address: base.address,
    quote_address: quote.address,
    amount_step: "0.01",
    price_step: "0.01",
  };
  expect(widgetOrderTerms(market, base, quote, "3", "1")).toMatchObject({
    side: "ask",
    amount: "3",
    price: "0.34",
  });
  expect(widgetOrderTerms(market, quote, base, "1", "3")).toMatchObject({
    side: "bid",
    amount: "3",
    price: "0.33",
  });
  expect(() => widgetOrderTerms(market, base, quote, "3.001", "1")).toThrow(
    "increments of 0.01",
  );
  expect(() => widgetOrderTerms(market, quote, base, "0.000001", "3")).toThrow(
    "smallest price increment",
  );
});
