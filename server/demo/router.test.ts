import express from "express";
import { encodeFunctionData, erc20Abi, keccak256, parseAbi, type Hex } from "viem";
import {
  generatePrivateKey as generateWalletKey,
  privateKeyToAccount,
} from "viem/accounts";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ENV } from "./_core/env";
import {
  createMerchant,
  getMerchantByWallet,
  getPaymentIntentById,
  getTransactionById,
  updateMerchant,
} from "./db";
import { verifyCheckoutPayload } from "./checkout-payload";
import { integrationDemoRouter } from "./router";
import { readWalletClobSession, setWalletClobSession } from "./clob-wallet-session";


let clientSequence = 0;
async function startWidgetRoutes() {
  const account = privateKeyToAccount(generateWalletKey());
  const owner = account.address.toLowerCase();
  const anotherWallet = "0x" + "32".repeat(20);
  const baseCoin = "0x" + "11".repeat(20);
  const quoteCoin = "0x" + "22".repeat(20);
  const subject = "did:privy:" + crypto.randomUUID();
  const { privateKey, publicKey } = await generateKeyPair("ES256", {
    extractable: true,
  });
  const saved = {
    seraEnableTestnet: ENV.seraEnableTestnet,
    privyAppId: ENV.privyAppId,
    privyClientId: ENV.privyClientId,
    privyAppSecret: ENV.privyAppSecret,
    privyJwks: ENV.privyJwks,
    privyJwtIssuer: ENV.privyJwtIssuer,
  };
  Object.assign(ENV, {
    privyAppId: "local-test",
    privyClientId: "",
    privyAppSecret: "local-test",
    privyJwks: JSON.stringify({ keys: [await exportJWK(publicKey)] }),
    privyJwtIssuer: "privy.io",
  });
  const token = await new SignJWT({ sid: "synthetic-session" })
    .setIssuer("privy.io")
    .setAudience("local-test")
    .setSubject(subject)
    .setProtectedHeader({ alg: "ES256" })
    .setExpirationTime("5m")
    .sign(privateKey);
  const config = {
    chain_id: 11155111, sera_address: "0x" + "aa".repeat(20), vault_address: anotherWallet,
    sor_address: "0x" + "bb".repeat(20),
    eip712_domain: { name: "Sera", version: "1", chainId: 11155111, verifyingContract: "0x" + "aa".repeat(20) },
  };
  const request = {
    from_token: baseCoin,
    to_token: quoteCoin,
    owner_address: owner,
    recipient: owner,
    from_amount: "1000000",
    expiration: Math.floor(Date.now() / 1000) + 300,
    gas_mode: "receive_less",
  };
  const localFetch = globalThis.fetch;
  const quoteId = crypto.randomUUID();
  const upstream = vi.fn(async (url: string, _init: RequestInit) => {
    if (url === "https://api.sera.cx/api/v1/config") return Response.json({ ...config, chain_id: 1, eip712_domain: { ...config.eip712_domain, chainId: 1 } });
    if (url.endsWith("/config")) return Response.json(config);
    if (url.endsWith("/tokens")) return Response.json({ tokens: [
      { symbol: "USDC", address: baseCoin, decimals: 6 },
      { symbol: "XSGD", address: quoteCoin, decimals: 18 },
    ] });
    if (url.endsWith("/api-keys/verify")) return Response.json({ valid: true, owner_address: owner });
    if (url.endsWith("/swap/quote")) return Response.json({
      uuid: quoteId, expires_at: request.expiration - 200,
      route_params: { taker: owner, recipient: owner, inputToken: baseCoin, outputToken: quoteCoin,
        maxInputAmount: request.from_amount, minOutputAmount: "880000", initialDepositAmount: "0",
        uuid: "1234", deadline: request.expiration },
      fee_breakdown: { gas_cost_usd: "0", gas_cost_from_token: "0" },
    });
    return Response.json({ ok: true });
  });
  const privy = {
    profile: { id: subject, linked_accounts: [{ type: "wallet", chain_type: "ethereum", address: owner }] },
    status: 200,
  };
  vi.stubGlobal("fetch", (url: string, init: RequestInit) =>
    url.startsWith("https://api.privy.io/")
      ? Promise.resolve(Response.json(privy.profile, { status: privy.status }))
      : upstream(url, init),
  );
  const app = express();
  // The router's limiter is shared across fixtures. Give each independent
  // client its own test address, keeping the normal per-client limit active.
  Object.defineProperty(app.request, "ip", { value: `192.0.2.${++clientSequence}` });
  app.use("/widget", express.json(), integrationDemoRouter);
  const server = app.listen(0, "127.0.0.1");
  async function close() {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    Object.assign(ENV, saved);
  }
  try {
    await new Promise<void>((resolve, reject) =>
      server.once("listening", resolve).once("error", reject),
    );
    const port = (server.address() as { port: number }).port;
    const endpoint = `http://127.0.0.1:${port}/widget`;
    const browser = { cookie: "" };
    const post = (path: string, body: object, bearer?: string) =>
      localFetch(endpoint + path, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...(browser.cookie ? { Cookie: browser.cookie } : {}),
          ...(bearer ? { Authorization: `Bearer ${bearer}` } : {}),
        },
        body: JSON.stringify(body),
      });
    const getBalances = (wallet: string, bearer?: string) =>
      localFetch(endpoint + "/sepolia/balances?owner_address=" + wallet, {
        headers: { ...(bearer && { Authorization: "Bearer " + bearer }), ...(browser.cookie && { Cookie: browser.cookie }) },
      });
    const order = {
      owner_address: owner,
      from_address: baseCoin,
      to_address: quoteCoin,
      side: "bid",
      amount: "100",
      price: "0.92",
      order_type: "limit",
      order_id: crypto.randomUUID(),
      uuid_int: "123456789",
      expiration: 1_800_003_600,
    };
    const transfer = {
      token: baseCoin,
      to: anotherWallet,
      amount: "1000000",
      from_address: owner,
    };
    vi.stubEnv(
      "SERA_CONFIG_ENCRYPTION_KEY",
      "unit-test-transfer-credential-encryption-32-bytes",
    );
    ENV.seraEnableTestnet = true;
    const sessionPath = "/sepolia/wallet-session";
    const sessionInput = { owner, action: "create", timestamp: Math.floor(Date.now() / 1000), signature: "0x1234" };
    const openWalletSession = async () => {
      upstream.mockResolvedValueOnce(Response.json({ api_key: "owner-key", api_secret: "browser-secret", duration_seconds: 120 }));
      const issued = await post(sessionPath, sessionInput, token);
      expect(issued.status).toBe(201);
      browser.cookie = issued.headers.get("set-cookie")!.split(";")[0];
      return issued;
    };
    return {
      account, owner, anotherWallet, baseCoin, quoteCoin, config, request, order, transfer, quoteId, upstream,
      token, localFetch, endpoint, browser, privy, post, getBalances, sessionPath, sessionInput,
      openWalletSession, close,
    };
  } catch (error) {
    await close();
    throw error;
  }
}

describe("integration widget routes", () => {
  let routes: Awaited<ReturnType<typeof startWidgetRoutes>>;
  beforeEach(async () => {
    routes = await startWidgetRoutes();
    return routes.close;
  });

  it("prices each edited side only against the customer's forward book on each network", async () => {
    const { post, upstream, baseCoin, quoteCoin } = routes;
    const fallback = upstream.getMockImplementation()!;
    const now = Math.floor(Date.now() / 1000);
    const quoteInputs: Array<{ from_token: string; to_token: string; gas_mode: string; from_amount: string }> = [];
    upstream.mockImplementation(async (url, init) => {
      if (url.endsWith("/system/time")) return Response.json({ timestamp: now });
      if (!url.endsWith("/swap/quote")) return fallback(url, init);
      const input = JSON.parse(String(init.body));
      quoteInputs.push(input);
      if (input.from_token !== baseCoin)
        return Response.json({ detail: { code: "no_liquidity", message: "No liquidity" } }, { status: 400 });
      const units = BigInt(input.from_amount);
      const cost = input.gas_mode === "pay_more" ? units + 100000n : units;
      const output = units * 10n ** 12n;
      return Response.json({
        uuid: crypto.randomUUID(), expires_at: now + 90,
        route_params: { taker: input.owner_address, recipient: input.recipient, inputToken: input.from_token,
          outputToken: input.to_token, maxInputAmount: cost.toString(), minOutputAmount: output.toString(),
          initialDepositAmount: "0", uuid: "12345", deadline: input.expiration },
        fee_breakdown: { gas_cost_usd: "0.1", gas_cost_from_token: "0.1" },
      });
    });
    for (const chainId of [11155111, 1]) {
      for (const side of ["pay", "receive"]) {
        quoteInputs.length = 0;
        const request = { chainId, side, amount: "100", payCoin: "XSGD", receiveCoin: "USDC" };
        const unavailable = await post("/payment/estimate", request);
        expect(unavailable.status).toBe(409);
        expect(await unavailable.json()).toMatchObject({ errorCode: "no_liquidity" });
        expect(quoteInputs.every(q => q.from_token === quoteCoin && q.to_token === baseCoin)).toBe(true);
        quoteInputs.length = 0;
        const available = await post("/payment/estimate", { ...request, payCoin: "USDC", receiveCoin: "XSGD" });
        const result = await available.json();
        expect(available.status, JSON.stringify(result)).toBe(200);
        expect(result).toEqual({ payAmount: "100", receiveAmount: "100", maximumPayAmount: side === "pay" ? "100" : "100.1" });
        expect(quoteInputs.at(-1)).toMatchObject({ from_amount: "100000000", from_token: baseCoin,
          to_token: quoteCoin, gas_mode: side === "pay" ? "receive_less" : "pay_more" });
      }
    }
    expect((await post("/payment/estimate", { chainId: 1, side: "pay", amount: "", payCoin: "USDC", receiveCoin: "XSGD" })).status).toBe(400);
  });

  it("persists wallet-owned merchant branding and exposes only saved public fields", async () => {
    const { owner, anotherWallet, token, localFetch, endpoint } = routes;
    const branding = (wallet: string, bearer?: string, fields?: object) =>
      localFetch(endpoint + "/merchant/branding/" + wallet, {
        method: fields ? "PUT" : "GET",
        headers: { ...(bearer && { Authorization: "Bearer " + bearer }), "Content-Type": "application/json" },
        ...(fields && { body: JSON.stringify(fields) }),
      });
    const initial = { walletAddress: owner, name: "My Store", nameIsCustom: false, logoData: null,
      qrMode: "standard", qrStyle: "rounded", qrFgColor: "#000000", qrBgColor: "#ffffff" };
    expect((await branding(owner)).status).toBe(401);
    expect((await branding(owner, undefined, { name: "Changed" })).status).toBe(401);
    expect((await branding(anotherWallet, token)).status).toBe(403);
    expect((await branding(anotherWallet, token, { name: "Changed" })).status).toBe(403);
    expect(await (await branding(owner, token)).json()).toEqual(initial);
    expect(await getMerchantByWallet(owner)).toBeUndefined();

    const logoData = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl3jKcAAAAASUVORK5CYII=";
    const fields = { name: "Kelana Bakery", qrMode: "advanced", qrStyle: "dots", qrFgColor: "#003300",
      qrBgColor: "#fffefa", logoData };
    const saved = await branding(owner, token, fields);
    expect(saved.status).toBe(200);
    expect(await saved.json()).toEqual({ ...initial, ...fields, nameIsCustom: true });
    expect(await getMerchantByWallet(owner)).toMatchObject(fields);
    expect(await getMerchantByWallet(anotherWallet)).toBeUndefined();
    expect(await (await branding(owner, token)).json()).toEqual({ ...initial, ...fields, nameIsCustom: true });
    const visible = await localFetch(endpoint + "/merchant/public/" + owner);
    expect(visible.headers.get("cache-control")).toContain("no-cache");
    expect(await visible.json()).toMatchObject(fields);

    for (const invalid of [{ name: "x".repeat(121) }, { logoData: "data:image/png;base64,ZmFrZQ==" },
      { qrFgColor: "white" }, { qrBgColor: 5 }, { qrStyle: "other" }, { qrMode: "other" },
      { receiverAddress: anotherWallet }, { webhookSecret: "ignored" }]) {
      expect((await branding(owner, token, invalid)).status).toBe(400);
    }
    expect(await getMerchantByWallet(owner)).toMatchObject(fields);
    const existing = await getMerchantByWallet(owner);
    await updateMerchant(existing!.id, { qrFgColor: "#123", qrBgColor: "#CAFEBEAF", qrStyle: "classy" });
    expect(await (await branding(owner, token)).json()).toMatchObject({
      qrFgColor: "#112233", qrBgColor: "#CAFEBEAF", qrStyle: "classy-rounded",
    });
    const reset = await branding(owner, token, { name: " ", logoData: null,
      qrStyle: fields.qrStyle, qrFgColor: fields.qrFgColor, qrBgColor: fields.qrBgColor });
    expect(await reset.json()).toEqual({ ...initial, ...fields, name: "My Store", nameIsCustom: false, logoData: null });
    expect(await (await branding(owner, token)).json()).toMatchObject({ name: "My Store", logoData: null, qrMode: "advanced" });
  });

  it("reports unavailable profile storage when the configured database cannot be used", async () => {
    vi.stubEnv("DATABASE_URL", "invalid-database-url");
    const { owner, token, endpoint, localFetch } = routes;
    const path = endpoint + "/merchant/branding/" + owner;
    expect((await localFetch(path)).status).toBe(401);
    const read = await localFetch(path, { headers: { Authorization: "Bearer " + token } });
    expect(read.status).toBe(503);
    expect(await read.json()).toMatchObject({ errorCode: "DEMO_STORAGE_UNAVAILABLE" });
    const response = await localFetch(path, {
      method: "PUT", headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
      body: JSON.stringify({ name: "Unsaved store" }),
    });
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ error: expect.stringContaining("temporarily unavailable") });
  });

  it("binds invoice terms to the merchant and registry across issuance, retries and checkout", async () => {
    const {
      owner, anotherWallet, baseCoin, quoteCoin, upstream, token, post,
    } = routes;
    const merchantKey = crypto.randomUUID();
    const invoiceTerms = { owner, amount: "2", chainId: 11155111, coin: "USDC", singleUse: false };
    const invoicePath = "/sepolia/invoices";
    expect((await post(invoicePath, invoiceTerms)).status).toBe(401);
    expect((await post(invoicePath, { ...invoiceTerms, owner: anotherWallet }, token)).status).toBe(403);
    expect((await post(invoicePath, { ...invoiceTerms, chainId: 1 }, token)).status).toBe(400);
    const firstLink = await post(invoicePath, invoiceTerms, token);
    expect(firstLink.status).toBe(201);
    expect(firstLink.headers.get("cache-control")).toContain("no-store");
    const firstQr = await firstLink.json();
    expect(firstQr.qrRequestId).toBe(verifyCheckoutPayload(new URL(firstQr.checkoutUrl).pathname.slice("/pay/demo/".length))?.qrRequestId);
    const merchantId = (await getMerchantByWallet(owner))!.id;
    await updateMerchant(merchantId, { apiKey: merchantKey, storeAddress: anotherWallet });
    for (const singleUse of [false, true]) {
      const issued = await post(invoicePath, { ...invoiceTerms, singleUse }, token);
      expect(issued.status).toBe(201);
      const invoice = await issued.json();
      const terms = verifyCheckoutPayload(new URL(invoice.checkoutUrl).pathname.slice("/pay/demo/".length));
      expect(terms).toMatchObject({
        receiverAddress: owner, chainId: 11155111, singleUse, receiveToken: { address: baseCoin, decimals: 6 },
      });
      expect(terms).not.toHaveProperty("payToken");
      expect(JSON.stringify(invoice)).not.toContain(merchantKey);
      expect((await post(invoicePath, { ...invoiceTerms, singleUse, receiverAddress: anotherWallet }, token)).status).toBe(403);
    }
    const selected = { address: baseCoin, decimals: 6 };
    const changed = { address: baseCoin, decimals: 18 };
    const staleView = await post(invoicePath, { ...invoiceTerms, receiveToken: changed }, token);
    expect(staleView.status).toBe(409);
    expect(await staleView.json()).toMatchObject({ errorCode: "checkout_token_changed" });
    const stalePreset = await post(invoicePath, { ...invoiceTerms, payCoin: "XSGD", payAmount: "3", payToken: selected }, token);
    expect(stalePreset.status).toBe(409);
    const retryTerms = { ...invoiceTerms, requestId: crypto.randomUUID(), singleUse: true, receiveToken: selected };
    const first = await post(invoicePath, retryTerms, token);
    expect(first.status).toBe(201);
    const { checkoutUrl: firstUrl, paymentIntent: issuedIntent } = await first.json();
    const readsBeforeRetry = upstream.mock.calls.length;
    const reuse = await post(invoicePath, retryTerms, token);
    expect(reuse.status).toBe(201);
    expect((await reuse.json()).checkoutUrl).toBe(firstUrl);
    expect(upstream.mock.calls.length).toBe(readsBeforeRetry);
    expect((await post(invoicePath, { ...retryTerms, receiveToken: changed }, token)).status).toBe(409);
    const pinnedPayload = new URL(firstUrl).pathname.slice("/pay/demo/".length);
    upstream.mockResolvedValueOnce(Response.json({ tokens: [{ symbol: "USDC", address: quoteCoin, decimals: 6 }] }));
    const remapped = await post("/payment/create", { checkoutPayload: pinnedPayload, coin: "USDC", payerAddress: owner }, token);
    expect(remapped.status).toBe(409);
    expect(await remapped.json()).toMatchObject({ errorCode: "checkout_token_changed" });
    upstream.mockResolvedValueOnce(new Response(null, { status: 503 }));
    const registryOutage = await post("/payment/create", { checkoutPayload: pinnedPayload, coin: "USDC", payerAddress: owner }, token);
    expect(registryOutage.status).toBe(503);
    expect((await getPaymentIntentById(issuedIntent.id))?.status).toBe("open");
    for (const preset of [
      { payCoin: "USDC", payAmount: "2", token: { address: baseCoin, decimals: 6 } },
      { payCoin: "XSGD", payAmount: "3", token: { address: quoteCoin, decimals: 18 } },
    ]) {
      const response = await post(invoicePath, { ...invoiceTerms, payCoin: preset.payCoin, payAmount: preset.payAmount }, token);
      const result = await response.json();
      expect(response.status, JSON.stringify(result)).toBe(201);
      expect(verifyCheckoutPayload(new URL(result.checkoutUrl).pathname.slice("/pay/demo/".length))).toMatchObject({
        receiveCoin: "USDC", receiveToken: { address: baseCoin, decimals: 6 }, payCoin: preset.payCoin, payToken: preset.token,
      });
    }
  });

  it.each(["sepolia", "live"] as const)("restores the %s browser session and manages only the expressly selected key", async network => {
    const { owner, anotherWallet, upstream, token, browser, localFetch, endpoint, post, sessionInput } = routes;
    const path = "/" + network + "/wallet-session";
    const inspect = (address: string, bearer?: string, route = path) => localFetch(endpoint + route + "?owner_address=" + address, {
      headers: { ...(bearer && { Authorization: "Bearer " + bearer }), Cookie: browser.cookie },
    });
    const base = network === "live" ? "https://api.sera.cx/api/v1" : "https://api.testnet.sera.cx/api/v1";
    const list = { ...sessionInput, action: "list" };
    const id = "sera_example_public_id";
    expect((await inspect(owner)).status).toBe(401);
    expect((await inspect(anotherWallet, token)).status).toBe(403);
    const firstCheck = await inspect(owner, token);
    expect(await firstCheck.json()).toMatchObject({ cookiesReady: false, config: { walletAccess: { [network]: false } } });
    browser.cookie = firstCheck.headers.get("set-cookie")!.split(";")[0];
    expect((await (await inspect(owner, token)).json()).cookiesReady).toBe(true);
    for (const action of ["revoke_all", "revoke_", "revoke_some/id"]) {
      expect((await post(path, { ...sessionInput, action }, token)).status).toBe(400);
    }
    expect((await post(path, list)).status).toBe(401);
    expect((await post(path, { ...list, owner: anotherWallet }, token)).status).toBe(403);
    expect(upstream).not.toHaveBeenCalled();
    upstream.mockResolvedValueOnce(Response.json({ keys: [{ api_key: id, api_secret: "never-send", owner_address: owner,
      label: "Tablet", create_time: "2026-01-01T00:00:00Z", last_used_at: "2026-06-01T04:30:00Z" }] }));
    const listed = await post(path, list, token);
    expect(await listed.json()).toEqual({ network, ownerAddress: owner, keys: [{ id, label: "Tablet",
      createdAt: "2026-01-01T00:00:00.000Z", lastUsedAt: "2026-06-01T04:30:00.000Z" }] });
    expect(listed.headers.get("cache-control")).toContain("no-store");
    expect(upstream.mock.calls.at(-1)![0]).toBe(base + "/api-keys/list");
    const remove = { ...list, action: "revoke_" + id };
    expect((await post(path, { ...remove, api_key: "another" }, token)).status).toBe(400);
    upstream.mockResolvedValueOnce(Response.json({ status: "revoked" }));
    expect((await post(path, remove, token)).status).toBe(204);
    const [url, submitted] = upstream.mock.calls.at(-1)!;
    expect(url).toBe(base + "/api-keys/revoke");
    expect(JSON.parse(String(submitted.body))).toEqual({ owner_address: owner, api_key: id,
      action: remove.action, signature: remove.signature, timestamp: remove.timestamp });
    expect(upstream).toHaveBeenCalledTimes(2);
    upstream.mockResolvedValueOnce(Response.json({ api_key: "owned-key", api_secret: "local-secret" }));
    const created = await post(path, sessionInput, token);
    expect(created.status).toBe(201);
    browser.cookie = created.headers.get("set-cookie")!.split(";")[0];
    const restored = await inspect(owner, token);
    expect(await restored.json()).toMatchObject({ ownerAddress: owner, network, config: { walletAccess: { [network]: true } } });
    const other = network === "live" ? "sepolia" : "live";
    expect((await (await inspect(owner, token, "/" + other + "/wallet-session")).json()).config.walletAccess[other]).toBe(false);
    expect((await post(path, sessionInput, token)).status).toBe(200);
    expect(upstream).toHaveBeenCalledTimes(3);
  });

  it.each(["sepolia", "live"] as const)("requires explicit signed confirmation to reset keys on %s and isolates the revoked session", async network => {
    const { owner, anotherWallet, upstream, token, browser, post, sessionInput } = routes;
    const path = "/" + network + "/wallet-session";
    const base = network === "sepolia" ? "https://api.testnet.sera.cx/api/v1" : "https://api.sera.cx/api/v1";
    const other = network === "sepolia" ? "live" : "sepolia";
    const reset = { ...sessionInput, action: "revoke_all", confirmRevokeAll: true };
    for (const fields of [{ confirmRevokeAll: false }, { confirmRevokeAll: "true" }, { api_key: "key" }]) {
      expect((await post(path, { ...reset, ...fields }, token)).status).toBe(400);
    }
    expect((await post(path, reset)).status).toBe(401);
    expect((await post(path, { ...reset, owner: anotherWallet }, token)).status).toBe(403);
    expect(upstream).not.toHaveBeenCalled();

    const seal = (on: typeof network, address: string, key: string) => {
      const cookie = vi.fn();
      setWalletClobSession({ cookie } as unknown as express.Response, on, address, key + ":secret");
      const [name, value] = cookie.mock.calls[0];
      return name + "=" + encodeURIComponent(value);
    };
    const oldCookie = seal(network, owner, "old-key");
    const otherNetwork = seal(other, owner, "other-network");
    const otherOwner = seal(network, anotherWallet, "another-owner");
    const newerCookie = seal(network, owner, "newer-key");
    browser.cookie = [oldCookie, otherNetwork, otherOwner].join("; ");

    upstream.mockResolvedValueOnce(Response.json({ detail: "Signature already used" }, { status: 409 }));
    const replay = await post(path, reset, token);
    expect(replay.status).toBe(409);
    expect(await replay.json()).toEqual({ code: "WALLET_SIGNATURE_USED" });
    expect(replay.headers.get("set-cookie")).toBeNull();
    for (const receipt of [
      { status: "failed", revoked_api_keys: [], count: 0 },
      { status: "ok", count: 0 },
      { status: "ok", revoked_api_keys: [], count: 1 },
      { status: "ok", revoked_api_keys: ["old-key", "old-key"], count: 2 },
    ]) {
      upstream.mockResolvedValueOnce(Response.json(receipt));
      const uncertain = await post(path, reset, token);
      expect(uncertain.status).toBe(502);
      expect(await uncertain.json()).toEqual({ code: "WALLET_RESET_UNCONFIRMED" });
      expect(uncertain.headers.get("set-cookie")).toBeNull();
    }
    for (const ids of [[], ["old-key", "tablet-key"]]) {
      upstream.mockResolvedValueOnce(Response.json({ status: "ok", revoked_api_keys: ids, count: ids.length, debug: "private" }));
      const success = await post(path, reset, token);
      expect(success.status).toBe(200);
      expect(await success.json()).toEqual({ ownerAddress: owner, network, revokedCount: ids.length });
      expect(success.headers.get("cache-control")).toContain("no-store");
      const marker = success.headers.get("set-cookie")!.split(";")[0];
      const req = { headers: { cookie: [browser.cookie, marker].join("; ") } };
      expect(readWalletClobSession(req, network, owner)).toBeUndefined();
      expect(readWalletClobSession(req, other, owner)?.credential).toBe("other-network:secret");
      expect(readWalletClobSession(req, network, anotherWallet)?.credential).toBe("another-owner:secret");
      expect(readWalletClobSession({ headers: { cookie: newerCookie + "; " + marker } }, network, owner)?.credential)
        .toBe("newer-key:secret");
      const [url, init] = upstream.mock.calls.at(-1)!;
      expect(url).toBe(base + "/api-keys/revoke-all");
      expect(init.method).toBe("POST");
      expect(new Headers(init.headers).has("Authorization")).toBe(false);
      expect(JSON.parse(String(init.body))).toEqual({
        owner_address: owner, action: "revoke_all", signature: reset.signature, timestamp: reset.timestamp,
      });
    }
  });

  it("scopes wallet access to its owner and network and forwards balances with the sealed credential", async () => {
    const {
      owner, anotherWallet, baseCoin, transfer, upstream, token, browser,
      post, getBalances, sessionPath, sessionInput, openWalletSession,
    } = routes;
    expect((await post(sessionPath, sessionInput)).status).toBe(401);
    expect((await post(sessionPath, { ...sessionInput, owner: anotherWallet }, token)).status).toBe(403);
    for (const [status, detail, code] of [
      [409, "Maximum 10 API keys per wallet. Revoke an existing key before creating a new one.", "WALLET_KEY_LIMIT"],
      [409, "Signature already used", "WALLET_SIGNATURE_USED"],
      [401, "Invalid signature", "WALLET_SIGNATURE_INVALID"],
      [400, "Signature expired or invalid timestamp", "WALLET_SIGNATURE_EXPIRED"],
    ] as const) {
      upstream.mockResolvedValueOnce(Response.json({ detail }, { status }));
      const conflict = await post(sessionPath, sessionInput, token);
      expect(conflict.status).toBe(status);
      expect(await conflict.json()).toEqual({ code });
      expect(conflict.headers.get("set-cookie")).toBeNull();
    }
    const issued = await openWalletSession();
    expect(await issued.json()).toEqual({ ownerAddress: owner, network: "sepolia", chainId: 11155111, config: { walletAccess: { sepolia: true, live: false } } });
    const cookie = issued.headers.get("set-cookie")!;
    expect(cookie).toContain("HttpOnly");
    expect(cookie).toContain("SameSite=Lax");
    expect(cookie).not.toContain("browser-secret");
    expect(issued.headers.get("cache-control")).toContain("no-store");
    expect(cookie).toContain("Path=/api/integration-demo");
    const session = readWalletClobSession({ headers: { cookie: browser.cookie } }, "sepolia", owner)!;
    expect(session.credential).toBe("owner-key:browser-secret");
    expect(session.expiresAt).toBeGreaterThan(Date.now());
    expect(session.expiresAt).toBeLessThanOrEqual(Date.now() + 120000);
    expect(readWalletClobSession({ headers: { cookie: browser.cookie } }, "sepolia", anotherWallet)).toBeUndefined();
    expect(readWalletClobSession({ headers: { cookie: browser.cookie } }, "live", owner)).toBeUndefined();
    const renamed = browser.cookie.replace("sepolia", "live");
    expect(readWalletClobSession({ headers: { cookie: renamed } }, "live", owner)).toBeUndefined();
    expect((await post("/live/transfer", transfer, token)).status).toBe(409);
    expect((await post("/sepolia/transfer", transfer, token)).status).toBe(200);
    const [buildUrl, build] = upstream.mock.calls.at(-1)!;
    expect(buildUrl).toBe("https://api.testnet.sera.cx/api/v1/transfer");
    expect(build.headers).toMatchObject({
      Authorization: "Bearer owner-key:browser-secret",
    });
    expect(JSON.parse(String(build.body))).toEqual(transfer);
    upstream.mockImplementationOnce(async () =>
      Response.json({
        owner_address: owner,
        wallet_balance_available: true,
        balances: [
          {
            token: baseCoin,
            wallet_balance: "900",
            wallet_balance_owner: "200",
            vault_available: "75",
            vault_frozen: "25",
            total: "1000",
          },
        ],
      }),
    );
    const reply = await getBalances(owner, token);
    expect(reply.headers.get("cache-control")).toContain("no-store");
    expect(await reply.json()).toEqual({
      chainId: 11155111,
      owner,
      wallet: { [baseCoin]: "200" },
      vault: { [baseCoin]: "75" },
    });
    const [balanceUrl, balanceInit] = upstream.mock.calls.at(-1)!;
    expect(balanceUrl).toBe(
      `https://api.testnet.sera.cx/api/v1/balances?owner_address=${owner}&include_zero=true`,
    );
    expect(balanceInit.headers).toMatchObject({
      Authorization: "Bearer owner-key:browser-secret",
    });
    upstream.mockResolvedValueOnce(new Response(null, { status: 429, headers: { "Retry-After": "20" } }));
    const limited = await getBalances(owner, token);
    expect(limited.status).toBe(429);
    expect(limited.headers.get("retry-after")).toBe("20");
    expect(limited.headers.get("set-cookie")).toBeNull();
  });

  it("separates wallet-signed writes from credential-protected funding and reports CLOB outcomes", async () => {
    const {
      owner, anotherWallet, baseCoin, quoteId, request, order, upstream, token, browser, post,
      openWalletSession,
    } = routes;
    await openWalletSession();
    const signedInQuote = await post("/sepolia/swap/quote", request, token);
    expect(signedInQuote.status).toBe(200);
    const { reviewToken } = await signedInQuote.json();
    const signed = "0x" + "12".repeat(65);
    const swap = { owner_address: owner, uuid: quoteId, signature: signed, reviewToken };
    expect((await post("/sepolia/swap", swap)).status).toBe(401);
    expect((await post("/sepolia/swap", { ...swap, uuid: crypto.randomUUID() }, token)).status).toBe(409);
    expect((await post("/live/swap", swap, token)).status).toBe(409);
    expect((await post("/sepolia/swap", { ...swap, permit_signature: signed }, token)).status).toBe(400);
    // Signed swap, order and cancel use the authenticated signer's wallet signature.
    // Removing the CLOB read cookie must not prevent these three writes.
    browser.cookie = "";
    upstream.mockResolvedValueOnce(Response.json({ detail: "busy" }, { status: 503 }));
    expect((await post("/sepolia/swap", swap, token)).status).toBe(503);
    expect((await post("/sepolia/swap", swap, token)).status).toBe(200);
    let [targetUrl, targetCall] = upstream.mock.calls.at(-1)!;
    expect(targetUrl).toBe("https://api.testnet.sera.cx/api/v1/swap");
    expect(JSON.parse(String(targetCall.body))).toEqual({ uuid: quoteId, signature: signed });
    expect(targetCall.headers).toEqual({ "Content-Type": "application/json" });
    upstream.mockResolvedValueOnce(Response.json({ detail: { code: "QUOTE_STALE", message: "private diagnostics" } },
      { status: 410 }));
    const consumed = await post("/sepolia/swap", swap, token);
    expect(consumed.status).toBe(410);
    expect(await consumed.json()).toEqual({ error_code: "QUOTE_STALE" });
    upstream.mockRejectedValueOnce(new Error("socket lost after upstream accepted the order"));
    const uncertain = await post("/sepolia/swap", swap, token);
    expect(uncertain.status).toBe(502);
    expect(await uncertain.json()).toEqual({ error: "Sera is unavailable." });
    for (const error_code of ["INSUFFICIENT_EQUITY", "STP_BLOCKED", "COMPLIANCE_BLOCKED"]) {
      upstream.mockResolvedValueOnce(Response.json({ detail: { error_code } }, { status: 400 }));
      const rejected = await post("/sepolia/orders", { ...order, signature: signed }, token);
      expect(rejected.status).toBe(400);
      expect(await rejected.json()).toEqual({ error_code, submitted: false });
    }
    for (const [status, data] of [[503, { error_code: "INSUFFICIENT_EQUITY" }],
      [400, { detail: "UuidAlreadyUsed()" }], [400, { detail: "STP_BLOCKED" }]] as const) {
      upstream.mockResolvedValueOnce(Response.json(data, { status }));
      const unresolved = await post("/sepolia/orders", { ...order, signature: signed }, token);
      expect(await unresolved.json()).not.toHaveProperty("submitted");
    }
    for (const [path, record] of [
      ["/orders", { ...order, signature: signed }],
      ["/orders/cancel", { order_id: order.order_id, uuid_int: order.uuid_int, owner_address: owner, signature: signed }],
    ] as const) {
      expect((await post("/sepolia" + path, { ...record, owner_address: anotherWallet }, token)).status).toBe(403);
      expect((await post("/sepolia" + path, record, token)).status).toBe(200);
      [targetUrl, targetCall] = upstream.mock.calls.at(-1)!;
      expect(targetUrl).toBe("https://api.testnet.sera.cx/api/v1" + path);
      expect(targetCall.headers).toEqual({ "Content-Type": "application/json" });
      expect(JSON.parse(String(targetCall.body))).toEqual(record);
    }
    const deposit = { owner, token: baseCoin, amount: "123" };
    const missingFundingKey = await post("/sepolia/deposit", deposit, token);
    expect(missingFundingKey.status).toBe(409);
    expect(await missingFundingKey.json()).toMatchObject({ code: "CLOB_CREDENTIAL_REQUIRED" });
  });

  it("validates funding, order history, fills and permit metadata for the credential owner", async () => {
    const {
      owner, anotherWallet, baseCoin, quoteCoin, order, config, upstream, token, localFetch,
      endpoint, browser, post, openWalletSession,
    } = routes;
    await openWalletSession();
    const deposit = { owner, token: baseCoin, amount: "123" };
    const getAuthed = (path: string) => localFetch(endpoint + "/sepolia" + path, {
      headers: { Authorization: "Bearer " + token, Cookie: browser.cookie },
    });
    expect((await post("/sepolia/deposit", { ...deposit, permit_deadline: 1 }, token)).status).toBe(400);
    expect((await post("/sepolia/deposit", { ...deposit, amount: "nope" }, token)).status).toBe(400);
    expect((await post("/sepolia/deposit", { ...deposit, owner: anotherWallet }, token)).status).toBe(403);
    expect((await post("/sepolia/deposit", deposit, token)).status).toBe(200);
    expect(upstream.mock.calls.at(-1)?.[1].headers).toMatchObject({ Authorization: "Bearer owner-key:browser-secret" });
    const query = new URLSearchParams({ owner_address: owner, type: "swap", from_token: baseCoin, to_token: quoteCoin,
      created_after: "2026-01-01T00:00:00.000Z", created_before: "2026-01-01T01:00:00.000Z", limit: "100", offset: "0" });
    const trade = { trade_id: order.order_id, owner_address: owner, status: "pending" };
    const fill = { maker_order_id: order.order_id, taker_order_id: "taker", settlement_economics: null };
    upstream.mockResolvedValueOnce(Response.json({ trades: [trade], total: 1 }));
    expect((await getAuthed("/orders?" + query)).status).toBe(200);
    expect(upstream.mock.calls.at(-1)?.[0]).toContain("type=swap");
    for (const type of ["swap", "limit"]) {
      const list = `/orders?owner_address=${owner}&type=${type}&limit=10&offset=10`;
      upstream.mockResolvedValueOnce(Response.json({ trades: [{ ...trade, order_type: type }], total: 11 }));
      expect((await getAuthed(list)).status).toBe(200);
      const [upstreamUrl, options] = upstream.mock.calls.at(-1)!;
      const actual = new URL(upstreamUrl);
      expect(actual.origin + actual.pathname).toBe("https://api.testnet.sera.cx/api/v1/orders");
      expect(Object.fromEntries(actual.searchParams)).toEqual({ owner_address: owner, type, limit: "10", offset: "10" });
      expect(options.headers).toEqual({ Authorization: "Bearer owner-key:browser-secret" });
    }
    expect((await getAuthed(`/orders?owner_address=${anotherWallet}&type=limit`)).status).toBe(403);
    expect((await getAuthed(`/orders?owner_address=${owner}&type=limit&extra=1`)).status).toBe(400);
    expect((await getAuthed(`/orders?owner_address=${owner}&type=all`)).status).toBe(400);
    expect((await getAuthed(`/orders?owner_address=${owner}&type=swap&from_token=${baseCoin}`)).status).toBe(400);
    expect((await getAuthed("/fills/" + order.order_id + "?owner_address=" + anotherWallet)).status).toBe(403);
    upstream.mockResolvedValueOnce(Response.json(trade));
    expect((await getAuthed("/orders/" + order.order_id + "?owner_address=" + owner)).status).toBe(200);
    expect(upstream.mock.calls.at(-1)?.[0]).toBe("https://api.testnet.sera.cx/api/v1/orders/" + order.order_id);
    expect(upstream.mock.calls.at(-1)?.[1].headers).toEqual({ Authorization: "Bearer owner-key:browser-secret" });
    upstream.mockResolvedValueOnce(Response.json({ ...trade, owner_address: anotherWallet }));
    expect((await getAuthed("/orders/" + order.order_id + "?owner_address=" + owner)).status).toBe(502);
    upstream.mockResolvedValueOnce(Response.json({ valid: true, owner_address: anotherWallet }));
    expect((await getAuthed("/fills/" + order.order_id + "?owner_address=" + owner)).status).toBe(409);
    upstream.mockResolvedValueOnce(Response.json({ valid: true, owner_address: owner }));
    upstream.mockResolvedValueOnce(Response.json({ items: [fill] }));
    expect((await getAuthed("/fills/" + order.order_id + "?owner_address=" + owner + "&limit=50&offset=0")).status).toBe(200);
    expect(upstream.mock.calls.at(-1)?.[0]).toBe("https://api.testnet.sera.cx/api/v1/fills/" + order.order_id + "?limit=50&offset=0");
    upstream.mockResolvedValueOnce(Response.json({ valid: true, owner_address: owner }));
    upstream.mockResolvedValueOnce(Response.json({ items: [{ ...fill, maker_order_id: "unrelated" }] }));
    expect((await getAuthed("/fills/" + order.order_id + "?owner_address=" + owner)).status).toBe(502);
    const allowance = new URLSearchParams({ owner, token: baseCoin, spender: anotherWallet, amount: "123" });
    upstream.mockResolvedValueOnce(Response.json({ owner, token: baseCoin, spender: anotherWallet, permit_supported: false, current_allowance_raw: "123" }));
    expect((await getAuthed("/permit/metadata?" + allowance)).status).toBe(200);
    expect(upstream.mock.calls.at(-1)?.[1].headers).toEqual({ Authorization: "Bearer owner-key:browser-secret" });
    const wrongApproval = { owner, token: baseCoin, spender: quoteCoin, amount: "123" };
    expect((await post("/sepolia/approve", wrongApproval, token)).status).toBe(400);
    expect((await post("/sepolia/approve", { ...wrongApproval, spender: config.vault_address }, token)).status).toBe(200);
  });

  it.each([false, true])("refuses prepared direct transfers if the deadline signed at creation passes before broadcast (single-use %s)", async singleUse => {
    vi.stubEnv("CHAINALYSIS_ENABLED", "false");
    const { owner, account, baseCoin, token, post, openWalletSession, upstream } = routes;
    await openWalletSession();
    const deadline = Date.now() + 5000;
    const issued = await post("/sepolia/invoices", { owner, coin: "USDC", amount: "2.25", singleUse, expiresAt: new Date(deadline).toISOString(), chainId: 11155111, requestId: crypto.randomUUID() }, token);
    expect(issued.status).toBe(201);
    const checkoutPayload = new URL((await issued.json()).checkoutUrl).pathname.slice("/pay/demo/".length);
    expect(verifyCheckoutPayload(checkoutPayload)!.expiresAt).toBe(deadline);
    const opened = await post("/payment/create", { checkoutPayload, coin: "USDC", payerAddress: owner }, token);
    expect(opened.status).toBe(200);
    const { txId, transferAuthorization } = await opened.json();
    const checkout = { txId, authorization: transferAuthorization };
    const transfer = { from_address: owner, to: owner, token: baseCoin, amount: "2250000" };
    expect((await post("/sepolia/transfer", { ...transfer, checkout }, token)).status).toBe(200);
    expect(JSON.parse(String(upstream.mock.calls.at(-1)?.[1].body))).toEqual(transfer);
    const raw = await account.signTransaction({ type: "eip1559", chainId: 11155111, to: baseCoin as Hex, value: 0n,
      gas: 50000n, maxFeePerGas: 4n, maxPriorityFeePerGas: 1n, nonce: 7,
      data: encodeFunctionData({ abi: erc20Abi, functionName: "transfer", args: [owner as Hex, 2250000n] }),
    });
    const clock = vi.spyOn(Date, "now").mockReturnValue(deadline);
    const transfers = () => upstream.mock.calls.filter(([url]) => /\/transfer(?:\/send)?$/.test(url)).length;
    const count = transfers();
    try {
      for (const [path, body] of [["/sepolia/transfer", { ...transfer, checkout }], ["/sepolia/transfer/send", { raw_tx: raw, checkout }]] as const) {
        const denied = await post(path, body, token);
        expect(denied.status).toBe(410);
        expect(await denied.json()).toMatchObject({ errorCode: "checkout_link_expired", submitted: false });
      }
      expect(transfers()).toBe(count);
      expect((await getTransactionById(txId))?.txHash).toBeFalsy();
    } finally { clock.mockRestore(); }
  });

  it("validates raw transactions against their signer, network and checkout before broadcast", async () => {
    const {
      account, owner, anotherWallet, baseCoin, config, request, upstream, token, localFetch,
      endpoint, browser, post, openWalletSession,
    } = routes;
    await openWalletSession();
    const signed = "0x" + "12".repeat(65);
    const abi = parseAbi(["function depositFund(address,address,uint256)",
      "function depositFundWithPermit(address,address,uint256,uint256,uint256,bytes)"]);
    const tokenAddress = baseCoin as Hex;
    const ownerAddress = account.address;
    for (const fn of ["depositFund", "depositFundWithPermit"] as const) {
      const tx = { type: "eip1559" as const, chainId: 11155111, nonce: 1, gas: 90000n, maxFeePerGas: 10n,
        maxPriorityFeePerGas: 1n, to: config.sera_address as Hex, data: fn === "depositFund"
          ? encodeFunctionData({ abi, functionName: fn, args: [tokenAddress, ownerAddress, 123n] })
          : encodeFunctionData({ abi, functionName: fn, args: [tokenAddress, ownerAddress, 123n, 123n, BigInt(request.expiration), signed as Hex] }) };
      const encoded = await account.signTransaction(tx);
      const foreign = await account.signTransaction({ ...tx, to: config.vault_address as Hex });
      expect((await post("/sepolia/tx/send", { raw_tx: foreign }, token)).status).toBe(400);
      upstream.mockResolvedValueOnce(Response.json(config)).mockResolvedValueOnce(Response.json({ tx_hash: keccak256(encoded) }));
      expect((await post("/sepolia/tx/send", { raw_tx: encoded }, token)).status).toBe(200);
      expect(upstream.mock.calls.at(-1)?.[0]).toBe("https://api.testnet.sera.cx/api/v1/tx/send");
    }
    for (const [fn, path] of [
      ["transfer", "/transfer/send"],
      ["approve", "/tx/send"],
    ] as const) {
      const tx = {
        type: "eip1559" as const,
        chainId: 11155111,
        nonce: 4,
        gas: 55_000n,
        maxFeePerGas: 20n,
        maxPriorityFeePerGas: 10n,
        to: baseCoin as `0x${string}`,
        data: encodeFunctionData({
          abi: erc20Abi,
          functionName: fn,
          args: [anotherWallet as `0x${string}`, 100n],
        }),
      };
      const raw = await account.signTransaction(tx);
      if (fn === "transfer") {
        vi.stubEnv("CHAINALYSIS_ENABLED", "false");
        await createMerchant({ id: crypto.randomUUID(), name: "Checkout recipient", walletAddress: anotherWallet, apiKey: crypto.randomUUID() });
        const create = { merchantAddress: anotherWallet, coin: "USDC", amount: "0.0001", chainId: 11155111, payerAddress: owner };
        expect((await post("/payment/create", create)).status).toBe(401);
        // The fixture registry already lists USDC; the resolver may reuse its cached token list.
        const opened = await post("/payment/create", create, token);
        const payment = await opened.json();
        expect(opened.status, JSON.stringify(payment)).toBe(200);
        const checkout = { txId: payment.txId, authorization: payment.transferAuthorization };
        const wrong = await account.signTransaction({
          ...tx, data: encodeFunctionData({ abi: erc20Abi, functionName: "transfer", args: [anotherWallet as `0x${string}`, 101n] }),
        });
        const hash = keccak256(raw);
        // A public hash cannot consume ownership needed by a later CLOB-acknowledged payment.
        const otherAttempt = await (await post("/payment/create", create, token)).json();
        const forged = await post("/payment/notify", { txId: otherAttempt.txId, txHash: hash, verified: true });
        expect(forged.status).toBe(404);
        expect((await getTransactionById(otherAttempt.txId))?.txHash).toBeFalsy();
        expect((await post("/payment/notify", { txId: payment.txId, txHash: hash, verified: true })).status).toBe(404);
        const count = upstream.mock.calls.length;
        expect((await post("/sepolia/transfer/send", { checkout, raw_tx: wrong }, token)).status).toBe(400);
        expect((await post("/sepolia/transfer/send", { checkout: {...checkout, txId: crypto.randomUUID()}, raw_tx: raw }, token)).status).toBe(400);
        expect(upstream.mock.calls.length).toBe(count);
        upstream.mockResolvedValueOnce(Response.json({ tx_hash: keccak256(wrong) }));
        expect((await post("/sepolia/transfer/send", { checkout, raw_tx: raw }, token)).status).toBe(502);
        const unacknowledged = await getTransactionById(payment.txId);
        expect(unacknowledged).toMatchObject({ status: "confirming", verified: 0 });
        const differentNonce = await account.signTransaction({ ...tx, nonce: tx.nonce + 1 });
        const submissions = upstream.mock.calls.length;
        expect((await post("/sepolia/transfer/send", { checkout, raw_tx: differentNonce }, token)).status).toBe(409);
        expect(upstream.mock.calls.length).toBe(submissions);
        expect(unacknowledged?.txHash).toBeFalsy();
        upstream.mockResolvedValueOnce(Response.json({ tx_hash: hash }));
        const accepted = await post("/sepolia/transfer/send", { checkout, raw_tx: raw }, token);
        expect(accepted.status, JSON.stringify(await accepted.json())).toBe(200);
        expect(JSON.parse(String(upstream.mock.calls.at(-1)?.[1]?.body))).toEqual({raw_tx: raw});
        expect(await getTransactionById(payment.txId)).toMatchObject({ status: "confirming", txHash: hash, fromAddress: owner, verified: 0 });
        const acknowledged = await localFetch(endpoint + "/payment/status/" + payment.txId);
        expect(await acknowledged.json()).toMatchObject({ status: "confirming", verified: false, confirmationAvailable: false });
        const beforeReplay = upstream.mock.calls.length;
        expect((await post("/sepolia/transfer/send", { checkout, raw_tx: raw }, token)).status).toBe(200);
        expect(upstream.mock.calls.length).toBe(beforeReplay);
      }
      const previous = upstream.mock.calls.length;
      expect((await post("/live" + path, { raw_tx: raw }, token)).status).toBe(
        400,
      );
      const loggedOut = await post("/sepolia" + path, { raw_tx: raw });
      expect(loggedOut.status).toBe(401);
      if (fn === "transfer") {
        expect(await loggedOut.json()).toMatchObject({ submitted: false, code: "PRIVY_TOKEN_MISSING" });
        const missingWalletKey = await localFetch(endpoint + "/sepolia/transfer/send", {
          method: "POST", headers: { "Content-Type": "application/json", Authorization: "Bearer " + token },
          body: JSON.stringify({ raw_tx: raw }),
        });
        expect(missingWalletKey.status).toBe(409);
        expect(await missingWalletKey.json()).toMatchObject({ submitted: false, code: "CLOB_CREDENTIAL_REQUIRED" });
      }
      const otherSigner = privateKeyToAccount(generateWalletKey());
      expect(
        (
          await post(
            "/sepolia" + path,
            { raw_tx: await otherSigner.signTransaction(tx) },
            token,
          )
        ).status,
      ).toBe(403);
      expect(upstream.mock.calls.length).toBe(previous);
      if (fn === "approve") upstream.mockResolvedValueOnce(Response.json(config));
      upstream.mockResolvedValueOnce(Response.json({ tx_hash: keccak256(raw) }));
      const sent = await post("/sepolia" + path, { raw_tx: raw }, token);
      expect(sent.status).toBe(200);
      expect(await sent.json()).toEqual({ tx_hash: keccak256(raw) });
      expect(upstream.mock.calls.at(-1)?.[0]).toBe(
        "https://api.testnet.sera.cx/api/v1" + path,
      );
      expect(upstream.mock.calls.at(-1)?.[1]?.headers).toMatchObject({
        Authorization: "Bearer owner-key:browser-secret",
      });
    }
    const logout = await localFetch(endpoint + "/wallet-session", { method: "DELETE", headers: { Cookie: browser.cookie } });
    expect(logout.status).toBe(204);
    expect(logout.headers.get("set-cookie")).toContain("Expires=Thu, 01 Jan 1970");
  });
});

it("expires a sealed wallet cookie on the server and rejects altered or rotated credentials", () => {
  vi.stubEnv("SERA_CONFIG_ENCRYPTION_KEY", "local-only-synthetic-session-secret-32-1");
  vi.stubEnv("NODE_ENV", "production");
  const owner = "0x" + "11".repeat(20);
  const cookie = vi.fn();
  const now = Date.now();
  const clock = vi.spyOn(Date, "now").mockReturnValue(now);
  try {
    setWalletClobSession({ cookie } as unknown as express.Response, "live", owner, "key:synthetic", {
      duration_seconds: 300, expires_at: new Date(now + 12_000).toISOString(),
    });
    const day = 24 * 60 * 60;
    setWalletClobSession({ cookie } as unknown as express.Response, "live", owner, "key:synthetic", { duration_seconds: 7 * day });
    setWalletClobSession({ cookie } as unknown as express.Response, "live", owner, "key:synthetic", { duration_seconds: 90 * day });
    expect(cookie.mock.calls[1][2].maxAge).toBe(7 * day * 1000);
    expect(cookie.mock.calls[2][2].maxAge).toBe(30 * day * 1000);
    const [name, value, options] = cookie.mock.calls[0];
    expect(options).toMatchObject({ maxAge: 12_000, httpOnly: true, secure: true, sameSite: "lax", path: "/api/integration-demo" });
    const request = (v: string) => ({ headers: { cookie: name + "=" + encodeURIComponent(v) } });
    expect(readWalletClobSession(request(value), "live", owner)?.expiresAt).toBe(now + 12_000);
    const altered = value.slice(0, -3) + (value.at(-3) === "a" ? "b" : "a") + value.slice(-2);
    expect(readWalletClobSession(request(altered), "live", owner)).toBeUndefined();
    clock.mockReturnValue(now + 12_000);
    expect(readWalletClobSession(request(value), "live", owner)).toBeUndefined();
    clock.mockReturnValue(now);
    vi.stubEnv("SERA_CONFIG_ENCRYPTION_KEY", "local-only-synthetic-rotated-secret-32-2");
    expect(readWalletClobSession(request(value), "live", owner)).toBeUndefined();
  } finally {
    clock.mockRestore();
    vi.unstubAllEnvs();
  }
});
