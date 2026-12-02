import express from "express";
import { once } from "node:events";
import { request, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { isDemoAccessAllowed, isFeatureDemoPage, withDemoAccess } from "../shared/demo-access";
import { featureDemoAccess } from "./feature-demo-access";

const features = ["accept", "swap", "transfer", "set-rate"];
const productionHost = "pay.sera.cx";
const publicRoutes = ["/", "/demo", "/pay/signed-link", "/wallet/pay/signed-link", "/accept?payment=legacy"];
const invalidQueries = [
  "", "network=sepolia", "testing", "testing=0", "testing=true",
  "testing=01", "Testing=1", "testing=1&testing=1", "testing=1&testing=0",
];

describe("feature demo access", () => {
  it.each(invalidQueries)("requires one exact testing=1 on a public origin (%s)", query => {
    expect(isDemoAccessAllowed(productionHost, new URLSearchParams(query))).toBe(false);
  });

  it("accepts testing=1 alongside the demo's own fields", () => {
    expect(isDemoAccessAllowed(productionHost, "?network=live&testing=1&amount=2")).toBe(true);
  });

  it.each(["localhost", "127.0.0.1", "[::1]"])("allows direct testing on %s without a query", hostname => {
    expect(isDemoAccessAllowed(hostname, "")).toBe(true);
  });

  it.each(["localhost.example.org", "127.0.0.1.example.org", "notlocalhost"])(
    "treats %s as a remote host", hostname => {
      expect(isDemoAccessAllowed(hostname, "")).toBe(false);
    },
  );

  it.each(features)("classifies the %s demo and keeps its guide public", flow => {
    for (const suffix of ["", "/"]) {
      expect(isFeatureDemoPage("/" + flow + suffix, "")).toBe(true);
      expect(isFeatureDemoPage("/" + flow + "/guide" + suffix, "")).toBe(false);
    }
  });

  it("includes merchant QR details and excludes the public customer and merchant routes", () => {
    expect(isFeatureDemoPage("/accept/requests/aa24e169-1a64-4b17-86be-bb36ecbb3511", "")).toBe(true);
    for (const route of publicRoutes) {
      const url = new URL(route, "https://" + productionHost);
      expect(isFeatureDemoPage(url.pathname, url.searchParams), route).toBe(false);
    }
    expect(isFeatureDemoPage("/swap", "?payment=legacy")).toBe(true);
  });

  it("carries a valid flag once and preserves the destination's fields and fragment", () => {
    const destination = "/accept/guide?network=live#setup";
    const flagged = withDemoAccess(destination, "?testing=1&reference=private");
    const { pathname, searchParams, hash } = new URL(flagged, "https://" + productionHost);
    expect(pathname).toBe("/accept/guide");
    expect(searchParams.getAll("testing")).toEqual(["1"]);
    expect(searchParams.get("network")).toBe("live");
    expect(searchParams.has("reference")).toBe(false);
    expect(hash).toBe("#setup");
    expect(withDemoAccess(flagged, new URLSearchParams("testing=1"))).toBe(flagged);
    expect(withDemoAccess(destination, "testing=0")).toBe(destination);
  });

  it("keeps public checkout URLs and external destinations intact when sharing from a demo", () => {
    for (const target of ["/demo", "/pay/signed-link", "/pay/demo/signed-link", "/accept?payment=legacy", "https://docs.sera.cx/"]) {
      expect(withDemoAccess(target, "testing=1")).toBe(target);
    }
  });
});

describe("feature demo page requests in production", () => {
  let server: Server;
  let port: number;

  beforeAll(async () => {
    vi.stubEnv("NODE_ENV", "production");
    const app = express();
    app.set("trust proxy", 1);
    app.use(featureDemoAccess);
    app.use((_request, response) => response.send("page"));
    server = app.listen(0, "127.0.0.1");
    await once(server, "listening");
    port = (server.address() as AddressInfo).port;
  });

  afterAll(async () => {
    vi.unstubAllEnvs();
    if (server?.listening) await new Promise<void>(resolve => server.close(() => resolve()));
  });

  async function page(path: string, host = productionHost, method = "GET", forwardedHost?: string) {
    const req = request({
      host: "127.0.0.1", port, path, method,
      headers: { Host: host, ...(forwardedHost && { "X-Forwarded-Host": forwardedHost }) },
    });
    const result = once(req, "response");
    req.end();
    const [response] = await result;
    let body = "";
    for await (const chunk of response) body += chunk;
    return { status: response.statusCode, headers: response.headers, body };
  }

  it.each(["GET", "HEAD"])("gates all four pages for %s and prevents caching or indexing", async method => {
    for (const feature of features) {
      for (const [query, expected] of [["", 404], ["?testing=1", 200]] as const) {
        const response = await page("/" + feature + query, productionHost, method);
        expect(response.status).toBe(expected);
        expect(response.headers["cache-control"]).toContain("no-store");
        expect(response.headers["x-robots-tag"]).toContain("noindex");
        if (method === "HEAD") expect(response.body).toBe("");
        if (expected === 404) expect(response.body).not.toBe("page");
      }
    }
  });

  it.each(["localhost:3000", "127.0.0.1:3000", "[::1]:3000"])(
    "permits a local production build on %s with either URL", async host => {
      expect((await page("/swap", host)).status).toBe(200);
      expect((await page("/swap?testing=1", host)).status).toBe(200);
    },
  );

  it("treats the public host as remote even when a forwarded host claims localhost", async () => {
    expect((await page("/swap", productionHost + ":443", "GET", "localhost")).status).toBe(404);
  });

  it("applies the gate to escaped and trailing-slash versions of the same URL", async () => {
    for (const path of ["/%73wap", "/set-rate/", "/%61ccept/requests/abc?network=live"]) {
      expect((await page(path)).status).toBe(404);
    }
  });

  it("keeps articles and existing merchant and customer pages accessible", async () => {
    for (const path of [...features.map(flow => "/" + flow + "/guide"), ...publicRoutes]) {
      const response = await page(path);
      expect(response.status, path).toBe(200);
      expect(response.headers["x-robots-tag"], path).toBeUndefined();
    }
    expect((await page("/accept/requests/aa24e169-1a64-4b17-86be-bb36ecbb3511")).status).toBe(404);
  });

  it("serves signed demo checkouts without a flag and keeps their URLs private", async () => {
    const result = await page("/pay/demo/signed-link");
    expect(result.status).toBe(200);
    expect(result.headers["cache-control"]).toContain("no-store");
    expect(result.headers["x-robots-tag"]).toContain("noindex");
    expect(result.headers["referrer-policy"]).toBe("no-referrer");
  });
});
