import React, { useRef, useState } from "react";
import { assetPositionId, getChainName, SpiceFlowProvider, useAction, type Asset } from "@spicenet-io/spiceflow-ui";
import { formatEther, formatUnits, type Address } from "viem";
import { amountLabel, readCheckoutBalance } from "@/lib/checkout-funding";
import { fundingChains, rpcOverrides } from "@/lib/checkout-chains";
import { eligibleFundingSource, fundPayer } from "@/lib/spice-sources";

type Props = {
  order: { payer: Address; units: bigint; balance: bigint };
  disabled: boolean;
  changed: boolean;
  conversion: boolean;
  verifyLink: () => Promise<void>;
  onFunded: () => void;
  onClose: () => void;
};

export default function SpiceFunding(props: Props) {
  // The checkout already owns the Privy login. Do not mount a second auth session.
  return <SpiceFlowProvider network="mainnet" nativeChainId={1} mode="embedded"
    supportedChainIds={fundingChains} rpcOverrides={rpcOverrides} apiUrl="https://tx-submission-api.spicenet.io">
    <FundingForm {...props} />
  </SpiceFlowProvider>;
}

function FundingForm({ order, disabled, changed, conversion, verifyLink, onFunded, onClose }: Props) {
  const { payer, units, balance } = order;
  const shortfall = amountLabel(units - balance);
  const [source, setSource] = useState<Asset | null>(null);
  const [error, setError] = useState("");
  const submitting = useRef(false);
  const flow = useAction({
    source, amount: shortfall, amountDirection: "output", recipient: payer,
    actions: [fundPayer(payer)], gasTopUp: "automatic", sourceChains: fundingChains,
    balances: { embedded: true, external: true }, combineSourceBalances: false,
    beforeSubmit: async ({ selectedAsset }) => {
      if (disabled || changed || !selectedAsset || !eligibleFundingSource(selectedAsset.asset, payer)) {
        throw new Error("The wallet or payment changed. Review funding again.");
      }
      const [, latest] = await Promise.all([verifyLink(), readCheckoutBalance(payer)]);
      if (latest !== balance) throw new Error("Your balance changed. Close and reopen funding for the latest amount.");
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
  const signing = status.isExecuting || status.finalizing || status.paymentResult?.status === "processing";
  const busy = signing || status.pending || status.recoveryChecking || status.submissionStatus === "unknown";
  const locked = busy || !!status.finalizationError || !!status.recoveryError;
  const preview = fees.preview;
  const reserve = fees.externalGasReserve;
  const gasSource = reserve?.fundingSource;
  const cap = fees.sourceSpendCap;
  const canFund = !!selected && cap != null && !!preview && flow.canExecute && !locked && !disabled && !changed;
  const message = error || status.finalizationError || status.recoveryError || status.error ||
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
      <button type="button" disabled={signing || (busy && !status.recoveryError)} onClick={onClose} className="text-xs font-semibold underline disabled:opacity-50">Close</button>
    </div>
    <div className="text-xs">To your wallet on Ethereum</div>
    <strong className="text-xl">{shortfall} USDC</strong>
    <div className="mb-3 break-all font-mono text-xs">{payer}</div>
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
    {selected && preview && cap != null && <dl className="my-3 space-y-1 text-xs">
      <div className="flex justify-between gap-2"><dt>Maximum debit</dt><dd>{formatUnits(cap, selected.decimals)} {selected.symbol}</dd></div>
      <div className="flex justify-between gap-2"><dt>Network and routing fees</dt>
        <dd>{formatUnits(preview.gasFee + preview.spicenetFee + (preview.bridgeFee ?? 0n), preview.decimals)} {preview.symbol}</dd></div>
      {fees.source && fees.source.gasFee + fees.source.spicenetFee > 0n && <div className="flex justify-between gap-2">
        <dt>{getChainName(fees.source.chainId)} source fees</dt>
        <dd>{formatUnits(fees.source.gasFee + fees.source.spicenetFee, fees.source.decimals)} {fees.source.symbol}</dd>
      </div>}
      {gasSource && gasSource.amount > 0n && <div className="break-all">
        <dt>Gas purchase from {getChainName(gasSource.asset.chainId)} · {gasSource.asset.owner || assets.embeddedWalletAddress}</dt>
        <dd>{formatUnits(gasSource.amount, gasSource.asset.decimals)} {gasSource.asset.symbol}</dd>
      </div>}
      {reserve && reserve.nativeAmount > 0n && <div className="flex justify-between gap-2"><dt>ETH for gas</dt><dd>{formatEther(reserve.nativeAmount)} ETH</dd></div>}
    </dl>}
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
