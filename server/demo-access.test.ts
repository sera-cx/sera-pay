import express from "express";
import { once } from "node:events";
import { request, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { featureDemoPages } from "./feature-demo-pages";

const features = ["accept", "swap", "transfer", "set-rate"];
const productionHost = "pay.sera.cx";
const qr = "/accept/requests/aa24e169-1a64-4b17-86be-bb36ecbb3511";

describe("public demo page requests", () => {
  let server: Server;
  let port: number;

  beforeAll(async () => {
    const app = express();
    app.set("trust proxy", 1);
    app.use(featureDemoPages);
    app.use((_request, response) => response.send("page"));
    server = app.listen(0, "127.0.0.1");
    await once(server, "listening");
    port = (server.address() as AddressInfo).port;
  });

  afterAll(async () => {
    if (server?.listening) await new Promise<void>(resolve => server.close(() => resolve()));
  });

  async function page(path: string, method = "GET", host = productionHost) {
    const req = request({ host: "127.0.0.1", port, path, method, headers: { Host: host } });
    const result = once(req, "response");
    req.end();
    const [response] = await result;
    let body = "";
    for await (const chunk of response) body += chunk;
    return { status: response.statusCode, headers: response.headers, body };
  }

  it.each(["GET", "HEAD"])("opens all feature pages and guides without a testing parameter (%s)", async method => {
    for (const flow of features) {
      for (const suffix of ["", "/?network=sepolia", "/guide"]) {
        const path = "/" + flow + suffix;
        const response = await page(path, method);
        expect(response.status, path).toBe(200);
        expect(response.headers["x-robots-tag"], path).toBeUndefined();
        if (method === "HEAD") expect(response.body).toBe("");
      }
    }
  });

  it.each(["/demo", "/demo/"])("points the old merchant entry %s to Accept on local and public hosts", async path => {
    for (const host of [productionHost, "localhost:3000"]) {
      for (const method of ["GET", "HEAD"]) {
        const response = await page(path, method, host);
        expect(response.status).toBe(302);
        expect(response.headers.location).toBe("/accept");
        expect(response.headers["cache-control"]).toContain("no-store");
      }
    }
  });

  it.each(["/demo", "/accept", "/swap", "/transfer/guide", qr])(
    "cleans old bookmarked testing flags and preserves every other query value on %s", async path => {
      const response = await page(path + "?network=live&testing=1&reference=INV%2F22&testing=0&tag=a&tag=b");
      expect(response.status).toBe(302);
      const clean = new URL(response.headers.location!, "https://" + productionHost);
      expect(clean.pathname).toBe(path === "/demo" ? "/accept" : path);
      expect([...clean.searchParams]).toEqual([["network", "live"], ["reference", "INV/22"], ["tag", "a"], ["tag", "b"]]);
      expect((await page(clean.pathname + clean.search)).status).toBe(200);
    },
  );

  it.each(["?addr=merchant&chainId=1", "?privy_oauth_state=state&privy_oauth_code=code"])(
    "forwards old homepage merchant returns directly to Accept while preserving %s", async query => {
      const response = await page("/" + query);
      expect(response.status).toBe(302);
      expect(response.headers.location).toBe("/accept" + query);
      expect(response.headers["cache-control"]).toContain("no-store");
      expect(response.headers["referrer-policy"]).toBe("no-referrer");
    },
  );

  it.each(["/", "/pay/signed-link?testing=1", "/wallet/pay/signed-link", "/settings", "/demo-extra", "/demo/other"])(
    "leaves unrelated routes alone (%s)", async path => {
      const response = await page(path);
      expect(response.status).toBe(200);
      expect(response.headers.location).toBeUndefined();
    },
  );

  it.each([qr, "/pay/demo/signed-link", "/pay/demo/receipt/tx", "/pay/demo/history/wallet", "/accept?payment=legacy"])(
    "keeps customer and merchant detail routes private while allowing the app to handle %s", async path => {
      const response = await page(path);
      expect(response.status).toBe(200);
      expect(response.headers["cache-control"]).toContain("private, no-store");
      expect(response.headers["x-robots-tag"]).toBe("noindex, nofollow");
      expect(response.headers["referrer-policy"]).toBe("no-referrer");
    },
  );

  it("never redirects a POST", async () => {
    const response = await page("/demo?testing=1", "POST");
    expect(response.status).toBe(200);
    expect(response.headers.location).toBeUndefined();
  });
});
