import { afterEach, expect, it, vi } from "vitest";
import { encodeFunctionData, erc20Abi, keccak256 } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import {
  reviewSeraTransaction,
  signAndSubmitSeraTransaction,
} from "../client/src/lib/sera-transaction";

const wallet = privateKeyToAccount(generatePrivateKey());
const token = "0x1111111111111111111111111111111111111111";
const recipient = "0x2222222222222222222222222222222222222222";
const units = 12n;
afterEach(() => vi.unstubAllGlobals());

function fixture(kind: "transfer" | "approval" = "transfer") {
  const data = encodeFunctionData({
    abi: erc20Abi,
    functionName: kind === "transfer" ? "transfer" : "approve",
    args: [recipient, units],
  });
  const unsigned = {
    type: "0x2",
    to: token,
    data,
    chainId: 11155111,
    value: "0x0",
    nonce: "0x3",
    gas: "0xc350",
    maxFeePerGas: "0x10000",
    maxPriorityFeePerGas: "0x100",
  };
  const tx = {
    type: "eip1559" as const,
    to: token as `0x${string}`,
    data,
    chainId: 11155111,
    nonce: 3,
    gas: 50000n,
    maxFeePerGas: 65536n,
    maxPriorityFeePerGas: 256n,
  };
  const transaction = reviewSeraTransaction(
    unsigned,
    "sepolia",
    kind,
    token,
    recipient,
    units,
  );
  const sign = async (override: Partial<typeof tx> = {}) =>
    wallet.signTransaction({ ...tx, ...override });
  function run(
    signTransaction: () => Promise<unknown>,
    onSigned: (h: string) => void,
    selection = { account: wallet.address as string, chain: "0xaa36a7" },
  ) {
    const request = vi.fn(async ({ method }: { method: string }) => {
      if (method === "wallet_switchEthereumChain") throw new Error("This wallet cannot switch chains");
      if (method === "eth_chainId") return selection.chain;
      if (method === "eth_accounts") return [selection.account];
      if (method === "eth_signTransaction") return signTransaction();
      throw new Error("Unexpected wallet method");
    });
    return signAndSubmitSeraTransaction({
      network: "sepolia",
      kind,
      transaction,
      owner: wallet.address,
      bearer: "mock-session",
      provider: { request },
      onSigned,
    });
  }
  return { unsigned, tx, run, sign };
}

it.each(["transfer", "approval"] as const)(
  "validates and sends signed %s bytes through the CLOB relay after saving the hash",
  async (kind) => {
    const f = fixture(kind);
    const raw = await f.sign();
    const saved = vi.fn();
    const upstream = vi.fn(async (url: string, init: RequestInit) => {
      expect(saved).toHaveBeenCalledWith(keccak256(raw));
      expect(url).toBe(
        "/api/integration-demo/sepolia/" +
          (kind === "transfer" ? "transfer/send" : "tx/send"),
      );
      expect(JSON.parse(String(init.body))).toEqual({ raw_tx: raw });
      expect(init.headers).toMatchObject({
        Authorization: "Bearer mock-session",
      });
      return Response.json({ tx_hash: keccak256(raw) });
    });
    vi.stubGlobal("fetch", upstream);
    expect(await f.run(async () => ({ raw }), saved)).toBe(keccak256(raw));
    expect(upstream).toHaveBeenCalledTimes(1);
  },
);

it("checks signed gas and nonce and stops unsupported wallets before any relay", async () => {
  const f = fixture();
  vi.stubGlobal("fetch", vi.fn());
  const saved = vi.fn();
  for (const changes of [
    { gas: 210000n },
    { nonce: 9 },
    { maxFeePerGas: 999999n },
  ]) {
    await expect(f.run(() => f.sign(changes), saved)).rejects.toThrow(
      "differs",
    );
  }
  await expect(
    f.run(async () => {
      throw Object.assign(new Error(), { code: 4200 });
    }, saved),
  ).rejects.toThrow("cannot sign raw");
  expect(saved).not.toHaveBeenCalled();
  expect(fetch).not.toHaveBeenCalled();
});

it.each(["account", "chain"] as const)("discards the raw signature if the wallet's %s changed", async field => {
  const f = fixture();
  const saved = vi.fn();
  const send = vi.fn();
  vi.stubGlobal("fetch", send);
  const selection = { account: wallet.address as string, chain: "0xaa36a7" };
  await expect(f.run(async () => {
    selection[field] = field === "chain" ? "0x1" : recipient;
    return f.sign();
  }, saved, selection)).rejects.toThrow("network shown in the review");
  expect(saved).not.toHaveBeenCalled();
  expect(send).not.toHaveBeenCalled();
});

it.each([
  [409, { code: "CLOB_CREDENTIAL_REQUIRED", submitted: false }, true],
  [401, { code: "PRIVY_TOKEN_INVALID", submitted: false }, false],
])("distinguishes a definitive transfer refusal (%s) from an unknown broadcast", async (status, body, walletAccessRequired) => {
  const f = fixture();
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json(body, { status })));
  const saved = vi.fn();
  const raw = await f.sign();
  await expect(f.run(async () => raw, saved)).rejects.toMatchObject({
    hash: keccak256(raw), walletAccessRequired, message: expect.stringContaining("was not sent"),
  });
  expect(saved).toHaveBeenCalledWith(keccak256(raw));
});

it.each([401, 409, 429, 502])("keeps an unmarked HTTP %s response ambiguous", async status => {
  const f = fixture();
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json({ error: "unavailable" }, { status })));
  await expect(f.run(f.sign, vi.fn())).rejects.toThrow("acknowledgment");
});

it("retains the expected signed hash on a missing or mismatched acknowledgment", async () => {
  const f = fixture();
  vi.stubGlobal(
    "fetch",
    vi.fn().mockResolvedValue(Response.json({ tx_hash: "0xdead" })),
  );
  const saved = vi.fn();
  await expect(f.run(f.sign, saved)).rejects.toThrow("acknowledgment");
  expect(saved).toHaveBeenCalledWith(keccak256(await f.sign()));
  expect(fetch).toHaveBeenCalledTimes(1);
});

it("refuses unsolicited calldata, currency, chain and incomplete fee data before signing", () => {
  const f = fixture();
  for (const changes of [
    { data: f.unsigned.data + "00" },
    { value: "0x1" },
    { chainId: 1 },
    { to: recipient },
    { nonce: undefined },
    { accessList: [{ address: token, storageKeys: [] }] },
  ]) {
    expect(() =>
      reviewSeraTransaction(
        { ...f.unsigned, ...changes },
        "sepolia",
        "transfer",
        token,
        recipient,
        units,
      ),
    ).toThrow();
  }
});
