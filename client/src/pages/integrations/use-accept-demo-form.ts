import { useEffect, useState } from "react";
import type { WidgetNetwork } from "@shared/integration-widget";
import type { LinkExpiry } from "@/lib/payment-link-expiry";
import type { PaymentEstimate } from "./checkout/currencyCalculator";
import { usePaymentRate } from "./AcceptFields";
import {
  isAcceptAmountDraft,
  writeAcceptParams,
  type AcceptUrlForm,
} from "./accept-url";
import type { WidgetToken } from "./widget-api";

type SavedForm = {
  first: string;
  amount: string;
  payToken?: string;
  payAmount?: string;
  amountSide?: "pay" | "receive";
  reference: string;
  expiry?: LinkExpiry;
  singleUse?: boolean;
  advanced?: boolean;
  editedPay?: { amount: string; key: string } | null;
};

function fromDraft(
  tokens: WidgetToken[],
  draft?: SavedForm | null,
): AcceptUrlForm {
  const receive =
    tokens.find((token) => token.address === draft?.first) ?? tokens[0];
  const pay = tokens.find((token) => token.address === draft?.payToken);
  const receiveAmount = draft?.amount ?? "";
  let payAmount = draft?.amountSide === "pay" ? draft.payAmount : undefined;
  if (pay && draft?.editedPay && payAmount === undefined) {
    try {
      const [first, second, amount] = JSON.parse(draft.editedPay.key);
      if (
        first === receive.address &&
        second === pay.address &&
        amount === receiveAmount
      )
        payAmount = draft.editedPay.amount;
    } catch {
      /* An obsolete estimate can be recalculated from the receiving amount. */
    }
  }
  return {
    receiveToken: receive.address,
    receiveAmount,
    payToken: pay?.address ?? "",
    payAmount: payAmount ?? "",
    amountSide:
      pay && pay.address !== receive.address && payAmount !== undefined
        ? "pay"
        : "receive",
    reference: draft?.reference ?? "",
    expiry: draft?.expiry ?? "none",
    singleUse: draft?.singleUse ?? false,
    advanced: draft?.advanced ?? false,
  };
}

function pricedForm(
  form: AcceptUrlForm,
  receive: WidgetToken,
  pay: WidgetToken | undefined,
  estimate?: PaymentEstimate,
): AcceptUrlForm {
  if (!pay || pay.address === receive.address) {
    return {
      ...form,
      amountSide: "receive",
      payAmount: pay ? form.receiveAmount : "",
    };
  }
  if (form.amountSide === "pay") {
    return {
      ...form,
      receiveAmount: estimate?.receiveAmount ?? "",
    };
  }
  return {
    ...form,
    payAmount: estimate?.maximumPayAmount ?? "",
  };
}

export function replaceAcceptSearch(search: string, params: URLSearchParams) {
  const location = window.location;
  if (!/^\/accept\/?$/.test(location.pathname) || search !== location.search)
    return;
  const query = params.toString();
  const next = query ? "?" + query : "";
  if (next !== search)
    window.history.replaceState(
      window.history.state,
      "",
      location.pathname + next + location.hash,
    );
}

export function useAcceptDemoForm(
  network: WidgetNetwork,
  tokens: WidgetToken[],
  draft?: SavedForm | null,
  search?: string,
  shared?: AcceptUrlForm,
) {
  const [local, setLocal] = useState(() => fromDraft(tokens, draft));
  const source = shared ?? local;
  const receive =
    tokens.find((token) => token.address === source.receiveToken) ?? tokens[0];
  const pay = tokens.find((token) => token.address === source.payToken);
  const enteredAmount = source.amountSide === "pay" ? source.payAmount : source.receiveAmount;
  const rate = usePaymentRate(network, receive, pay, source.amountSide, enteredAmount);
  const price = !rate.isError ? rate.data : undefined;
  const form = pricedForm(source, receive, pay, price);
  let amountIssue: string | undefined;
  if (enteredAmount && !(Number(enteredAmount) > 0)) {
    amountIssue = "Enter an amount greater than zero, or leave it blank for the customer.";
  } else if (enteredAmount && pay && pay.address !== receive.address && price && (!form.receiveAmount || !form.payAmount)) {
    const estimatedToken = source.amountSide === "pay" ? receive : pay;
    amountIssue = `This amount cannot be estimated in ${estimatedToken.symbol}. Try a different amount or leave it blank for the customer.`;
  }

  // Reprice the other side when Sera responds. Opening a bare demo keeps its clean URL.
  useEffect(() => {
    if (!shared || search === undefined || (!price && !rate.isError)) return;
    if (
      form.receiveAmount === shared.receiveAmount &&
      form.payAmount === shared.payAmount
    )
      return;
    replaceAcceptSearch(
      search,
      writeAcceptParams(new URLSearchParams(search), network, tokens, form),
    );
  }, [shared, search, network, tokens, price, form, rate.isError]);

  function update(patch: Partial<AcceptUrlForm>) {
    const next = { ...form, ...patch };
    const nextReceive =
      tokens.find((token) => token.address === next.receiveToken) ?? receive;
    const nextPay = tokens.find((token) => token.address === next.payToken);
    if (next.amountSide === "receive" && !isAcceptAmountDraft(next.receiveAmount, nextReceive.decimals))
      return `Adjust the receiving amount to at most ${Math.min(6, nextReceive.decimals)} decimal places before selecting ${nextReceive.symbol}.`;
    if (nextPay && next.amountSide === "pay" && !isAcceptAmountDraft(next.payAmount, nextPay.decimals))
      return `Adjust the payment amount to at most ${Math.min(6, nextPay.decimals)} decimal places before selecting ${nextPay.symbol}.`;
    const samePair =
      nextReceive.address === receive.address &&
      nextPay?.address === pay?.address;
    const sameAmount = next.amountSide === source.amountSide &&
      (next.amountSide === "pay" ? next.payAmount : next.receiveAmount) === enteredAmount;
    const values = pricedForm(
      next,
      nextReceive,
      nextPay,
      samePair && sameAmount ? price : undefined,
    );
    if (search === undefined) setLocal(values);
    else
      replaceAcceptSearch(
        search,
        writeAcceptParams(new URLSearchParams(search), network, tokens, values),
      );
  }

  return { form, pay, rate, update, amountIssue };
}
