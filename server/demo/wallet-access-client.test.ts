import { afterEach, describe, expect, it, vi } from "vitest";
import {
  enableSeraWalletAccess,
  listSeraWalletKeys,
  removeSeraWalletKey,
  resetSeraWalletAccess,
  WalletKeyLimitError,
} from "../../client/src/lib/sera-wallet-access";
import type { WidgetNetwork } from "../../shared/integration-widget";

const owner = "0x" + "77".repeat(20);
const contract = "0x" + "66".repeat(20);
const key = "sera_example_key";
afterEach(() => vi.unstubAllGlobals());

function fixture(network: WidgetNetwork, resetReply?: () => Response) {
  const chain = network === "sepolia" ? 11155111 : 1;
  let enabled = false;
  let capped = false;
  let cookiesReady = true;
  let rejectedAction: string | undefined;
  const signed: string[] = [];
  const submitted: string[] = [];
  const typedNetworks: number[] = [];
  const provider = {
    request: vi.fn(
      async ({ method, params }: { method: string; params?: any[] }) => {
        if (method === "eth_accounts") return [owner];
        if (method === "eth_chainId") return "0x" + chain.toString(16);
        if (method === "eth_signTypedData_v4") {
          const typed = JSON.parse(params![1]);
          signed.push(typed.message.action);
          typedNetworks.push(typed.domain.chainId);
          if (typed.message.action === rejectedAction) {
            rejectedAction = undefined;
            throw { code: 4001 };
          }
          return "0x1234";
        }
        throw new Error("Unexpected wallet request");
      },
    ),
  };
  const fetcher = vi.fn(async (path: string, init: RequestInit) => {
    expect(path.startsWith("/api/integration-demo/" + network + "/")).toBe(
      true,
    );
    if (path.endsWith("/config"))
      return Response.json({
        chain_id: chain,
        sera_address: contract,
        eip712_domain: {
          chainId: chain,
          name: "Sera",
          version: "1",
          verifyingContract: contract,
        },
      });
    if (path.endsWith("/system/time"))
      return Response.json({ timestamp: Math.floor(Date.now() / 1000) });
    expect((init.headers as Record<string, string>).Authorization).toBe(
      "Bearer app-login",
    );
    expect(init.credentials).toBe("same-origin");
    const session = () => ({
      network,
      ownerAddress: owner,
      chainId: chain,
      cookiesReady,
      config: { walletAccess: { [network]: enabled } },
    });
    if (init.method === "GET") return Response.json(session());
    const body = JSON.parse(String(init.body));
    submitted.push(body.action);
    if (body.action === "revoke_all") {
      expect(body.confirmRevokeAll).toBe(true);
      expect(body.owner).toBe(owner);
      const revokedCount = capped ? 10 : 0;
      capped = false;
      enabled = false;
      return resetReply ? resetReply() : Response.json({ network, ownerAddress: owner, revokedCount });
    }
    expect(body).not.toHaveProperty("confirmRevokeAll");
    if (body.action === "create") {
      if (capped)
        return Response.json({ code: "WALLET_KEY_LIMIT" }, { status: 409 });
      enabled = true;
      return Response.json(session(), { status: 201 });
    }
    if (body.action === "list")
      return Response.json({
        network,
        ownerAddress: owner,
        keys: [
          { id: key, label: "QA browser", createdAt: null, lastUsedAt: null },
        ],
      });
    if (body.action === "revoke_" + key)
      return new Response(null, { status: 204 });
    throw new Error("Unexpected action");
  });
  vi.stubGlobal("fetch", fetcher);
  const input = {
    network,
    owner,
    provider,
    getAccessToken: async () => "app-login",
    signal: new AbortController().signal,
  };
  const enable = () =>
    enableSeraWalletAccess(
      network,
      owner,
      provider,
      input.getAccessToken,
      input.signal,
    );
  return {
    chain,
    signed,
    typedNetworks,
    submitted,
    provider,
    input,
    enable,
    rejectSignature: (action: string) => { rejectedAction = action; },
    blockCookies: () => {
      cookiesReady = false;
    },
    setCapped: () => {
      capped = true;
    },
  };
}

describe.each(["sepolia", "live"] as const)("%s wallet access", (network) => {
  it("checks the existing browser session before signing or creating again", async () => {
    const { enable, signed, submitted, typedNetworks, chain } =
      fixture(network);
    await enable();
    await enable();
    expect(signed).toEqual(["create"]);
    expect(submitted).toEqual(["create"]);
    expect(typedNetworks).toEqual([chain]);
  });

  it("rechecks the shared session when a second tab tries to enable the same wallet", async () => {
    const { enable, signed, submitted } = fixture(network);
    let previous: Promise<unknown> = Promise.resolve();
    const request = vi.fn(
      (_name: string, _opts: object, work: () => Promise<void>) => {
        const next = previous.then(work);
        previous = next.catch(() => undefined);
        return next;
      },
    );
    vi.stubGlobal("navigator", { locks: { request } });
    await Promise.all([enable(), enable()]);
    expect(request.mock.calls.map((call) => call[0])).toEqual(
      Array(2).fill("serapay:enable:" + network + ":" + owner),
    );
    expect(signed).toEqual(["create"]);
    expect(submitted).toEqual(["create"]);
  });

  it("does not sign or allocate keys when the browser cannot save cookies", async () => {
    const { enable, signed, submitted, blockCookies } = fixture(network);
    blockCookies();
    await expect(enable()).rejects.toThrow("Allow cookies");
    expect(signed).toEqual([]);
    expect(submitted).toEqual([]);
  });

  it("distinguishes a full wallet from a rejected signature and requires separate list and removal actions", async () => {
    const {
      input,
      enable,
      signed,
      submitted,
      typedNetworks,
      chain,
      provider,
      setCapped,
    } = fixture(network);
    setCapped();
    await expect(enable()).rejects.toBeInstanceOf(WalletKeyLimitError);
    expect(submitted).toEqual(["create"]);
    expect(await listSeraWalletKeys(input)).toEqual([
      { id: key, label: "QA browser", createdAt: null, lastUsedAt: null },
    ]);
    expect(submitted).toEqual(["create", "list"]);
    await expect(removeSeraWalletKey(input, "all")).rejects.toThrow();
    await removeSeraWalletKey(input, key);
    expect(submitted).toEqual(["create", "list", "revoke_" + key]);
    expect(signed).toEqual(submitted);
    expect(typedNetworks).toEqual([chain, chain, chain]);
    provider.request.mockRejectedValueOnce({ code: 4001 });
    await expect(listSeraWalletKeys(input)).rejects.toThrow(
      "Wallet access was canceled",
    );
    expect(submitted).toEqual(["create", "list", "revoke_" + key]);
  });

  it.each([0, 10])("resets %i keys with confirmation and separately signs to enable this browser", async count => {
    const f = fixture(network);
    if (count) f.setCapped();
    const onRevoked = vi.fn(() => expect(f.submitted).toEqual(["revoke_all"]));
    await resetSeraWalletAccess(f.input, true, onRevoked);
    expect(onRevoked).toHaveBeenCalledWith(count);
    expect(f.signed).toEqual(["revoke_all", "create"]);
    expect(f.submitted).toEqual(f.signed);
    expect(f.typedNetworks).toEqual([f.chain, f.chain]);
    await f.enable();
    expect(f.signed).toEqual(["revoke_all", "create"]);
  });

  it("keeps the existing keys when confirmation is missing or the first signature is declined", async () => {
    const f = fixture(network);
    const onRevoked = vi.fn();
    await expect(resetSeraWalletAccess(f.input, false as true, onRevoked)).rejects.toThrow("Confirm");
    expect(f.signed).toEqual([]);
    f.rejectSignature("revoke_all");
    await expect(resetSeraWalletAccess(f.input, true, onRevoked)).rejects.toThrow("canceled");
    expect(onRevoked).not.toHaveBeenCalled();
    expect(f.signed).toEqual(["revoke_all"]);
    expect(f.submitted).toEqual([]);
  });

  it("checks cookie storage and login before asking to revoke any key", async () => {
    const f = fixture(network);
    f.blockCookies();
    await expect(resetSeraWalletAccess(f.input, true, vi.fn())).rejects.toThrow("Allow cookies");
    await expect(resetSeraWalletAccess({ ...f.input, getAccessToken: async () => null }, true, vi.fn())).rejects.toThrow("session expired");
    expect(f.signed).toEqual([]);
    expect(f.submitted).toEqual([]);
  });

  it("keeps all keys if another tab already enabled this browser while the reset dialog was open", async () => {
    const f = fixture(network);
    await f.enable();
    const onRevoked = vi.fn();
    await resetSeraWalletAccess(f.input, true, onRevoked);
    expect(onRevoked).not.toHaveBeenCalled();
    expect(f.signed).toEqual(["create"]);
    expect(f.submitted).toEqual(["create"]);
  });

  it("can finish setup after declining the replacement without revoking again", async () => {
    const f = fixture(network);
    f.setCapped();
    f.rejectSignature("create");
    const onRevoked = vi.fn();
    await expect(resetSeraWalletAccess(f.input, true, onRevoked)).rejects.toThrow("canceled");
    expect(onRevoked).toHaveBeenCalledWith(10);
    expect(f.submitted).toEqual(["revoke_all"]);
    await f.enable();
    expect(f.signed).toEqual(["revoke_all", "create", "create"]);
    expect(f.submitted).toEqual(["revoke_all", "create"]);
  });

  it("stops between signatures when the wallet or network changes", async () => {
    const f = fixture(network);
    const controller = new AbortController();
    await expect(resetSeraWalletAccess({ ...f.input, signal: controller.signal }, true, () => controller.abort())).rejects.toThrow();
    expect(f.signed).toEqual(["revoke_all"]);
    expect(f.submitted).toEqual(["revoke_all"]);
  });

  it.each(["missing count", "wrong owner", "wrong network", "network error"])("does not issue or revoke again after a reset with %s", async failure => {
    const f = fixture(network, () => {
      if (failure === "network error") throw new Error("fetch failed");
      return Response.json({ network, ownerAddress: owner, revokedCount: 10,
        ...(failure === "missing count" && { revokedCount: undefined }),
        ...(failure === "wrong owner" && { ownerAddress: contract }),
        ...(failure === "wrong network" && { network: "another-network" }),
      });
    });
    const onRevoked = vi.fn();
    await expect(resetSeraWalletAccess(f.input, true, onRevoked)).rejects.toThrow(/review/i);
    expect(onRevoked).not.toHaveBeenCalled();
    expect(f.signed).toEqual(["revoke_all"]);
    expect(f.submitted).toEqual(["revoke_all"]);
  });
});
