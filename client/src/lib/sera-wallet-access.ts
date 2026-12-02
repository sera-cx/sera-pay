import { assertSeraSigner, selectSeraChain, type SeraWalletProvider } from "./sera-signer";
import { isAddress, zeroAddress } from "viem";
import type { WidgetNetwork } from "@shared/integration-widget";

export type WalletProvider = SeraWalletProvider;

export async function signSeraWalletAccess(
  network: WidgetNetwork,
  owner: string,
  provider: WalletProvider,
  signal?: AbortSignal,
) {
  const path = "/api/integration-demo/" + network;
  const timeout = AbortSignal.timeout(12000);
  const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
  const [configResponse, timeResponse] = await Promise.all([
    fetch(path + "/config", {
      credentials: "omit",
      signal: requestSignal,
    }),
    fetch(path + "/system/time", {
      credentials: "omit",
      signal: requestSignal,
    }),
  ]);
  if (!configResponse.ok || !timeResponse.ok)
    throw new Error("Sera signing configuration is unavailable.");
  const [config, time] = await Promise.all([
    configResponse.json().catch(() => null),
    timeResponse.json().catch(() => null),
  ]);
  const chain = network === "sepolia" ? 11155111 : 1;
  const domain = config?.eip712_domain;
  if (
    config?.chain_id !== chain ||
    domain?.chainId !== chain ||
    domain?.name !== "Sera" ||
    domain?.version !== "1" ||
    !isAddress(domain?.verifyingContract ?? "") ||
    domain.verifyingContract.toLowerCase() === zeroAddress ||
    (typeof config.sera_address !== "string" || domain.verifyingContract.toLowerCase() !== config.sera_address.toLowerCase()) ||
    !Number.isSafeInteger(time?.timestamp) ||
    time.timestamp <= 0
  )
    throw new Error("Sera returned an unexpected signing network or domain.");

  async function walletRequest(
    input: Parameters<WalletProvider["request"]>[0],
  ) {
    try {
      return await provider.request(input);
    } catch (error) {
      if (
        error &&
        typeof error === "object" &&
        "code" in error &&
        Number(error.code) === 4001
      ) {
        throw new Error(
          "Wallet access was canceled. You can enable balances when ready.",
        );
      }
      throw new Error(
        "Check the account and network in your wallet, then try again.",
      );
    }
  }
  signal?.throwIfAborted();
  const wallet = { request: walletRequest };
  await selectSeraChain(wallet, chain);
  await assertSeraSigner(wallet, owner, chain, signal, "Select the signed-in wallet and the requested network.");
  const typed = {
    domain,
    types: {
      EIP712Domain: [
        { name: "name", type: "string" },
        { name: "version", type: "string" },
        { name: "chainId", type: "uint256" },
        { name: "verifyingContract", type: "address" },
      ],
      ManageApiKey: [
        { name: "owner", type: "address" },
        { name: "action", type: "string" },
        { name: "timestamp", type: "uint256" },
      ],
    },
    primaryType: "ManageApiKey",
    message: { owner, action: "create", timestamp: time.timestamp },
  };
  signal?.throwIfAborted();
  const signature = await walletRequest({
    method: "eth_signTypedData_v4",
    params: [owner, JSON.stringify(typed)],
  });
  signal?.throwIfAborted();
  if (typeof signature !== "string" || !/^0x[0-9a-f]+$/i.test(signature))
    throw new Error("Your wallet did not return a signature.");
  await assertSeraSigner(wallet, owner, chain, signal, "Your wallet changed during signing. Select the wallet and try again.");
  return { timestamp: time.timestamp as number, signature };
}

export async function enableSeraWalletAccess(
  network: WidgetNetwork,
  owner: string,
  provider: WalletProvider,
  getAccessToken: () => Promise<string | null>,
  signal: AbortSignal,
) {
  signal = AbortSignal.any([signal, signingSession.signal]);
  await finishPendingWalletLogout();
  signal.throwIfAborted();
  const accessToken = await getAccessToken();
  if (!accessToken) throw new Error("Your session expired. Log in again.");
  const { signature, timestamp } = await signSeraWalletAccess(
    network,
    owner,
    provider,
    signal,
  );
  signal.throwIfAborted();
  const response = await fetch(`/api/integration-demo/${network}/wallet-session`, {
    method: "POST",
    credentials: "same-origin",
    headers: { "Content-Type": "application/json", Authorization: "Bearer " + accessToken },
    body: JSON.stringify({
      owner,
      action: "create",
      timestamp,
      signature,
      label: network === "sepolia" ? "SeraPay Sepolia wallet access" : "SeraPay Ethereum mainnet wallet access",
    }),
    signal: AbortSignal.any([signal, AbortSignal.timeout(20000)]),
  });
  const result = await response.json().catch(() => null);
  if (response.status === 400 && result?.code === "WALLET_SIGNATURE_EXPIRED")
    throw new Error("The wallet access signature expired. Sign a fresh request.");
  if (response.status === 401) {
    if (result?.code === "WALLET_SIGNATURE_INVALID")
      throw new Error("Sera rejected the wallet access signature on " + (network === "sepolia" ? "Sepolia" : "Ethereum mainnet") + ". You are still logged in.");
    if (result?.code === "PRIVY_TOKEN_INVALID" || result?.code === "PRIVY_TOKEN_MISSING")
      throw new Error("Your session expired. Log in again.");
    throw new Error("Sera could not authorize wallet access. Check the selected wallet and network, then sign a fresh request.");
  }
  if (response.status === 403 && result?.code === "PRIVY_WALLET_MISMATCH")
    throw new Error("Select a wallet linked to your signed-in account.");
  if (response.status === 409 && result?.code === "WALLET_KEY_LIMIT")
    throw new Error("This wallet has reached its API key limit on this network. Use a browser where wallet access is already enabled, or remove an unused key in your Sera account.");
  if (response.status === 409 && result?.code === "WALLET_SIGNATURE_USED")
    throw new Error("This wallet access signature was already used. Request a fresh signature.");
  if (result?.errorCode === "invalid_config")
    throw new Error("Wallet access is unavailable on this instance.");
  if (
    !response.ok ||
    result?.network !== network ||
    result?.chainId !== (network === "sepolia" ? 11155111 : 1) ||
    typeof result?.ownerAddress !== "string" ||
    result.ownerAddress.toLowerCase() !== owner.toLowerCase() ||
    result.config?.walletAccess?.[network] !== true
  ) {
    throw new Error(
      "Sera could not enable balances for this wallet. Try again.",
    );
  }
}

const pendingLogoutKey = "serapay:pending-wallet-session-logout";
let memoryOnlyLogout = false;
let clearing: Promise<void> | undefined;
let signingSession = new AbortController();

// Sign out locally even while offline. Only a cleanup flag survives a failed request.
export function clearSeraWalletSession(): Promise<void> {
  signingSession.abort();
  signingSession = new AbortController();
  try {
    localStorage.setItem(pendingLogoutKey, "1");
    memoryOnlyLogout = false;
  } catch {
    memoryOnlyLogout = true;
  }
  return finishPendingWalletLogout();
}

function needsWalletLogout() {
  if (memoryOnlyLogout) return true;
  try { return localStorage.getItem(pendingLogoutKey) === "1"; } catch { return false; }
}

export function finishPendingWalletLogout(): Promise<void> {
  if (clearing) return clearing;
  if (!needsWalletLogout()) return Promise.resolve();

  async function removeCookies() {
    // Another tab can finish the logout and start a fresh session while we wait.
    if (!needsWalletLogout()) return;
    const response = await fetch("/api/integration-demo/wallet-session", {
      method: "DELETE",
      credentials: "same-origin",
      cache: "no-store",
      signal: AbortSignal.timeout(5000),
    });
    if (response.status !== 204) throw new Error("Wallet access will clear when the server is reachable.");
    memoryOnlyLogout = false;
    try { localStorage.removeItem(pendingLogoutKey); } catch { /* Storage may be disabled. */ }
  }

  const locks = globalThis.navigator?.locks;
  const work = locks ? locks.request(pendingLogoutKey, removeCookies) : removeCookies();
  clearing = Promise.resolve(work).finally(() => { clearing = undefined; });
  return clearing;
}
