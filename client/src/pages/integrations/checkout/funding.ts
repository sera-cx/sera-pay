import { conversionMinimumMessage, getConversionMinimum, getPaymentEstimate, isBelowConversionMinimum } from "./currencyCalculator";
import { parseAmountToRaw } from "./payment";
import type { Stablecoin } from "./stablecoins";

type DemoFundingCheck = {
  payer: string;
  currentPayer: () => string | null;
  supportsRawSigning: boolean;
  expiresAt?: number;
  refetch: () => Promise<{ isError: boolean; data: unknown }>;
  payCoin: Stablecoin;
  payAmount: string;
  receiveCoin: string;
  receiveAmount?: string;
  refreshMenu?: (signal: AbortSignal) => Promise<string>;
};

// Check the widget's own credentials before a user incurs any funding fees.
// A successful empty balance snapshot is valid. A cached one after a failed
// refetch is not. Estimates are read-only and do not claim a checkout.
export async function verifyDemoFunding(check: DemoFundingCheck): Promise<{
  maximumPayAmount: string;
  receiveAmount?: string;
} | undefined> {
  const { payer, payAmount, payCoin, receiveCoin } = check;
  const direct = payCoin.symbol === receiveCoin;
  function assertCurrent() {
    if (!payer || payer !== check.currentPayer()) throw new Error("Sera wallet changed. Reopen funding.");
    if (check.expiresAt && Date.now() >= check.expiresAt) throw new Error("This payment link expired.");
    if (!direct && check.expiresAt && Math.floor(check.expiresAt / 1000) <= Math.floor(Date.now() / 1000) + 15) {
      throw new Error("This payment link expires too soon for a conversion.");
    }
  }
  assertCurrent();
  if (direct && !check.supportsRawSigning) throw new Error("Sera requires a wallet that can sign raw transfers.");
  const access = await check.refetch();
  assertCurrent();
  if (access.isError || !access.data) throw new Error("Sera could not verify wallet access. Check your connection and try again.");
  const signal = AbortSignal.timeout(12_000);
  const receive = check.refreshMenu ? await check.refreshMenu(signal) : check.receiveAmount;
  assertCurrent();
  const units = (amount: string) => parseAmountToRaw(amount, 6);
  if (direct) {
    if (receive && units(payAmount) < units(receive)) throw new Error("Sera order total changed. Refresh the checkout.");
    return check.refreshMenu ? { maximumPayAmount: payAmount, receiveAmount: payAmount } : undefined;
  }
  const minimum = getConversionMinimum(payCoin);
  const estimate = async (side: "pay" | "receive", amount: string) => {
    const result = await getPaymentEstimate(payCoin.symbol, receiveCoin, side, amount, 1, signal);
    assertCurrent();
    if (minimum && isBelowConversionMinimum(result.payAmount, minimum)) {
      throw new Error("Sera conversion unavailable. " + conversionMinimumMessage(minimum));
    }
    return result;
  };
  // An open invoice names the payer's input. A fixed invoice instead quotes
  // the maximum needed to deliver the merchant's requested output.
  if (!receive) return { maximumPayAmount: (await estimate("pay", payAmount)).maximumPayAmount };
  const quote = await estimate("receive", receive);
  if (check.refreshMenu && units(payAmount) > units(quote.maximumPayAmount)) {
    // Match the checkout's two-sided review for a tip above the menu total.
    const tip = await estimate("pay", payAmount);
    const review = await estimate("receive", tip.receiveAmount);
    if (units(review.receiveAmount) >= units(receive) && units(review.maximumPayAmount) <= units(payAmount)) {
      return { maximumPayAmount: review.maximumPayAmount, receiveAmount: review.receiveAmount };
    }
  } else if (units(payAmount) === units(quote.maximumPayAmount)) {
    return { maximumPayAmount: quote.maximumPayAmount, receiveAmount: receive };
  }
  throw new Error("Sera conversion changed. Refresh the checkout and review the new maximum.");
}
