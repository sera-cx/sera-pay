import { useEffect, useRef, useState } from "react";
import { createPortal, flushSync } from "react-dom";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "@/components/ui/dialog";
import type { WalletKeyInfo } from "@shared/demo/wallet-access";
import type { useSeraBalances } from "@/lib/sera-balances";

type Holdings = ReturnType<typeof useSeraBalances>;

function KeyLimitNotice({ holdings, networkName }: { holdings: Holdings; networkName: string }) {
  const [open, setOpen] = useState(false);
  const [keys, setKeys] = useState<WalletKeyInfo[]>();
  const [selected, setSelected] = useState<WalletKeyInfo>();
  const trigger = useRef<HTMLButtonElement>(null);
  const [waitingForWallet, setWaitingForWallet] = useState(false);
  const signing = useRef(false);
  const view = useRef(0);
  function changeOpen(next: boolean) {
    if (!next) holdings.cancelKeyReview();
    view.current++;
    signing.current = false;
    setWaitingForWallet(false);
    setOpen(next);
    setKeys(undefined);
    setSelected(undefined);
  }
  async function signKeyAction() {
    if (signing.current) return;
    signing.current = true;
    const current = view.current;
    // Privy portals its signature confirmation outside our dialog. Release the
    // modal focus trap and inert layer before handing control to any wallet.
    flushSync(() => setWaitingForWallet(true));
    try {
      if (selected) {
        if (await holdings.removeKey(selected.id) && view.current === current) changeOpen(false);
      } else {
        const list = await holdings.listKeys();
        if (view.current === current && list) setKeys(list);
      }
    } finally {
      if (view.current === current) {
        signing.current = false;
        setWaitingForWallet(false);
      }
    }
  }
  return <>
    <div className="sera-wallet-access" aria-live="polite">
      <div><strong>Wallet access limit on {networkName}</strong>
        <p>This wallet has 10 access keys. To enable this browser, remove one you no longer use.</p></div>
      <button type="button" ref={trigger} onClick={() => changeOpen(true)}>Review access keys</button>
    </div>
    {waitingForWallet && createPortal(
      <div className="sera-access-wait">
        <div className="sera-access-wait-card">
          <strong role="status">Waiting for your wallet on {networkName}…</strong>
          <button type="button" className="sera-access-later" onClick={() => changeOpen(false)}>Cancel request</button>
        </div>
      </div>, document.body)}
    {!waitingForWallet && <Dialog open={open} onOpenChange={next => { if (!signing.current) changeOpen(next); }}>
      <DialogContent className="sera-access-dialog" onCloseAutoFocus={event => {
        event.preventDefault();
        if (!signing.current) trigger.current?.focus();
      }}>
        <DialogTitle>{selected ? "Remove this access key?" : "Review access keys"}</DialogTitle>
        <DialogDescription>
          {selected ? "Apps and browsers using this key will lose access. Your funds and other keys are unaffected." :
            keys ? "Choose an unused key to review before removal." : "Sign a gas-free message to view the keys for this wallet. You choose which key to remove."}
        </DialogDescription>
        <div className="sera-access-account"><strong>{networkName}</strong><code>{holdings.owner}</code></div>
        {selected ? <div className="sera-access-key"><strong>{selected.label || "Unlabeled key"}</strong><code>…{selected.id.slice(-8)}</code></div> :
          keys && <ul className="sera-access-keys">{keys.map(key =>
            <li key={key.id}><button type="button" onClick={() => setSelected(key)}>
              <strong>{key.label || "Unlabeled key"}</strong><code>…{key.id.slice(-8)}</code>
              {key.createdAt && <small>Created {new Date(key.createdAt).toLocaleString()}</small>}
              {key.lastUsedAt && <small>Last used {new Date(key.lastUsedAt).toLocaleString()}</small>}
            </button></li>)}</ul>}
        {holdings.setupError && <p role="alert">{holdings.setupError}</p>}
        <div className="sera-access-actions">
          <button className="sera-access-later" type="button" onClick={() => changeOpen(false)}>Keep browsing</button>
          {selected && <button type="button" className="sera-access-later" onClick={() => setSelected(undefined)}>Back to keys</button>}
          {(selected || !keys) && <button type="button" className="sera-access-sign" disabled={holdings.enabling} onClick={signKeyAction}>
            {selected ? "Sign to remove key" : "Sign to view keys"}
          </button>}
        </div>
      </DialogContent>
    </Dialog>}
  </>;
}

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
  if (holdings.keyLimitReached) return <KeyLimitNotice key={scope} holdings={holdings} networkName={label} />;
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
                ? holdings.recoveryNote || "Sign a gas-free message to see your balances."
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
