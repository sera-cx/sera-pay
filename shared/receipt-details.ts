/** Preserve token precision while excluding empty, zero or non-finite receipt amounts. */
export function isSettledPaymentAmount(value: unknown): value is string {
  return typeof value === "string" && /^\d+(?:\.\d+)?$/.test(value) && /[1-9]/.test(value);
}

export function hasReceiptDetails(data: {
  createdAt: string; coin: string; amount: string; toAddress: string; payAmount?: string | null; payCoin?: string | null;
}) {
  return Number.isFinite(Date.parse(data.createdAt)) && isSettledPaymentAmount(data.amount) && !!data.coin &&
    /^0x[0-9a-f]{40}$/i.test(data.toAddress) &&
    (isSettledPaymentAmount(data.payAmount) || (data.payAmount == null && (!data.payCoin || data.payCoin === data.coin)));
}
