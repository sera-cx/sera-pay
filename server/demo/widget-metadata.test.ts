import express from "express";
import { once } from "node:events";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { integrationWidgetRouter } from "./integration-widget-routes";

const localFetch = globalThis.fetch;
const upstream = vi.fn<typeof fetch>();
const config = { chain_id: 11155111 };
const registry = {
  tokens: [{ symbol: "USDC", address: "0x" + "11".repeat(20), decimals: 6 }],
};
let server: Server;
let base: string;

beforeAll(async () => {
  server = express().use("/api/integration-demo", integrationWidgetRouter).listen(0, "127.0.0.1");
  await once(server, "listening");
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/integration-demo`;
  vi.stubGlobal("fetch", upstream);
});
afterEach(() => upstream.mockReset());
afterAll(async () => {
  vi.unstubAllGlobals();
  if (server.listening) {
    await new Promise<void>(resolve => {
      server.close(() => resolve());
      server.closeAllConnections();
    });
  }
});

it.each([502, 503, 504])("recovers the public token registry after one upstream %i", async status => {
  upstream.mockResolvedValueOnce(new Response(null, { status })).mockResolvedValueOnce(Response.json(registry));
  const response = await localFetch(base + "/sepolia/tokens");
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual(registry);
  expect(upstream).toHaveBeenCalledTimes(2);
});

it("recovers from a connection reset while reading Sepolia configuration", async () => {
  const cause = Object.assign(new Error("socket reset"), { code: "ECONNRESET" });
  upstream.mockRejectedValueOnce(new TypeError("fetch failed", { cause })).mockResolvedValueOnce(Response.json(config));
  const response = await localFetch(base + "/sepolia/config");
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual(config);
  expect(upstream).toHaveBeenCalledTimes(2);
});

it("recovers from a gateway returning HTML with HTTP 200", async () => {
  upstream.mockResolvedValueOnce(new Response("<html>unavailable</html>")).mockResolvedValueOnce(Response.json(config));
  const response = await localFetch(base + "/sepolia/config");
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual(config);
  expect(upstream).toHaveBeenCalledTimes(2);
});

it("does a fresh read after both a success and an exhausted retry", async () => {
  upstream.mockResolvedValueOnce(Response.json(registry));
  expect((await localFetch(base + "/sepolia/tokens")).status).toBe(200);

  upstream.mockImplementation(async () => new Response(null, { status: 502 }));
  const failure = await localFetch(base + "/sepolia/tokens");
  expect(failure.status).toBe(502);
  expect(await failure.json()).not.toHaveProperty("tokens");
  expect(upstream).toHaveBeenCalledTimes(3);

  const next = { tokens: [{ ...registry.tokens[0], symbol: "USDT" }] };
  upstream.mockResolvedValueOnce(Response.json(next));
  const recovery = await localFetch(base + "/sepolia/tokens");
  expect(recovery.status).toBe(200);
  expect(await recovery.json()).toEqual(next);
  expect(upstream).toHaveBeenCalledTimes(4);
});

it.each([429, 503])("respects the Retry-After of an upstream %i", async status => {
  upstream.mockImplementation(async () => new Response(null, { status, headers: { "Retry-After": "20" } }));
  const response = await localFetch(base + "/sepolia/config");
  expect(response.status).toBe(status);
  expect(response.headers.get("Retry-After")).toBe("20");
  expect(upstream).toHaveBeenCalledTimes(1);
});

it("leaves other public reads on their existing single-attempt path", async () => {
  upstream.mockImplementation(async () => new Response(null, { status: 502 }));
  const response = await localFetch(base + "/sepolia/system/time");
  expect(response.status).toBe(502);
  expect(upstream).toHaveBeenCalledTimes(1);
});

it("rejects a configuration for the wrong chain without requesting it again", async () => {
  upstream.mockResolvedValueOnce(Response.json({ chain_id: 1 }));
  const response = await localFetch(base + "/sepolia/config");
  expect(response.status).toBe(502);
  expect(await response.json()).not.toHaveProperty("chain_id");
  expect(upstream).toHaveBeenCalledTimes(1);
});

it("coalesces overlapping reads only for the same path and network and omits credentials", async () => {
  const gate = Promise.withResolvers<void>();
  upstream.mockImplementation(async (input, init) => {
    await gate.promise;
    const url = new URL(String(input));
    const headers = new Headers(init?.headers);
    expect(headers.has("authorization")).toBe(false);
    expect(headers.has("cookie")).toBe(false);
    if (url.pathname.endsWith("/tokens")) return Response.json(registry);
    return Response.json({ chain_id: url.hostname === "api.sera.cx" ? 1 : 11155111 });
  });

  const paths = ["/sepolia/config", "/sepolia/config", "/live/config", "/sepolia/tokens"];
  let received = 0;
  const allStarted = Promise.withResolvers<void>();
  const countRequests = () => {
    if (++received === paths.length) allStarted.resolve();
  };
  server.on("request", countRequests);
  const responses = Promise.all(paths.map(path => localFetch(base + path, {
    headers: { Authorization: "Bearer test-fixture", Cookie: "session=test-fixture" },
  })));
  try {
    await allStarted.promise;
  } finally {
    gate.resolve();
    server.off("request", countRequests);
  }
  const results = await responses;
  expect(results.map(result => result.status)).toEqual([200, 200, 200, 200]);
  expect(await Promise.all(results.map(result => result.json()))).toEqual([config, config, { chain_id: 1 }, registry]);
  expect(upstream.mock.calls.map(([target]) => String(target)).sort()).toEqual([
    "https://api.sera.cx/api/v1/config",
    "https://api.testnet.sera.cx/api/v1/config",
    "https://api.testnet.sera.cx/api/v1/tokens",
  ]);
});
