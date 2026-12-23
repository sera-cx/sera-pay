import React, { useLayoutEffect, useRef, useState } from "react";
import { getEmbeddedConnectedWallet, useActiveWallet, useCreateWallet, usePrivy, useWallets } from "@privy-io/react-auth";
import { ArrowDownToLine } from "lucide-react";
import { parseUnits, type Address } from "viem";
import {
  amountLabel, checkoutTarget, isCheckoutUsdc, readCheckoutBalance, readCheckoutGas,
  verifyFundingLink, type CheckoutGas, type QuoteRefresh,
} from "@/lib/checkout-funding";
import { getOwnedWalletSelection } from "@/lib/owned-wallet";
import type { Stablecoin } from "@/lib/stablecoins";

type Props = {
  encoded: string;
  demo?: boolean;
  supportsRawSigning?: boolean;
  refreshQuote?: QuoteRefresh;
  chainId: number;
  payer: string;
  coin: Stablecoin | null;
  coins: Stablecoin[];
  onSelect: (coin: Stablecoin) => void;
  amount: string | null;
  receiveAmount?: string;
  balance: string | null;
  disabled: boolean;
  conversion: boolean;
  verifyAccess?: () => Promise<{ maximumPayAmount: string; receiveAmount?: string } | undefined>;
  onRefresh: () => void;
  retainPayer?: (address?: Address) => void;
  onOpenChange: (open: boolean) => void;
};

type Order = {
  payer: Address;
  units: bigint;
  maximum: bigint;
  balance: bigint;
  gas?: CheckoutGas;
  terms: string;
  Form: typeof import("./SpiceFunding").default;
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
  return <FundingButton key={encoded + payer.toLowerCase()} {...props} />;
}

function FundingButton({ payer, amount, encoded, demo = false, disabled, conversion, coin, receiveAmount, verifyAccess,
  balance, onRefresh, onOpenChange, retainPayer, refreshQuote, supportsRawSigning }: Props) {
  const { ready, authenticated, user } = usePrivy();
  const { wallets, ready: walletsReady } = useWallets();
  const { createWallet } = useCreateWallet();
  const { wallet: active, setActiveWallet } = useActiveWallet();
  const [order, setOrder] = useState<Order | null>(null);
  const [checking, setChecking] = useState(false);
  const [error, setError] = useState("");
  const [funded, setFunded] = useState<bigint>();
  const inFlight = useRef(false);
  const target = checkoutTarget(payer, amount);
  const owned = getOwnedWalletSelection(user, wallets, active?.address);
  const payerWallet = owned.choices.find(w => w.address === target?.payer)?.connected;
  const embedded = getEmbeddedConnectedWallet(wallets);
  const linked = user?.linkedAccounts.some(a => a.type === "wallet" && a.chainType === "ethereum" && a.connectorType === "embedded");
  const shownBalance = balance && /^\d+(?:\.\d{1,6})?$/.test(balance) ? parseUnits(balance, 6) : undefined;
  const terms = JSON.stringify([user?.id, target?.payer, amount, receiveAmount, conversion, encoded, refreshQuote, supportsRawSigning]);
  const unavailable = disabled || !ready || !authenticated || !walletsReady || !payerWallet;
  const live = useRef({ terms, unavailable, mounted: true });
  useLayoutEffect(() => {
    live.current = { terms, unavailable, mounted: true };
    return () => { live.current.mounted = false; };
  }, [terms, unavailable]);
  useLayoutEffect(() => () => onOpenChange(false), [onOpenChange]);

  function assertCurrent() {
    if (!live.current.mounted || live.current.terms !== terms || live.current.unavailable) {
      throw new Error("The wallet or payment changed. Review funding again.");
    }
  }

  async function checkAccount() {
    if (!target || !payerWallet) throw new Error("Reconnect the checkout wallet.");
    const provider = await payerWallet.getEthereumProvider();
    const addresses = await provider.request({ method: "eth_accounts" });
    if (!Array.isArray(addresses) || addresses[0]?.toLowerCase() !== target.payer) {
      throw new Error("Select the wallet shown at checkout before funding.");
    }
  }

  async function preflight() {
    assertCurrent();
    if (!target || !amount || (demo && !verifyAccess)) throw new Error("Sera cannot verify this checkout.");
    if (conversion && coin?.minTradeAmount && Number(amount) < coin.minTradeAmount) {
      throw new Error("Sera requires at least " + coin.minTradeAmount + " USDC for this conversion.");
    }
    await checkAccount();
    const review = await verifyAccess?.();
    assertCurrent();
    const check = await verifyFundingLink(encoded, demo, {
      payerAddress: target.payer, payAmount: amount, receiveAmount: review?.receiveAmount ?? receiveAmount, ...refreshQuote,
    });
    if (demo && check.requiresApproval && !supportsRawSigning) {
      throw new Error("Sera requires a wallet that can sign the approval. Switch wallets before funding.");
    }
    const quoted = checkoutTarget(target.payer, check.maximumPayAmount ?? null);
    const deposit = check.walletDeposit;
    if (!quoted || deposit == null || deposit < 0n || deposit > quoted.units ||
        (demo && conversion && !checkoutTarget(target.payer, review?.maximumPayAmount ?? null)) ||
        (!conversion && (deposit !== target.units || quoted.units !== target.units))) {
      throw new Error("Sera could not verify the payment amount.");
    }
    const [balance, gas] = await Promise.all([
      readCheckoutBalance(target.payer),
      !conversion || check.requiresApproval ? readCheckoutGas(target.payer) : undefined,
    ]);
    await checkAccount();
    assertCurrent();
    const deadline = demo && conversion ? (Math.floor(Date.now() / 1000) + 15) * 1000 : Date.now();
    if (check.expiresAt != null && check.expiresAt <= deadline) throw new Error("Sera quote expired. Refresh the checkout.");
    return { payer: target.payer, units: deposit, maximum: quoted.units, balance, gas };
  }

  async function start() {
    if (!target || !payerWallet || inFlight.current || unavailable) return;
    inFlight.current = true;
    setChecking(true);
    setError("");
    onOpenChange(true);
    try {
      const [verified, module] = await Promise.all([preflight(), import("./SpiceFunding")]);
      assertCurrent();
      if (verified.balance >= verified.units) {
        onRefresh();
        onOpenChange(false);
        setFunded(verified.units);
        return;
      }
      if (verified.gas && verified.gas.balance < verified.gas.needed &&
          embedded?.address.toLowerCase() === target.payer) {
        throw new Error("Add ETH on Ethereum to this wallet for the Sera payment before funding.");
      }
      // Preserve the chosen external wallet while Privy creates its routing wallet.
      retainPayer?.(target.payer);
      setActiveWallet(payerWallet);
      if (!embedded && !linked) {
        await createWallet();
        if (!live.current.mounted) return;
        setActiveWallet(payerWallet);
      }
      setOrder({ ...verified, terms, Form: module.default });
    } catch (cause) {
      if (!live.current.mounted) return;
      retainPayer?.(undefined);
      setError(cause instanceof Error && /^(Select the wallet|Could not verify|This payment link|Reconnect the checkout|Sera |Add ETH|The wallet)/.test(cause.message)
        ? cause.message : "Could not prepare funding. Check your wallet and connection, then try again.");
      onOpenChange(false);
    } finally {
      inFlight.current = false;
      setChecking(false);
    }
  }

  function close(submitted: boolean) {
    if (!submitted) retainPayer?.(undefined);
    setOrder(null);
    onOpenChange(false);
    onRefresh();
  }

  if (order) {
    return <order.Form order={order} disabled={unavailable} changed={terms !== order.terms}
      conversion={conversion} verifyLink={preflight} assertCurrent={assertCurrent}
      onClose={close} onFunded={() => { setFunded(order.units); close(true); }} />;
  }
  if (!conversion && funded && target && funded >= target.units && (shownBalance == null || shownBalance >= funded)) {
    return <p role="status" className="mb-3 text-sm font-medium text-emerald-800">Wallet funded. Review and confirm the payment below.</p>;
  }
  if (!checking && (!target || !ready || !authenticated || !walletsReady || !payerWallet ||
      (!conversion && shownBalance != null && shownBalance >= target.units))) return null;

  return <div className="mb-3">
    <button type="button" onClick={start} disabled={checking || unavailable}
      className="flex w-full items-center justify-center gap-2 rounded-xl border border-emerald-200 bg-emerald-50 px-3 py-3 text-sm font-semibold text-emerald-900 disabled:opacity-60">
      <ArrowDownToLine size={17} aria-hidden />{checking ? "Checking wallet…" : "Fund with Spice Flow"}
    </button>
    <p className="mt-1.5 text-center text-xs text-gray-600">
      {conversion ? "Check how much USDC Sera needs from this wallet."
        : target && shownBalance != null && target.units > shownBalance
        ? "Add " + amountLabel(target.units - shownBalance) + " USDC on Ethereum from another balance."
        : "Use another balance to add USDC on Ethereum."}
      {!embedded && !linked ? " Creates a linked funding wallet." : ""}
    </p>
    {conversion && funded != null && !error && (funded === 0n || (shownBalance != null && shownBalance >= funded)) &&
      <p role="status" className="mt-2 text-xs text-emerald-800">Sera’s last quote required {amountLabel(funded)} USDC from this wallet. Review the conversion before paying.</p>}
    {error && <p role="alert" className="mt-2 text-xs text-red-700">{error}</p>}
  </div>;
}
