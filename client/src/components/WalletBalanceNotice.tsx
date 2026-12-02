import { useEffect, useRef, useState } from "react";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "@/components/ui/dialog";
import type { useSeraBalances } from "@/lib/sera-balances";

export function WalletBalanceNotice({
  holdings,
  explainAccess = false,
}: {
  holdings: ReturnType<typeof useSeraBalances>;
  explainAccess?: boolean;
}) {
  const [promptScope, setPromptScope] = useState<string | null>(null);
  const enableButton = useRef<HTMLButtonElement>(null);
  const scope = holdings.network + ":" + holdings.owner;
  const needsAccess = holdings.status === "credential-required" && !!holdings.enableAccess;
  useEffect(() => { setPromptScope(null); }, [scope, needsAccess]);
  function dismissPrompt() {
    setPromptScope(null);
  }

  const label = holdings.network === "live" ? "Ethereum mainnet" : "Sepolia testnet";
  if (
    !holdings.network ||
    !holdings.owner ||
    (holdings.status !== "credential-required" &&
      holdings.status !== "unavailable")
  )
    return null;
  const owner = holdings.owner;
  const needed = holdings.status === "credential-required";
  return (
    <>
      {explainAccess && needsAccess && (
        <Dialog
          open={promptScope === scope}
          onOpenChange={(open) => {
            if (!open) dismissPrompt();
          }}
        >
          <DialogContent
            className="sera-access-dialog"
            showCloseButton={false}
            onCloseAutoFocus={(event) => {
              event.preventDefault();
              enableButton.current?.focus();
            }}
          >
            <DialogTitle>Enable Sera wallet access</DialogTitle>
            <DialogDescription>
              Sign to save access for this wallet on {label} in this browser. Switching back uses the saved key while it’s valid. This signature costs no gas.
            </DialogDescription>
            <div className="sera-access-account">
              <span>Wallet</span>
              <code>{owner}</code>
            </div>
            <div className="sera-access-actions">
              <button
                type="button"
                className="sera-access-later"
                onClick={dismissPrompt}
              >
                Keep browsing
              </button>
              <button
                type="button"
                className="sera-access-sign"
                onClick={() => {
                  dismissPrompt();
                  void holdings.enableAccess?.();
                }}
              >
                Sign and continue
              </button>
            </div>
          </DialogContent>
        </Dialog>
      )}
      <div className="sera-wallet-access" aria-live="polite">
        <div>
          <strong>Balances on {label}</strong>
          <p>
            <span title={owner}>
              {owner.slice(0, 6)}…{owner.slice(-4)}
            </span>
            {" · "}
            {needed
              ? holdings.enableAccess
                ? "Sign a gas-free message to see your balances."
                : "Reconnect this wallet to enable balances."
              : (holdings.readError ?? (holdings.hasWalletAccess
                ? "Wallet access is enabled. Sera has not reported wallet amounts."
                : "Sera could not load wallet balances."))}
          </p>
          {holdings.setupError && <p role="alert">{holdings.setupError}</p>}
        </div>
        {needed ? (
          holdings.enableAccess && (
            <button
              type="button"
              ref={enableButton}
              disabled={holdings.enabling}
              onClick={explainAccess ? () => setPromptScope(scope) : holdings.enableAccess}
            >
              {holdings.enabling ? "Waiting for wallet…" : "Enable balances"}
            </button>
          )
        ) : (
          <button
            type="button"
            disabled={holdings.fetching}
            onClick={() => void holdings.refetch()}
          >
            {holdings.fetching ? "Retrying…" : "Retry balances"}
          </button>
        )}
      </div>
    </>
  );
}
