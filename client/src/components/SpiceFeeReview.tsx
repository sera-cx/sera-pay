import React from "react";
import { assetPositionId, getChainName, type Asset, type UseActionResult } from "@spicenet-io/spiceflow-ui";
import { formatEther, formatUnits } from "viem";
import { feeDebit } from "@/lib/spice-fees";

type Props = {
  fees: UseActionResult["fees"];
  source: Asset;
  embedded?: string | null;
};

function row(label: string, amount: bigint, token: { decimals: number; symbol: string }) {
  return <div className="flex justify-between gap-2">
    <dt>{label}</dt>
    <dd className="min-w-0 break-all text-right tabular-nums">{formatUnits(amount, token.decimals)} {token.symbol}</dd>
  </div>;
}

function wallet(label: string, address?: string | null) {
  return address && <div>
    <dt>{label}</dt>
    <dd className="break-all font-mono">{address}</dd>
  </div>;
}

export default function SpiceFeeReview({ fees, source, embedded }: Props) {
  const { preview, sourceSpendCap, externalGasReserve: gas } = fees;
  if (!preview || sourceSpendCap == null) return null;
  const remote = source.chainId !== 1;
  const debit = feeDebit(fees);
  const samePosition = debit && assetPositionId(debit.asset) === assetPositionId(source);
  const gasDebit = gas?.fundingSource;
  // SDK 5.0.9 includes source gas in the preview. Remote routes also fold
  // the ETH purchase into gasFee. Local funded actions keep it separate.
  const gasPurchase = gas?.feeAmount ?? 0n;
  const network = preview.gasFee - (remote ? gasPurchase : 0n);
  const sponsored = preview.feePayer === "relayer";
  return <div className="my-3 space-y-2 text-xs">
    <dl className="space-y-1">
      {wallet(`From your wallet on ${getChainName(source.chainId)}`, source.owner)}
      {row("Maximum debit", sourceSpendCap, source)}
      {debit && debit.amount > 0n && <>
        {!samePosition && wallet(`Fee wallet on ${getChainName(debit.asset.chainId)}`, debit.asset.owner)}
        {row(samePosition ? "For fees, included above" : "Additional fee debit, up to", debit.amount, debit.asset)}
      </>}
    </dl>
    {!sponsored && <p className="font-medium">Fees included in the amounts above</p>}
    <dl className="space-y-1">
      {sponsored ? row("Funding fees paid by the relayer", network + preview.spicenetFee + (preview.bridgeFee ?? 0n), preview)
        : <>
          {row(remote ? "Network fees across both chains" : "Network fees", network, preview)}
          {preview.spicenetFee > 0n && row("Spicenet fee", preview.spicenetFee, preview)}
          {!!preview.bridgeFee && row("Bridge fee", preview.bridgeFee, preview)}
        </>}
      {gas && gas.nativeAmount > 0n && <>
        {gasDebit && wallet(`Gas wallet on ${getChainName(gasDebit.asset.chainId)}`, gasDebit.asset.owner)}
        {gasDebit
          ? row("Additional gas debit, up to", gasDebit.amount, gasDebit.asset)
          : row("Gas included in the debit, up to", gasPurchase, remote ? preview : source)}
        <div className="flex justify-between gap-2"><dt>Gas delivered on Ethereum</dt>
          <dd className="break-all text-right tabular-nums">{formatEther(gas.nativeAmount)} ETH</dd>
        </div>
      </>}
      {source.location === "external" && wallet("Linked funding wallet", embedded)}
    </dl>
    {source.location === "external" && <p>
      The maximum debit goes to your linked wallet. You also pay gas for the transfer.
      {source.isNative
        ? ` Unused ${source.symbol} may remain in the linked wallet as a wrapped token.`
        : " Unused funds may remain in the linked wallet."}
    </p>}
  </div>;
}
