import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getWidgetBalances } from "./widget-balances";
import {
  DEFAULT_SERA_API_BASE_URL as mainnet,
  DEFAULT_SERA_API_TESTNET_BASE_URL as sepolia,
} from "../../shared/gateway";
import { balanceUnits } from "../../shared/widget-balances";

const owner = "0x" + "11".repeat(20);
const token = "0x" + "ab".repeat(20);
const otherToken = "0x" + "cd".repeat(20);
const units = "9007199254740993123456789";
const transport = vi.fn();
const read = (network: "sepolia" | "live" = "sepolia") =>
  getWidgetBalances(
    network,
    network === "live" ? mainnet : sepolia,
    owner,
    new AbortController().signal,
    network === "live" ? "key:live" : "key:test",
  );
const response = (rows: unknown[], walletAvailable = true, wallet = owner) =>
  Response.json({
    owner_address: wallet,
    wallet_balance_available: walletAvailable,
    balances: rows,
  });

beforeEach(() => {
  vi.stubGlobal("fetch", transport);

});
afterEach(() => {
  vi.resetAllMocks();
  vi.unstubAllGlobals();
});

describe("CLOB balances", () => {
  it.each(["sepolia", "live"] as const)(
    "uses the selected %s credential and exact raw units",
    async (network) => {
      const base = network === "live" ? mainnet : sepolia;
      transport.mockResolvedValue(
        response([{ token, wallet_balance: units, vault_available: "0" }]),
      );
      expect(await read(network)).toEqual({
        owner,
        chainId: network === "live" ? 1 : 11155111,
        wallet: { [token]: units },
        vault: { [token]: "0" },
      });
      expect(transport).toHaveBeenCalledTimes(1);
      expect(transport).toHaveBeenCalledWith(
        base + "/balances?owner_address=" + owner + "&include_zero=true",
        expect.objectContaining({
          redirect: "error",
          headers: {
            Authorization:
              "Bearer key:" + (network === "live" ? "live" : "test"),
          },
        }),
      );
    },
  );

  it("uses the wallet owner share when Sera also returns an associated smart account balance", async () => {
    transport.mockResolvedValue(
      response([
        {
          token,
          wallet_balance: "503",
          wallet_balance_owner: "500",
          wallet_balance_smart_account: "3",
          vault_available: "11",
        },
      ]),
    );
    await expect(read()).resolves.toMatchObject({
      wallet: { [token]: "500" },
      vault: { [token]: "11" },
    });
  });

  it.each([mainnet, "https://example.invalid/api/v1"])(
    "rejects a different base before reading credentials",
    async (base) => {
      await expect(
        getWidgetBalances("sepolia", base, owner, new AbortController().signal, "key:test"),
      ).rejects.toThrow("Unexpected Sera network");
      expect(transport).not.toHaveBeenCalled();
    },
  );

  it("makes no request without a browser wallet credential", async () => {
    await expect(getWidgetBalances("sepolia", sepolia, owner, new AbortController().signal, undefined)).resolves.toBeNull();
    expect(transport).not.toHaveBeenCalled();
  });

  it.each([401, 403])(
    "requires a new credential on CLOB %s, without a fallback",
    async (status) => {
      transport.mockResolvedValue(new Response(null, { status }));
      await expect(read()).resolves.toBeNull();
      expect(transport).toHaveBeenCalledTimes(1);
    },
  );

  it("preserves available vault funds when the CLOB cannot report wallet funds", async () => {
    transport.mockResolvedValue(
      response(
        [
          {
            token,
            wallet_balance: "0",
            vault_available: units,
            vault_total: "999",
          },
        ],
        false,
      ),
    );
    await expect(read()).resolves.toMatchObject({
      wallet: {},
      vault: { [token]: units },
    });
    expect(transport).toHaveBeenCalledTimes(1);
  });

  it("keeps independent fields when a token row is partial or outside uint256", async () => {
    transport.mockResolvedValue(
      response([
        { token, wallet_balance: "0", vault_available: "-1" },
        {
          token: otherToken,
          vault_available: "9",
          wallet_balance: (1n << 256n).toString(),
        },
      ]),
    );
    await expect(read()).resolves.toMatchObject({
      wallet: { [token]: "0" },
      vault: { [otherToken]: "9" },
    });
  });

  it("preserves exact reported balances when the other field is absent", async () => {
    const splitToken = "0x" + "ea".repeat(20);
    transport.mockResolvedValue(response([
      { token, wallet_balance: units },
      { token: otherToken, vault_available: "19" },
      { token: splitToken, wallet_balance_owner: "7", wallet_balance_smart_account: "3" },
    ]));
    await expect(read()).resolves.toEqual({
      owner, chainId: 11155111,
      wallet: { [token]: units, [splitToken]: "7" }, vault: { [otherToken]: "19" },
    });
  });

  it("retains registered-token balances when another row has an invalid address", async () => {
    transport.mockResolvedValue(response([
      { token: "", vault_available: "0", wallet_balance: "0" },
      { token, vault_available: "0", wallet_balance: "4200000" },
    ]));
    await expect(read()).resolves.toMatchObject({ wallet: { [token]: "4200000" } });
  });

  it("rejects another owner and upstream failures without using a second service", async () => {
    transport
      .mockResolvedValueOnce(response([], true, token))
      .mockResolvedValueOnce(new Response(null, { status: 503 }));
    await expect(read()).rejects.toThrow("Unexpected balance owner");
    await expect(read()).rejects.toThrow("unavailable");
    expect(transport).toHaveBeenCalledTimes(2);
  });

  it("rejects fractional and overflowing units", () => {
    for (const invalid of ["", "bad", "-1", "0.5", (1n << 256n).toString()]) {
      expect(balanceUnits.safeParse(invalid).success).toBe(false);
    }
    expect(balanceUnits.safeParse(((1n << 256n) - 1n).toString()).success).toBe(
      true,
    );
  });
});
