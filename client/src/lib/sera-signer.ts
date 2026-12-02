export type SeraWalletProvider = {
  request(input: { method: string; params?: any[] }): Promise<unknown>;
};

function matchesChain(value: unknown, expected: number) {
  if (typeof value === "number") return Number.isSafeInteger(value) && value === expected;
  return typeof value === "string" && /^0x[0-9a-f]+$/i.test(value) && Number(value) === expected;
}

// Privy binds a provider instance to its chain. After switching the connected
// wallet, retrieve the provider again before requesting a signature.
export async function getSeraWalletProvider(wallet: {
  getEthereumProvider(): Promise<SeraWalletProvider>;
  switchChain(chainId: number): Promise<void>;
  walletClientType?: string;
}, chainId: number, signal?: AbortSignal) {
  signal?.throwIfAborted();
  const current = await wallet.getEthereumProvider();
  if (matchesChain(await current.request({ method: "eth_chainId" }), chainId)) return current;
  signal?.throwIfAborted();
  await wallet.switchChain(chainId);
  signal?.throwIfAborted();
  const switched = await wallet.getEthereumProvider();
  if (matchesChain(await switched.request({ method: "eth_chainId" }), chainId)) return switched;
  if (wallet.walletClientType === "privy") {
    // An embedded wallet updates its connected-wallet snapshot on the next
    // React render. Bind this newly created provider to the requested chain too.
    signal?.throwIfAborted();
    await switched.request({ method: "wallet_switchEthereumChain", params: [{ chainId: "0x" + chainId.toString(16) }] });
    if (matchesChain(await switched.request({ method: "eth_chainId" }), chainId)) return switched;
  }
  throw new Error("Your wallet is still on another network. Switch to the network shown and try again.");
}

export async function selectSeraChain(provider: SeraWalletProvider, chainId: number) {
  const chain = await provider.request({ method: "eth_chainId" });
  if (!matchesChain(chain, chainId)) {
    await provider.request({
      method: "wallet_switchEthereumChain",
      params: [{ chainId: "0x" + chainId.toString(16) }],
    });
  }
}

export async function assertSeraSigner(
  provider: SeraWalletProvider,
  owner: string,
  chainId: number,
  signal?: AbortSignal,
  message = "Select the wallet and Ethereum network shown in the review.",
) {
  signal?.throwIfAborted();
  const [accounts, chain] = await Promise.all([
    provider.request({ method: "eth_accounts" }),
    provider.request({ method: "eth_chainId" }),
  ]);
  signal?.throwIfAborted();
  if (!Array.isArray(accounts) || typeof accounts[0] !== "string" ||
      accounts[0].toLowerCase() !== owner.toLowerCase() || !matchesChain(chain, chainId)) {
    throw new Error(message);
  }
}
