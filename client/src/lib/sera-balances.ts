import { useEffect, useRef, useState } from "react";
import {
  enableSeraWalletAccess,
  finishPendingWalletLogout,
  listSeraWalletKeys,
  removeSeraWalletKey,
  resetSeraWalletAccess,
  WalletKeyLimitError,
  type WalletAccessRequest,
  type WalletProvider,
} from "./sera-wallet-access";
import { skipToken, useQuery, useQueryClient } from "@tanstack/react-query";
import type { WidgetNetwork } from "@shared/integration-widget";
import {
  widgetBalancesSchema,
  balanceUpstreamTimeoutMs,
} from "@shared/widget-balances";

export type BalanceStatus =
  | "guest"
  | "loading"
  | "ready"
  | "unavailable"
  | "credential-required";
class WalletBalanceReadError extends Error {}
const emptyBalances: ReadonlyMap<string, bigint> = new Map();

export function useSeraBalances(
  network: WidgetNetwork | null,
  session: {
    walletAddress?: string | null;
    ready: boolean;
    authenticated: boolean;
    getAccessToken?: () => Promise<string | null>;
    getWalletProvider?: (chainId: number, signal?: AbortSignal) => Promise<WalletProvider>;
  },
) {
  const owner =
    session.ready && session.authenticated
      ? session.walletAddress?.toLowerCase()
      : undefined;
  const client = useQueryClient();
  const query = useQuery({
    queryKey: ["widget-balances", network, owner],
    enabled: session.ready && session.authenticated && !!owner && !!network,
    queryFn: async ({ signal }) => {
      await finishPendingWalletLogout();
      const bearer = await session.getAccessToken?.();
      if (!network || !owner || !bearer)
        throw new Error("Wallet session unavailable.");
      const response = await fetch(
        `/api/integration-demo/${network}/balances?owner_address=${owner}`,
        {
          headers: { Accept: "application/json", Authorization: `Bearer ${bearer}` },
          credentials: "same-origin",
          signal: AbortSignal.any([
            signal,
            AbortSignal.timeout(balanceUpstreamTimeoutMs + 10_000),
          ]),
        },
      );
      if (response.status === 409) {
        const error = await response.json().catch(() => null);
        if (error?.code === "CLOB_CREDENTIAL_REQUIRED") return null;
      }
      if (!response.ok) {
        const message =
          response.status === 401
            ? "Your session expired. Log in again to view balances."
            : response.status === 403
              ? "Select the wallet linked to your signed-in account."
              : response.status === 429
                ? "Sera is busy. Try again shortly."
                : "Sera could not load wallet balances.";
        throw new WalletBalanceReadError(message);
      }
      const payload = await response.json().catch(() => null);
      signal.throwIfAborted();
      const result = widgetBalancesSchema.safeParse(payload);
      if (!result.success) {
        throw new WalletBalanceReadError("The wallet balance API returned an invalid response. Please try again.");
      }
      const snapshot = result.data;
      if (
        snapshot.owner !== owner ||
        snapshot.chainId !== (network === "sepolia" ? 11155111 : 1)
      )
        throw new Error("Unexpected wallet balance response.");
      return {
        wallet: new Map(
          Object.entries(snapshot.wallet).map(([address, raw]) => [
            address,
            BigInt(raw),
          ]),
        ),
        vault: new Map(
          Object.entries(snapshot.vault).map(([address, raw]) => [
            address,
            BigInt(raw),
          ]),
        ),
      };
    },
    staleTime: (entry) => entry.state.data === null ? 0 : 30_000,
    refetchInterval: 60_000,
    refetchOnWindowFocus: (query) =>
      query.state.data === null ? "always" : true,
    retry: false,
  });
  const balances =
    !query.isError && owner
      ? (query.data?.wallet ?? emptyBalances)
      : emptyBalances;
  const vaultBalances =
    !query.isError && owner
      ? (query.data?.vault ?? emptyBalances)
      : emptyBalances;
  function status(values: ReadonlyMap<string, bigint>): BalanceStatus {
    if (!session.ready) return "loading";
    if (!session.authenticated) return "guest";
    if (!owner || !network) return "unavailable";
    if (query.isPending) return "loading";
    if (!query.isError && query.data === null) return "credential-required";
    return values.size ? "ready" : "unavailable";
  }
  const scope = network + ":" + owner;
  const active = useRef<AbortController | null>(null);
  const [setup, setSetup] = useState({ scope: "", pending: false, error: "" });

  useEffect(() => {
    setSetup((current) =>
      current.scope && current.scope !== scope
        ? { scope: "", pending: false, error: "" }
        : current,
    );
    return () => {
      active.current?.abort();
      active.current = null;
    };
  }, [scope]);

  const [recoveryNote, setRecoveryNote] = useState({ scope: "", message: "" });
  const [replacement, setReplacement] = useState<{ scope: string; signal: AbortSignal } | null>(null);
  const limitQueryKey = ["wallet-key-limit", network, owner];
  const limitStorageKey = "serapay:wallet-key-limit:" + scope;
  const limit = useQuery({
    queryKey: limitQueryKey, queryFn: skipToken, staleTime: Infinity,
    initialData: () => { try { return sessionStorage.getItem(limitStorageKey) === "1"; } catch { return false; } },
  });
  function rememberLimit(reached: boolean) {
    client.setQueryData(limitQueryKey, reached);
    try {
      if (reached) sessionStorage.setItem(limitStorageKey, "1");
      else sessionStorage.removeItem(limitStorageKey);
    } catch { /* Keep the state in memory when browser storage is unavailable. */ }
  }
  const keyLimitReached = limit.data === true && query.data === null;
  useEffect(() => {
    if (limit.data && query.isSuccess && query.data !== null) rememberLimit(false);
  }, [scope, limit.data, query.isSuccess, query.data]);

  async function runAccess<T>(work: (input: WalletAccessRequest) => Promise<T>): Promise<T | undefined> {
    if (!network || !owner || !session.getAccessToken || !session.getWalletProvider || active.current) return;
    const request = new AbortController();
    active.current = request;
    setSetup({ scope, pending: true, error: "" });
    try {
      const provider = await session.getWalletProvider(network === "sepolia" ? 11155111 : 1, request.signal);
      request.signal.throwIfAborted();
      const value = await work({ network, owner, provider, getAccessToken: session.getAccessToken, signal: request.signal });
      request.signal.throwIfAborted();
      setSetup({ scope, pending: false, error: "" });
      return value;
    } catch (error) {
      if (!request.signal.aborted) {
        if (error instanceof WalletKeyLimitError) rememberLimit(true);
        setSetup({ scope, pending: false, error: error instanceof WalletKeyLimitError ? "" :
          error instanceof Error ? error.message : "Unable to update wallet access." });
      }
    } finally {
      if (active.current === request) active.current = null;
    }
  }

  async function refreshBalances(input: WalletAccessRequest) {
    input.signal.throwIfAborted();
    // Cancel a balance read started before this session was saved.
    await client.cancelQueries({ queryKey: ["widget-balances", input.network, input.owner], exact: true });
    input.signal.throwIfAborted();
    const refreshed = await query.refetch({ throwOnError: true });
    input.signal.throwIfAborted();
    if (refreshed.data === null) {
      const chain = input.network === "sepolia" ? "Sepolia" : "Ethereum mainnet";
      throw new Error(`Sera could not use the saved wallet access on ${chain}. Check that this site can store cookies and retry.`);
    }
    rememberLimit(false);
    void client.invalidateQueries({ queryKey: ["/merchant/sera-config"] });
  }

  async function enableAccess() {
    if (keyLimitReached) return;
    await runAccess(async input => {
      await enableSeraWalletAccess(input.network, input.owner, input.provider, input.getAccessToken, input.signal);
      await refreshBalances(input);
      setRecoveryNote({ scope, message: "" });
    });
  }

  async function listKeys() {
    return runAccess(async input => {
      const keys = await listSeraWalletKeys(input);
      input.signal.throwIfAborted();
      if (keys.length < 10) {
        setRecoveryNote({ scope, message: "A key slot is available. Enable balances to save access in this browser." });
        rememberLimit(false);
      }
      return keys;
    });
  }

  async function removeKey(id: string) {
    return runAccess(async input => {
      await removeSeraWalletKey(input, id);
      input.signal.throwIfAborted();
      setRecoveryNote({ scope, message: "Key removed. Enable balances to save a new key in this browser." });
      rememberLimit(false);
      return true;
    });
  }

  async function resetKeys(confirmRevokeAll: true) {
    if (!keyLimitReached) return;
    return runAccess(async input => {
      try {
        await resetSeraWalletAccess(input, confirmRevokeAll, count => {
          setReplacement({ scope, signal: input.signal });
          setRecoveryNote({ scope, message: count === 0
            ? "No access keys remained. Enable balances to save a key in this browser."
            : "Your access keys were reset. Enable balances to finish setting up this browser." });
          rememberLimit(false);
        });
        await refreshBalances(input);
        setRecoveryNote({ scope, message: "" });
        return true;
      } finally {
        setReplacement(current => current?.signal === input.signal ? null : current);
      }
    });
  }

  return {
    balances,
    vaultBalances,
    // An authenticated snapshot proves access even if no token amounts were reported.
    hasWalletAccess: owner && network && query.isSuccess ? query.data !== null : undefined,
    owner,
    network,
    keyLimitReached,
    listKeys,
    removeKey,
    resetKeys,
    replacingKeys: replacement?.scope === scope && !replacement.signal.aborted,
    recoveryNote: recoveryNote.scope === scope ? recoveryNote.message : "",
    cancelKeyReview: () => {
      if (active.current) {
        active.current.abort();
        active.current = null;
        setReplacement(null);
        setSetup({ scope, pending: false, error: "" });
      }
    },
    enableAccess:
      !keyLimitReached && session.getWalletProvider && session.getAccessToken && owner
        ? enableAccess
        : undefined,
    enabling: setup.scope === scope && setup.pending,
    setupError: setup.scope === scope ? setup.error : "",
    status: status(balances),
    vaultStatus: status(vaultBalances),
    readError:
      query.error instanceof WalletBalanceReadError
        ? query.error.message
        : null,
    fetching: query.isFetching,
    refetch: query.refetch,
  };
}
