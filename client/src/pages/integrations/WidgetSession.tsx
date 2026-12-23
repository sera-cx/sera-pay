import { createContext, useContext, useState, type ReactNode } from "react";
import { useActiveWallet, useLogin, usePrivy, useWallets } from "@privy-io/react-auth";
import { useQueryClient } from "@tanstack/react-query";
import { getOwnedWalletSelection } from "@/lib/owned-wallet";
import type { SeraLoginMethod } from "@/lib/privy-config";
import { getSeraWalletProvider, type SeraWalletProvider } from "@/lib/sera-signer";
import { clearSeraWalletSession } from "@/lib/sera-wallet-access";
import { clearStoredDashboardAuth } from "@/lib/api";

type WidgetSession = {
  ready: boolean;
  authenticated: boolean;
  walletAddress: string | null;
  supportsRawSigning?: boolean;
  walletChoices?: { address: string; label: string; select: () => void; supportsRawSigning?: boolean }[];
  login?: (methods?: SeraLoginMethod[]) => void;
  logout?: () => void;
  getAccessToken?: () => Promise<string | null>;
  getWalletProvider?: (chainId: number, signal?: AbortSignal) => Promise<SeraWalletProvider>;
  error?: string;
};

const WidgetSessionContext = createContext<WidgetSession>({
  ready: true,
  authenticated: false,
  walletAddress: null,
});

export function WidgetSessionProvider({ children }: { children: ReactNode }) {
  const {
    ready: privyReady,
    authenticated,
    user,
    logout: privyLogout,
    getAccessToken,
  } = usePrivy();
  const { wallets, ready: walletsReady } = useWallets();
  const { wallet: activePrivyWallet, setActiveWallet } = useActiveWallet();
  const ready = privyReady && (!authenticated || walletsReady);
  const queryClient = useQueryClient();
  const [error, setError] = useState("");
  const [signingOut, setSigningOut] = useState(false);
  const { login: privyLogin } = useLogin({
    onComplete: () => setError(""),
    onError: (code) => {
      if (code !== "exited_auth_flow") {
        setError("Login could not be completed. Please try again.");
      }
    },
  });
  const signedIn = ready && authenticated && !signingOut;
  const { selected, choices } = getOwnedWalletSelection(signedIn ? user : null, wallets, activePrivyWallet?.address);
  // Privy's embedded Ethereum provider implements eth_signTransaction. An
  // ordinary EIP-1193 connection alone does not establish that capability.
  const supportsRawSigning = (wallet?: typeof wallets[number]) =>
    wallet?.walletClientType === "privy" && wallet.connectorType === "embedded";
  const walletChoices = choices.flatMap(({ connected, address, kind }) =>
    connected ? [{
      address,
      supportsRawSigning: supportsRawSigning(connected),
      label: kind === "privy" ? "Embedded wallet" : "External wallet",
      select: () => setActiveWallet(connected),
    }] : [],
  );
  const connected = selected?.connected;
  const walletAddress = selected?.address ?? null;

  function login(methods?: SeraLoginMethod[]) {
    if (!ready || authenticated || signingOut) return;
    setError("");
    try {
      privyLogin(methods ? { loginMethods: methods } : undefined);
    } catch {
      setError("Login could not be completed. Please try again.");
    }
  }

  async function logout() {
    if (!authenticated || signingOut) return;
    setSigningOut(true);
    setError("");
    try {
      void clearSeraWalletSession().catch(() => undefined);
      clearStoredDashboardAuth();
      queryClient.clear();
      await privyLogout();
    } catch {
      setError("Logout could not be completed. Please try again.");
    } finally {
      setSigningOut(false);
    }
  }

  return (
    <WidgetSessionContext.Provider
      value={{
        ready: ready && !signingOut,
        authenticated: signedIn,
        walletAddress,
        supportsRawSigning: supportsRawSigning(connected),
        walletChoices,
        login,
        logout,
        getAccessToken,
        getWalletProvider: signedIn && connected ? (chainId, signal) => getSeraWalletProvider(connected, chainId, signal) : undefined,
        error,
      }}
    >
      {children}
    </WidgetSessionContext.Provider>
  );
}

export function useWidgetSession() {
  return useContext(WidgetSessionContext);
}
