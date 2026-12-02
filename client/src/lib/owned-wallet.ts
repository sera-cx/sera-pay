type WalletIdentity = {
  address?: string;
  type?: string;
  chainType?: string;
  walletClientType?: string;
  connectorType?: string;
};

type WalletUser = {
  wallet?: WalletIdentity;
  linkedAccounts?: readonly WalletIdentity[];
};

function addressOf(wallet?: WalletIdentity): string | null {
  const address = wallet?.address;
  if ((wallet?.chainType && wallet.chainType !== "ethereum") || !address
    || !/^0x[0-9a-fA-F]{40}$/.test(address) || /^0x0{40}$/i.test(address)) return null;
  return address.toLowerCase();
}

function isEmbedded(wallet: WalletIdentity) {
  return /privy|embedded/i.test([wallet.walletClientType, wallet.connectorType].join(" "));
}

/** Use the same Privy-owned address for display, Sera credentials and signing. */
export function getOwnedWalletSelection<T extends WalletIdentity>(user: WalletUser | null | undefined, wallets: readonly T[], activeAddress?: string) {
  const identities = new Map<string, WalletIdentity>();
  const primary = addressOf(user?.wallet);
  if (primary && user?.wallet) identities.set(primary, user.wallet);
  for (const account of user?.linkedAccounts ?? []) {
    if (account.type !== "wallet") continue;
    const address = addressOf(account);
    if (address) identities.set(address, account);
  }
  const choices = Array.from(identities, ([address, account]) => {
    const connected = wallets.find(wallet => addressOf(wallet) === address);
    const embedded = isEmbedded(account) || Boolean(connected && isEmbedded(connected));
    return {
      address, connected,
      kind: embedded ? "privy" as const : "external" as const,
      walletType: embedded ? "privy" : (connected?.walletClientType || account.walletClientType ||
        connected?.connectorType || account.connectorType || "external").toLowerCase().replace(/[^a-z0-9_-]/g, "").slice(0, 32),
    };
  });
  const active = choices.find(choice => choice.connected && choice.address === activeAddress?.toLowerCase());
  const loginWallet = choices.find(choice => choice.address === primary);
  const embeddedLogin = user?.linkedAccounts?.some(account =>
    account.type && (["email", "phone", "passkey", "farcaster", "telegram"].includes(account.type) || account.type.endsWith("_oauth")),
  );
  const selected = active
    ?? (embeddedLogin ? loginWallet ?? choices.find(choice => choice.kind === "privy") : undefined)
    ?? (loginWallet?.connected && loginWallet.kind === "external" ? loginWallet : undefined)
    ?? choices.find(choice => choice.connected && choice.kind === "external")
    ?? choices.find(choice => choice.connected)
    ?? choices.find(choice => choice.kind === "external")
    ?? choices[0] ?? null;
  return { selected, choices };
}
