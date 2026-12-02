import type { WidgetNetwork } from "@shared/integration-widget";
import { expiryChoices, type LinkExpiry } from "@/lib/payment-link-expiry";
import type { WidgetToken } from "./widget-api";

type Token = Pick<WidgetToken, "address" | "symbol" | "decimals">;

export type AcceptUrlForm = {
  receiveToken: string;
  receiveAmount: string;
  payToken: string;
  payAmount: string;
  amountSide: "receive" | "pay";
  reference: string;
  expiry: LinkExpiry;
  singleUse: boolean;
  advanced: boolean;
};

const keys = [
  "receiveToken", "receiveAmount", "payToken", "payAmount", "amountSide",
  "reference", "expiry", "singleUse", "advanced",
] as const satisfies readonly (keyof AcceptUrlForm)[];

type ReadResult =
  | { status: "none" }
  | { status: "invalid"; message: string }
  | { status: "valid"; form: AcceptUrlForm };

export function hasAcceptParams(params: URLSearchParams) {
  return keys.some(key => params.has(key));
}

export function clearAcceptParams(params: URLSearchParams) {
  const next = new URLSearchParams(params);
  for (const key of keys) next.delete(key);
  return next;
}

// A blank amount leaves checkout open. A supplied amount must be positive before issuance.
export function isAcceptAmountDraft(value: string, decimals = 6) {
  if (value.length > 50 || !/^\d*(?:\.\d*)?$/.test(value)) return false;
  const [whole, fraction = ""] = value.split(".");
  return whole.replace(/^0+/, "").length <= 18 && fraction.length <= Math.min(6, decimals);
}

function findToken(value: string, tokens: readonly Token[]) {
  if (/^0x[0-9a-f]{40}$/i.test(value)) {
    return tokens.find(token => token.address.toLowerCase() === value.toLowerCase());
  }
  if (!value || value.length > 32) return undefined;
  const matches = tokens.filter(token => token.symbol.toUpperCase() === value.toUpperCase());
  return matches.length === 1 ? matches[0] : undefined;
}

function tokenParam(address: string, tokens: readonly Token[]) {
  const token = tokens.find(entry => entry.address.toLowerCase() === address.toLowerCase());
  // The payToken=any sentinel and non-unique symbols need a contract address.
  return token && token.symbol.toLowerCase() !== "any" && findToken(token.symbol, tokens) === token
    ? token.symbol
    : address;
}

export function readAcceptParams(params: URLSearchParams, tokens: readonly Token[]): ReadResult {
  if (!hasAcceptParams(params)) return { status: "none" };
  if (keys.some(key => params.getAll(key).length > 1)) {
    return { status: "invalid", message: "Each payment setting must appear only once in this form’s URL." };
  }

  const receiveId = params.get("receiveToken");
  const payId = params.get("payToken");
  const receive = receiveId === null ? tokens[0] : findToken(receiveId, tokens);
  if (!receive) return { status: "invalid", message: "The receiving token is unavailable or ambiguous on this network. Use its contract address." };
  const anyPayToken = payId === null || payId.toLowerCase() === "any";
  const pay = anyPayToken ? undefined : findToken(payId, tokens);
  if (!anyPayToken && !pay) return { status: "invalid", message: "The customer payment token is unavailable or ambiguous on this network. Use its contract address." };

  const receiveAmount = params.get("receiveAmount");
  const payAmount = params.get("payAmount");
  const amountSide = params.get("amountSide") ?? (receiveAmount === null && payAmount !== null ? "pay" : "receive");
  if (amountSide !== "receive" && amountSide !== "pay") {
    return { status: "invalid", message: "Choose which amount sets the exchange estimate in this form’s URL." };
  }
  if ((amountSide === "pay" && payAmount === null) || (!pay && payAmount !== null)) {
    return { status: "invalid", message: "A customer payment amount needs a selected payment token. Check the amounts in this form’s URL." };
  }
  if (!isAcceptAmountDraft(receiveAmount ?? "", receive.decimals) || !isAcceptAmountDraft(payAmount ?? "", pay?.decimals)) {
    return { status: "invalid", message: "This form’s URL contains an invalid amount for the selected token." };
  }
  const [entered, estimated] = amountSide === "receive" ? [receiveAmount, payAmount] : [payAmount, receiveAmount];
  if (!entered && estimated) {
    return { status: "invalid", message: "This form’s URL has an estimate without its original amount. Clear both amounts for an open payment." };
  }

  const reference = params.get("reference") ?? "";
  const expiry = expiryChoices.find(choice => choice === (params.get("expiry") ?? "none"));
  const singleUse = params.get("singleUse") ?? "false";
  const advanced = params.get("advanced");
  if (reference.length > 64 || /[\u0000-\u001f\u007f]/.test(reference) || !expiry
      || !["true", "false"].includes(singleUse) || (advanced !== null && advanced !== "open" && advanced !== "closed")) {
    return { status: "invalid", message: "Check the reference, expiry, single-use and advanced settings in this form’s URL." };
  }

  const sameToken = receive.address === pay?.address;
  const amount = amountSide === "pay" && sameToken
    ? payAmount ?? ""
    : receiveAmount ?? "";
  return {
    status: "valid",
    form: {
      receiveToken: receive.address,
      receiveAmount: amount,
      payToken: pay?.address ?? "",
      payAmount: sameToken ? amount : payAmount ?? "",
      amountSide: sameToken ? "receive" : amountSide,
      reference,
      expiry,
      singleUse: singleUse === "true",
      advanced: advanced === null
        ? Boolean(reference || expiry !== "none" || singleUse === "true")
        : advanced === "open",
    },
  };
}

export function writeAcceptParams(
  params: URLSearchParams,
  network: WidgetNetwork,
  tokens: readonly Token[],
  form: AcceptUrlForm,
) {
  const next = clearAcceptParams(params);
  next.set("network", network);
  next.set("receiveToken", tokenParam(form.receiveToken, tokens));
  next.set("receiveAmount", form.receiveAmount);
  next.set("payToken", form.payToken ? tokenParam(form.payToken, tokens) : "any");
  if (form.payToken && (form.payAmount || form.amountSide === "pay")) next.set("payAmount", form.payAmount);
  if (form.amountSide === "pay" && form.payToken && form.payToken !== form.receiveToken) next.set("amountSide", "pay");
  if (form.reference) next.set("reference", form.reference);
  if (form.expiry !== "none") next.set("expiry", form.expiry);
  if (form.singleUse) next.set("singleUse", "true");
  if (form.advanced || form.reference || form.expiry !== "none" || form.singleUse) {
    next.set("advanced", form.advanced ? "open" : "closed");
  }
  return next;
}
