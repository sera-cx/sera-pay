import React, { useRef, useState } from "react";
import { assetPositionId, getChainName, SpiceFlowProvider, useAction, type Asset } from "@spicenet-io/spiceflow-ui";
import { formatUnits, type Address } from "viem";
import { amountLabel, enoughCheckoutGas, readCheckoutBalance, type CheckoutGas } from "@/lib/checkout-funding";
import { fundingChains, rpcOverrides } from "@/lib/checkout-chains";
import { eligibleFundingSource, fundPayer } from "@/lib/spice-sources";

import { reviewFundingFees } from "@/lib/spice-fees";
import SpiceFeeReview from "./SpiceFeeReview";

type FundingSnapshot = { payer: Address; units: bigint; maximum: bigint; balance: bigint; gas?: CheckoutGas };
type Props = {
  order: FundingSnapshot;
  disabled: boolean;
  changed: boolean;
  conversion: boolean;
  verifyLink: () => Promise<FundingSnapshot>;
  assertCurrent: () => void;
  onFunded: () => void;
  onClose: (submitted: boolean) => void;
};

export default function SpiceFunding(props: Props) {
  // The checkout already owns the Privy login. Do not mount a second auth session.
  return <SpiceFlowProvider network="mainnet" nativeChainId={1} mode="embedded"
    supportedChainIds={fundingChains} rpcOverrides={rpcOverrides} apiUrl="https://tx-submission-api.spicenet.io">
    <FundingForm {...props} />
  </SpiceFlowProvider>;
}

const localFeeOrder: ("input" | "proceeds")[] = ["input", "proceeds"];

function FundingForm({ order, disabled, changed, conversion, verifyLink, assertCurrent, onFunded, onClose }: Props) {
  const { payer, units, balance } = order;
  const shortfall = amountLabel(units - balance);
  const [source, setSource] = useState<Asset | null>(null);
  const [error, setError] = useState("");
  const submitting = useRef(false);
  const submitted = useRef(false);
  const gasMessage = "Keep enough ETH on Ethereum for the separate Sera payment. Add ETH or choose another balance.";
  const flow = useAction({
    source, amount: shortfall, amountDirection: "output", recipient: payer,
    actions: [fundPayer(payer)], gasTopUp: "automatic", sourceChains: fundingChains,
    balances: { embedded: true, external: true }, combineSourceBalances: false,
    // Exact output must not consume the USDC already allocated to this invoice.
    // Remote routes use the SDK cross-chain fee plan, which has its own rules.
    feeFunding: source?.chainId === 1 ? localFeeOrder : undefined,
    beforeSubmit: async ({ selectedAsset, feeQuote }) => {
      const asset = selectedAsset?.asset;
      if (disabled || changed || !asset || !source || assetPositionId(source) !== assetPositionId(asset)) {
        throw new Error("The wallet or payment changed. Review funding again.");
      }
      const feeError = reviewFundingFees(feeQuote, asset, payer, flow.assets.embeddedWalletAddress);
      if (feeError || !feeQuote) throw new Error(feeError || "Review the updated fees.");
      const latest = await verifyLink();
      assertCurrent();
      if (latest.payer !== payer || latest.units !== units || latest.maximum > order.maximum) throw new Error("Sera’s quote changed. Close and review the new total.");
      if (latest.balance !== balance) throw new Error("Your balance changed. Close and reopen funding for the latest amount.");
      const debit = asset.chainId === 1 && asset.isNative ? feeQuote.sourceSpendCap ?? 0n : 0n;
      if (!enoughCheckoutGas(latest.gas, payer, debit, feeQuote.externalGasReserve,
          asset.chainId === 1 && asset.location === "external")) throw new Error(gasMessage);
    },
    onSubmit: () => {
      assertCurrent();
      submitted.current = true;
    },
    onSuccess: async () => {
      // An SDK callback is not a merchant receipt. Only return to checkout after the payer is funded.
      if (await readCheckoutBalance(payer) < units) throw new Error("Waiting for the Ethereum balance to update.");
      onFunded();
    },
  });
  const { assets, status, quote, fees } = flow;
  const options = assets.selectable.filter(asset => eligibleFundingSource(asset, payer));
  const position = source && assetPositionId(source);
  const selected = options.find(asset => assetPositionId(asset) === position);
  // A confirmed transaction remains "processing" until the host refresh succeeds.
  // A failed refresh is safe to dismiss and retry without another submission.
  const signing = status.isExecuting || status.finalizing ||
    (!status.finalizationError && !status.recoveryError && status.paymentResult?.status === "processing");
  const busy = signing || status.pending || status.recoveryChecking || status.submissionStatus === "unknown";
  const locked = busy || !!status.finalizationError || !!status.recoveryError;
  const preview = fees.preview;
  const reserve = fees.externalGasReserve;
  const cap = fees.sourceSpendCap;
  const feeError = selected && preview && cap != null
    ? reviewFundingFees(fees, selected, payer, assets.embeddedWalletAddress) : null;
  const nativeDebit = selected?.chainId === 1 && selected.isNative ? cap ?? 0n : 0n;
  const gasError = selected && preview && !enoughCheckoutGas(order.gas, payer, nativeDebit, reserve,
    selected.chainId === 1 && selected.location === "external") ? gasMessage : null;
  const canFund = !!selected && cap != null && !!preview && !feeError && !gasError && flow.canExecute &&
    !locked && !disabled && !changed;
  const message = error || status.finalizationError || status.recoveryError || status.error || feeError || gasError ||
    (changed ? "The payment amount changed. Close and review the new amount." : "") ||
    (source && !selected && !assets.loading ? "This balance is no longer available." : "") ||
    quote.quoteError || fees.error || (assets.error && !selected ? assets.error : null) ||
    (flow.amount.isInsufficientBalance ? "Insufficient balance including fees." : null);

  async function confirm() {
    if (!canFund || submitting.current) return;
    submitting.current = true;
    setError("");
    try { await flow.submit(); }
    catch (cause) { setError(cause instanceof Error ? cause.message : "Funding failed. Check your wallet."); }
    finally { submitting.current = false; }
  }

  return <section aria-label="Spice Flow" className="mb-4 rounded-2xl border border-emerald-200 bg-emerald-50 p-4 text-sm text-emerald-950">
    <div className="mb-3 flex items-center justify-between gap-2">
      <h3 className="font-bold">Fund with Spice Flow</h3>
      <button type="button" disabled={signing || (submitted.current && busy && !status.recoveryError && !status.finalizationError)} onClick={() => onClose(submitted.current)} className="text-xs font-semibold underline disabled:opacity-50">Close</button>
    </div>
    <div className="text-xs">To your wallet on Ethereum</div>
    <strong className="text-xl">{shortfall} USDC</strong>
    <div className="mb-3 break-all font-mono text-xs">{payer}</div>
    {conversion && <p className="mb-2 text-xs">Sera’s maximum is {amountLabel(order.maximum)} USDC, including conversion costs. This wallet contributes {amountLabel(units)} USDC.</p>}
    <label className="block font-semibold">Pay from
      <select className="mt-1 block w-full min-w-0 rounded-xl border border-emerald-200 bg-white p-3 text-sm"
        value={selected ? position! : ""} disabled={locked || !options.length} onChange={event => {
          setSource(options.find(a => assetPositionId(a) === event.target.value) ?? null);
          setError("");
        }}>
        <option value="">{assets.loading && !options.length ? "Checking balances…" : options.length ? "Choose a balance" : "No eligible balances"}</option>
        {options.map(asset => <option key={assetPositionId(asset)} value={assetPositionId(asset)}>
          {asset.symbol} · {getChainName(asset.chainId)} · {formatUnits(asset.balance, asset.decimals)}
        </option>)}
      </select>
    </label>
    {selected && !feeError && <SpiceFeeReview fees={fees} source={selected} embedded={assets.embeddedWalletAddress} />}
    <p className="my-2 text-xs">You’ll confirm the SeraPay payment separately. {conversion ? "The exchange rate may change. " : ""}Your wallet may also need gas.</p>
    {message && <p role="alert" className="my-2 break-words text-xs text-red-700">{message}</p>}
    {fees.externalGasUnavailable && <p className="mb-2 text-xs">Gas top-up unavailable. Keep ETH on Ethereum to pay.</p>}
    {status.statusMsg && <p role="status" className="mb-2 text-xs">{status.statusMsg}</p>}
    {status.finalizationError ? <button type="button" disabled={status.finalizing} onClick={flow.retryFinalization}>Check delivery</button>
      : status.pending || status.recoveryError || status.submissionStatus === "unknown"
        ? <button type="button" disabled={status.recoveryChecking} onClick={() => void flow.refreshStatus()}>Check funding status</button>
        : <button type="button" disabled={!canFund} onClick={confirm}
            className="w-full rounded-xl bg-emerald-700 px-3 py-3 font-semibold text-white disabled:opacity-50">
            {busy ? "Funding…" : quote.isQuoting || fees.isLoading ? "Getting quote…" : "Confirm funding"}
          </button>}
  </section>;
}
