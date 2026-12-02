import { describe, expect, it, vi } from "vitest";
import { getSeraWalletProvider } from "../client/src/lib/sera-signer";

function provider(chainId: number) {
  return { request: vi.fn(async ({ method }: { method: string }) => {
    if (method === "eth_chainId") return "0x" + chainId.toString(16);
    throw new Error("Unexpected signing request in provider selection");
  }) };
}

describe("Privy provider selection for Sera", () => {
  it("reacquires the provider bound to the selected network in both directions", async () => {
    const live = provider(1);
    const sepolia = provider(11155111);
    const wallet = {
      current: live,
      async getEthereumProvider() { return this.current; },
      switchChain: vi.fn(async (target: number) => {
        wallet.current = target === 1 ? live : sepolia;
      }),
    };
    expect(await getSeraWalletProvider(wallet, 11155111)).toBe(sepolia);
    expect(await getSeraWalletProvider(wallet, 11155111)).toBe(sepolia);
    expect(await getSeraWalletProvider(wallet, 1)).toBe(live);
    expect(wallet.switchChain.mock.calls).toEqual([[11155111], [1]]);
  });

  it("binds an embedded provider created before the SDK has published its new wallet snapshot", async () => {
    const first = provider(1);
    let snapshotChain = "0x1";
    const embedded = { request: vi.fn(async ({ method, params }: { method: string; params?: any[] }) => {
      if (method === "eth_chainId") return snapshotChain;
      if (method === "wallet_switchEthereumChain") { snapshotChain = params?.[0].chainId; return null; }
      throw new Error("Unexpected signing request in provider selection");
    }) };
    const wallet = {
      walletClientType: "privy",
      getEthereumProvider: vi.fn().mockResolvedValueOnce(first).mockResolvedValueOnce(embedded),
      switchChain: vi.fn(async () => {}),
    };
    expect(await getSeraWalletProvider(wallet, 11155111)).toBe(embedded);
    expect(wallet.switchChain.mock.calls).toEqual([[11155111]]);
    expect(snapshotChain).toBe("0xaa36a7");
  });

  it("stops if the wallet declines or still supplies the previous network", async () => {
    const previous = provider(1);
    const wallet = {
      getEthereumProvider: async () => previous,
      switchChain: vi.fn(async (_chainId: number) => {}),
    };
    await expect(getSeraWalletProvider(wallet, 11155111)).rejects.toThrow("still on another network");
    wallet.switchChain.mockRejectedValueOnce(new Error("Switch declined"));
    await expect(getSeraWalletProvider(wallet, 11155111)).rejects.toThrow("Switch declined");
    expect(previous.request.mock.calls.every(([input]) => input.method === "eth_chainId")).toBe(true);
  });
});
