import { getTokenBySymbol, normalizeNativeTokenAddress } from "@spicenet-io/spiceflow-core";
import type { Asset, SupplyFeeQuote, UseActionResult } from "@spicenet-io/spiceflow-ui";
import { isAddressEqual, type Address } from "viem";
import { ethereumUsdc } from "./checkout-funding";
import { eligibleFundingSource } from "./spice-sources";

type Fees = SupplyFeeQuote | UseActionResult["fees"];

const sameToken = (a: Address, b: Address) =>
  normalizeNativeTokenAddress(a).toLowerCase() === normalizeNativeTokenAddress(b).toLowerCase();

// fundingSource.amount is the position balance, not the debit. These are the
// actual limits used by the SDK's wallet funding requirements.
export function feeDebit(fees: Fees) {
  if (fees.fundingSource?.kind !== "balance" || !fees.fundingSource.asset) return null;
  return {
    asset: fees.fundingSource.asset,
    amount: fees.fundingConversion?.amountInMax ?? fees.proceedsUsed ?? 0n,
  };
}

/** Check both the displayed SDK fees and the captured beforeSubmit quote. */
export function reviewFundingFees(
  fees: Fees | null | undefined, source: Asset, payer: Address, embedded?: string | null,
): string | null {
  if (!eligibleFundingSource(source, payer)) return "Choose an eligible balance in the checkout wallet.";
  if (!fees?.preview || fees.sourceSpendCap == null || fees.sourceSpendCap <= 0n) return "Wait for a complete funding quote.";
  const unsupported = "This route uses an unsupported conversion. Choose another balance.";
  if (fees.preview.symbol !== ethereumUsdc.symbol || fees.preview.decimals !== ethereumUsdc.decimals) return unsupported;
  if ("source" in fees && fees.source) {
    const pivot = getTokenBySymbol("USDC", source.chainId);
    if (!pivot || fees.source.chainId !== source.chainId || fees.source.symbol !== pivot.symbol ||
        fees.source.address.toLowerCase() !== pivot.address.toLowerCase() || fees.source.decimals !== pivot.decimals) {
      return unsupported;
    }
  }
  // The checkout only reviews individual wallet positions. No combined
  // allocation, escrow withdrawal or automatic charge to another account.
  if (("feeSourceAllocation" in fees && fees.feeSourceAllocation) ||
      ("sourceAllocation" in fees && fees.sourceAllocation) ||
      ("fundingPlan" in fees && fees.fundingPlan)) return "Choose a single wallet balance to fund this payment.";

  function reviewExtraDebit(asset: Asset, token: Address, amount: bigint) {
    if (asset.location !== "embedded" || asset.owner?.toLowerCase() !== payer.toLowerCase() ||
        embedded?.toLowerCase() !== payer.toLowerCase()) {
      return "This route would charge another wallet. Choose another balance.";
    }
    if (asset.chainId === 1 && sameToken(asset.address, ethereumUsdc.address)) {
      return "This route would spend USDC reserved for checkout. Choose another balance.";
    }
    if (asset.chainId !== 1 || !eligibleFundingSource(asset, payer) ||
        !sameToken(asset.address, token) || amount <= 0n || amount > asset.balance) return unsupported;
    return null;
  }

  const fee = fees.fundingSource;
  const swap = fees.fundingConversion;
  if (fee || swap) {
    const debit = feeDebit(fees);
    if (!fee || !debit) return unsupported;
    const error = reviewExtraDebit(debit.asset, fee.token, debit.amount);
    if (error) return error;
    if (!swap || !sameToken(swap.tokenIn, fee.token) || !sameToken(swap.tokenOut, ethereumUsdc.address)) return unsupported;
  }
  const gas = fees.externalGasReserve;
  if (!gas) return null;
  if (gas.chainId !== 1 || !isAddressEqual(gas.recipient, payer)) return "Check the wallet receiving gas on Ethereum.";
  if (gas.fundingSource) {
    const { asset, token, amount } = gas.fundingSource;
    if (gas.feeAmount !== 0n || gas.nativeAmount <= 0n) return unsupported;
    return reviewExtraDebit(asset, token, amount);
  }
  // A normal gas purchase is inside the source cap. A remote source buys
  // gas with the incoming USDC, while a local source uses its own token.
  if (gas.nativeAmount < 0n || gas.feeAmount < 0n || (!gas.nativeAmount && gas.feeAmount) ||
      (source.chainId !== 1 && gas.feeAmount > fees.preview.gasFee)) return unsupported;
  if (gas.nativeAmount > 0n && (!gas.feeToken || gas.feeAmount <= 0n ||
      !sameToken(gas.feeToken, source.chainId === 1 ? source.address : ethereumUsdc.address))) return unsupported;
  return null;
}
