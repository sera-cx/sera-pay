import React, { useEffect, useRef, useState } from "react";
import { getEmbeddedConnectedWallet, useActiveWallet, useCreateWallet, usePrivy, useWallets } from "@privy-io/react-auth";
import { ArrowDownToLine } from "lucide-react";
import { isAddressEqual, parseUnits, type Address } from "viem";
import { amountLabel, checkoutTarget, isCheckoutUsdc, readCheckoutBalance, verifyFundingLink } from "@/lib/checkout-funding";
import type { Stablecoin } from "@/lib/stablecoins";

type FundingForm = typeof import("./SpiceFunding").default;

type Props = {
  encoded: string;
  demo?: boolean;
  chainId: number;
  payer: string;
  coin: Stablecoin | null;
  coins: Stablecoin[];
  onSelect: (coin: Stablecoin) => void;
  amount: string | null;
  balance: string | null;
  disabled: boolean;
  conversion: boolean;
  onRefresh: () => void;
  retainPayer?: (address: Address) => void;
  onOpenChange: (open: boolean) => void;
};

export function CheckoutFunding(props: Props) {
  const { payer, encoded, amount, coin, chainId } = props;
  if (chainId !== 1 || !coin || !encoded || !payer) return null;
  if (!isCheckoutUsdc(coin)) {
    const usdc = props.coins.find(isCheckoutUsdc);
    if (!usdc || !amount || props.disabled) return null;
    return <button type="button" onClick={() => props.onSelect(usdc)}
      className="mb-3 w-full rounded-xl border border-emerald-200 bg-emerald-50 p-3 text-sm font-semibold text-emerald-900">
      Switch to USDC for Spice Flow
    </button>;
  }
  return <FundingButton key={encoded + payer.toLowerCase()} {...props} target={checkoutTarget(payer, amount)} />;
}

function FundingButton({ target, encoded, demo = false, disabled, conversion, balance, onRefresh, onOpenChange, retainPayer }:
    Props & { target: ReturnType<typeof checkoutTarget> }) {
  const { ready, authenticated, user } = usePrivy();
  const { wallets, ready: walletsReady } = useWallets();
  const { createWallet } = useCreateWallet();
  const { setActiveWallet } = useActiveWallet();
  const [order, setOrder] = useState<{ payer: Address; units: bigint; balance: bigint; Form: FundingForm } | null>(null);
  const [checking, setChecking] = useState(false);
  const [error, setError] = useState("");
  const [funded, setFunded] = useState<bigint>();
  const inFlight = useRef(false);
  const current = useRef(true);
  const payerWallet = wallets.find(w => w.address.toLowerCase() === target?.payer);
  const embedded = getEmbeddedConnectedWallet(wallets);
  const linked = user?.linkedAccounts.some(a => a.type === "wallet" && a.chainType === "ethereum" && a.connectorType === "embedded");
  const shownBalance = balance && /^\d+(?:\.\d{1,6})?$/.test(balance) ? parseUnits(balance, 6) : undefined;

  useEffect(() => {
    current.current = true;
    return () => { current.current = false; onOpenChange(false); };
  }, [onOpenChange]);

  async function verifyPayer() {
    if (!target || !payerWallet || !current.current) throw new Error("Reconnect the checkout wallet.");
    const provider = await payerWallet.getEthereumProvider();
    const addresses = await provider.request({ method: "eth_accounts" });
    if (!Array.isArray(addresses) || addresses[0]?.toLowerCase() !== target.payer) {
      throw new Error("Select the wallet shown at checkout before funding.");
    }
    await verifyFundingLink(encoded, demo);
  }

  async function start() {
    if (!target || !payerWallet || inFlight.current || disabled) return;
    inFlight.current = true;
    setChecking(true);
    setError("");
    onOpenChange(true);
    try {
      const [, live, module] = await Promise.all([verifyPayer(), readCheckoutBalance(target.payer), import("./SpiceFunding")]);
      if (!current.current) return;
      if (live >= target.units) {
        onRefresh();
        onOpenChange(false);
        setFunded(target.units);
        return;
      }
      // Creating the routing wallet can reorder Privy wallets. Preserve the original checkout payer.
      retainPayer?.(target.payer);
      if (!embedded && !linked) {
        await createWallet();
        if (!current.current) return;
      }
      setActiveWallet(payerWallet);
      setOrder({ ...target, balance: live, Form: module.default });
    } catch (cause) {
      if (!current.current) return;
      setError(cause instanceof Error && /^(Select the wallet|Could not verify|This payment link|Reconnect the checkout)/.test(cause.message)
        ? cause.message : "Could not prepare funding. Check your wallet and connection, then try again.");
      onOpenChange(false);
    } finally {
      inFlight.current = false;
      setChecking(false);
    }
  }

  function close() {
    setOrder(null);
    onOpenChange(false);
    onRefresh();
  }

  if (order) {
    const changed = !target || target.units !== order.units || !isAddressEqual(target.payer, order.payer);
    return <order.Form order={order} disabled={disabled || !payerWallet || !ready || !authenticated || !walletsReady}
        changed={changed} conversion={conversion} verifyLink={verifyPayer}
        onClose={close} onFunded={() => { setFunded(order.units); close(); }} />;
  }
  if (funded && target && funded === target.units && (shownBalance == null || shownBalance >= target.units)) {
    return <p role="status" className="mb-3 text-sm font-medium text-emerald-800">Wallet funded. Review and confirm the payment below.</p>;
  }
  if (!checking && (!target || !ready || !authenticated || !walletsReady || !payerWallet ||
      (shownBalance != null && shownBalance >= target.units))) return null;

  return <div className="mb-3">
    <button type="button" onClick={start} disabled={checking || disabled}
      className="flex w-full items-center justify-center gap-2 rounded-xl border border-emerald-200 bg-emerald-50 px-3 py-3 text-sm font-semibold text-emerald-900 disabled:opacity-60">
      <ArrowDownToLine size={17} aria-hidden />{checking ? "Checking wallet…" : "Fund with Spice Flow"}
    </button>
    <p className="mt-1.5 text-center text-xs text-gray-600">
      {target && shownBalance != null && target.units > shownBalance
        ? "Add " + amountLabel(target.units - shownBalance) + " USDC on Ethereum from another balance."
        : "Use another balance to add USDC on Ethereum."}
      {!embedded && !linked ? " Creates a linked funding wallet." : ""}
    </p>
    {error && <p role="alert" className="mt-2 text-xs text-red-700">{error}</p>}
  </div>;
}
