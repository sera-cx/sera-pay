import { afterEach, describe, expect, it, vi } from "vitest";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { Router } from "wouter";
import { DemoNavigationProvider } from "../client/src/pages/integrations/DemoNavigation";
import MerchantQrDetail from "../client/src/pages/integrations/MerchantQrDetail";
import { MerchantQrRequests } from "../client/src/pages/integrations/MerchantQrRequests";
import { WidgetNetworkProvider } from "../client/src/pages/integrations/DemoNetwork";
import { signCheckoutPayload } from "./demo/checkout-payload";
import {
  getQrRequest,
  getQrRequests,
  qrRequestStatus,
  type MerchantQrScope,
} from "../client/src/pages/integrations/merchant-qr-api";
import {
  merchantQrRequestPath,
  qrRequestsKey,
  routeQrRequestId,
} from "../client/src/pages/integrations/qr-request-path";
import { merchantPaymentRow } from "../client/src/pages/integrations/payment-history";
import { merchantPaymentSchema } from "../shared/merchant-payment-history";

const owner = "0x" + "a".repeat(40);
const id = "b87a1cfb-e678-4685-a186-432497105931";
const other = "e76ae44a-6d5f-41ce-ad64-9120c074e721";
const scope: MerchantQrScope = {
  network: "sepolia",
  owner,
  getAccessToken: async () => "test-token",
};
const request = {
  id,
  receiverAddress: owner,
  receiveCoin: "USDC",
  amount: null,
  payCoin: null,
  payAmount: null,
  receiveToken: null,
  payToken: null,
  reference: null,
  singleUse: false,
  expiresAt: null,
  status: "open" as const,
  createdAt: "2026-11-27T12:00:00Z",
};
const payment = merchantPaymentSchema.parse({
  id: other,
  qrRequestId: id,
  requested: "3 USDC",
  at: null,
  payer: null,
  reference: null,
  paid: null,
  received: null,
  status: "submitted",
  receiptAvailable: false,
  hash: null,
});
const terms = {
  qrRequestId: id,
  chainId: 11155111,
  receiverAddress: owner,
  receiveCoin: "USDC",
};
const frame = { owner, chainId: 11155111, nextOffset: null };
const signal = () => new AbortController().signal;

afterEach(() => vi.unstubAllGlobals());

describe("merchant QR workspace", () => {
  it("reads generated requests with no attempts, binding the read to the active wallet and network", async () => {
    const fetch = vi.fn(async () =>
      Response.json({ ...frame, requests: [request] }),
    );
    vi.stubGlobal("fetch", fetch);
    const rows = await getQrRequests(scope, 0, signal());
    expect(rows.requests[0]).toMatchObject({
      id,
      amount: null,
      status: "open",
    });
    expect(fetch).toHaveBeenCalledWith(
      `/api/integration-demo/sepolia/qr-requests?owner_address=${owner}&offset=0`,
      expect.objectContaining({
        cache: "no-store",
        headers: { Authorization: "Bearer test-token" },
      }),
    );
    expect(qrRequestsKey("live", owner)).not.toEqual(
      qrRequestsKey("sepolia", owner),
    );
    expect(qrRequestsKey("sepolia", owner)).not.toEqual(
      qrRequestsKey("sepolia", "0x" + "b".repeat(40)),
    );
  });

  it("keeps the signed checkout distinct from the merchant detail link", async () => {
    const segment = signCheckoutPayload(terms);
    vi.stubGlobal("window", { location: { origin: "http://localhost:3000" } });
    vi.stubGlobal("fetch", async () =>
      Response.json({
        ...frame,
        request: {
          ...request,
          checkoutUrl: "https://pay.sera.cx/pay/demo/" + segment,
        },
        payments: [payment],
      }),
    );
    const data = await getQrRequest(scope, id, 0, signal());
    expect(data.checkoutUrl).toBe("http://localhost:3000/pay/demo/" + segment);
    expect(merchantPaymentRow(data.payments[0])).toMatchObject({
      qrRequestId: id,
      status: "Submitted",
    });
    expect(
      merchantPaymentRow({ ...payment, qrRequestId: null }).qrRequestId,
    ).toBeUndefined();
    const page = merchantQrRequestPath(id, "sepolia");
    expect(page).toBe(`/accept/requests/${id}?network=sepolia`);
    expect(routeQrRequestId(page.split("?")[0])).toBe(id);
  });

  it("rejects a wrong account, network, request, reference, or unbound payment before showing a detail", async () => {
    const checkoutUrl = "https://pay.sera.cx/pay/demo/" + signCheckoutPayload(terms);
    for (const change of [
      { owner: "0x" + "c".repeat(40) },
      { chainId: 1 },
      { nextOffset: 0 },
      { request: { ...request, checkoutUrl, id: other } },
      { request: { ...request, checkoutUrl, reference: "Another invoice" } },
      { request: { ...request, checkoutUrl: "https://pay.sera.cx/pay/demo/" + signCheckoutPayload({ ...terms, description: "Missing reference" }) } },
      { payments: [{ ...payment, qrRequestId: null }] },
      {
        request: {
          ...request,
          checkoutUrl:
            "https://pay.sera.cx/pay/demo/" +
            signCheckoutPayload({ ...terms, qrRequestId: other }),
        },
      },
      {
        request: {
          ...request,
          checkoutUrl:
            "https://pay.sera.cx/other/" + signCheckoutPayload(terms),
        },
      },
    ]) {
      vi.stubGlobal("fetch", async () =>
        Response.json({
          ...frame,
          request: { ...request, checkoutUrl },
          payments: [],
          ...change,
        }),
      );
      await expect(getQrRequest(scope, id, 0, signal())).rejects.toThrow();
    }
  });

  it("requires a merchant login and treats a missing or foreign request as unavailable", async () => {
    const fetch = vi.fn(async () => new Response(null, { status: 404 }));
    vi.stubGlobal("fetch", fetch);
    await expect(
      getQrRequest(
        { ...scope, getAccessToken: async () => null },
        id,
        0,
        signal(),
      ),
    ).rejects.toThrow("Sign in");
    await expect(getQrRequest(scope, "invalid", 0, signal())).rejects.toThrow(
      "unavailable",
    );
    expect(fetch).not.toHaveBeenCalled();
    await expect(getQrRequest(scope, id, 0, signal())).rejects.toThrow(
      "unavailable",
    );
    expect(
      qrRequestStatus({ ...request, expiresAt: "2020-01-01T00:00:00Z" }),
    ).toBe("expired");
    expect(
      qrRequestStatus({ ...request, singleUse: true, status: "processing", expiresAt: "2020-01-01T00:00:00Z" }),
    ).toBe("processing");
    expect(
      qrRequestStatus({
        ...request,
        status: "paid",
        expiresAt: "2020-01-01T00:00:00Z",
      }),
    ).toBe("paid");
  });
});

const browserSession = vi.hoisted(() => ({
  ready: true,
  authenticated: true,
  walletAddress: "",
  getAccessToken: async () => "test-token",
  login: vi.fn(),
}));
vi.mock("../client/src/pages/integrations/WidgetSession", () => ({
  useWidgetSession: () => browserSession,
}));

it("shows issued QRs with zero attempts and keeps customer rows scoped to their detail page", () => {
  vi.stubGlobal("React", React);
  const client = new QueryClient();
  const key = qrRequestsKey("sepolia", owner);
  const reference = "Invoice #1042 & tea";
  const issue = {
    ...terms, description: reference, amount: "6", payCoin: "MYRT", payAmount: "24.6",
    receiveToken: { address: "0x" + "1".repeat(40), decimals: 6 },
    payToken: { address: "0x" + "2".repeat(40), decimals: 18 },
  };
  const checkoutUrl = "https://store.example/pay/demo/" + signCheckoutPayload(issue);
  const render = (node: React.ReactNode, search = "") =>
    renderToStaticMarkup(
      React.createElement(Router, {
        ssrPath: "/accept",
        children: React.createElement(QueryClientProvider, {
          client,
          children: React.createElement(WidgetNetworkProvider, {
            value: {
              network: "sepolia",
              preferred: "sepolia",
              selectNetwork: vi.fn(),
            },
            children: React.createElement(DemoNavigationProvider, {
              hostname: search ? "pay.sera.cx" : "localhost", search, children: node,
            }),
          }),
        }),
      }),
    );
  const detail = React.createElement(MerchantQrDetail, { id });
  const record = {
    ...request, reference, amount: issue.amount, payCoin: issue.payCoin, payAmount: issue.payAmount,
    receiveToken: issue.receiveToken, payToken: issue.payToken,
  };
  browserSession.walletAddress = owner;
  browserSession.authenticated = true;
  client.setQueryData([...key, "list", 0], { ...frame, requests: [record] });
  client.setQueryData([...key, "detail", id, 0], {
    ...frame,
    request: {
      ...record,
      checkoutUrl,
      items: [{ name: "Tea", quantity: 2, unitPrice: "3", coin: "USDC" }],
    },
    payments: [],
    checkoutUrl,
  });
  try {
    const list = render(
      React.createElement(MerchantQrRequests, { network: "sepolia" }),
    );
    expect(list).toContain(`href="/accept/requests/${id}?network=sepolia"`);
    expect(list).toContain("Invoice #1042 &amp; tea");
    const testerList = render(React.createElement(MerchantQrRequests, { network: "sepolia" }), "testing=1");
    expect(testerList).toContain(`href="/accept/requests/${id}?network=sepolia&amp;testing=1"`);
    const testerDetail = render(detail, "testing=1");
    expect(testerDetail).toContain('href="/accept?network=sepolia&amp;testing=1#qr-requests"');
    expect(testerDetail).toContain(`href="${checkoutUrl}"`);
    const open = render(detail);
    expect(open).toContain("<dt>Reference</dt><dd>Invoice #1042 &amp; tea</dd>");
    for (const [label, value] of [
      ["I receive", "6 USDC"], ["Customer pays", "≈ 24.6 MYRT"], ["Use", "Reusable"],
      ["Link expiry", "No expiry"], ["Network", "Sepolia testnet"],
    ]) {
      expect(open).toContain(`<dt>${label}</dt><dd>${value}</dd>`);
    }
    for (const [label, value] of [
      ["Request ID", id], ["Receiving wallet", owner], ["Receiving token contract", issue.receiveToken.address],
      ["Receiving token decimals", "6"], ["Payment token contract", issue.payToken.address], ["Payment token decimals", "18"],
    ]) {
      expect(open).toContain(`<dt>${label}</dt><dd><code>${value}</code></dd>`);
    }
    expect(open).toContain("No payments for this request yet");
    expect(open).toContain("Tea");
    expect(open).toContain("Copy payment link");
    expect(open).not.toMatch(/Set expiry|Shorten expiry|Cancel link/);
    expect(open).toContain(checkoutUrl);
    for (const expiresAt of [null, new Date(Date.now() + 3_600_000).toISOString()]) {
      client.setQueryData([...key, "detail", id, 0], {
        ...frame, request: { ...record, singleUse: true, status: "processing", expiresAt, checkoutUrl },
        payments: [], checkoutUrl,
      });
      const reserved = render(detail);
      expect(reserved).toContain("A customer has started checkout.");
      expect(reserved).toContain(expiresAt ? new Date(expiresAt).toLocaleString() : "No expiry");
      expect(reserved).not.toMatch(/Set expiry|Shorten expiry|Cancel link/);
      expect(reserved).not.toContain("Copy payment link");
    }
    client.setQueryData([...key, "detail", id, 0], {
      ...frame,
      request: { ...record, status: "expired", checkoutUrl, items: [] },
      payments: [payment],
      checkoutUrl,
    });
    const closed = render(detail);
    expect(closed).toContain("<dt>Reference</dt><dd>Invoice #1042 &amp; tea</dd>");
    expect(closed).toContain("Submitted");
    expect(closed).toContain("This payment link has expired");
    expect(closed).not.toContain(checkoutUrl);
    browserSession.walletAddress = "0x" + "b".repeat(40);
    expect(render(detail)).not.toContain("Invoice #1042 &amp; tea");
    browserSession.authenticated = false;
    const guest = render(detail);
    expect(guest).toContain("Log in with the store wallet");
    expect(guest).not.toContain("Invoice #1042 &amp; tea");
    browserSession.walletAddress = owner;
    browserSession.authenticated = true;
    const noReferenceUrl = "https://store.example/pay/demo/" + signCheckoutPayload(terms);
    client.setQueryData([...key, "detail", id, 0], {
      ...frame,
      request: { ...request, checkoutUrl: noReferenceUrl, items: [] },
      payments: [],
      checkoutUrl: noReferenceUrl,
    });
    expect(render(detail)).toContain("<dt>Reference</dt><dd>Not provided</dd>");
    const openPairUrl = "https://store.example/pay/demo/" + signCheckoutPayload({ ...terms, payCoin: "USDT" });
    client.setQueryData([...key, "detail", id, 0], {
      ...frame, request: { ...request, payCoin: "USDT", checkoutUrl: openPairUrl, items: [] },
      payments: [], checkoutUrl: openPairUrl,
    });
    const openPair = render(detail);
    expect(openPair).toContain("<dt>I receive</dt><dd>USDC · Amount quoted at checkout</dd>");
    expect(openPair).toContain("<dt>Customer pays</dt><dd>USDT suggested</dd>");
  } finally {
    client.clear();
  }
});
