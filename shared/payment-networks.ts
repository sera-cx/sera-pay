export const LIVE_PAYMENT_CHAIN_ID = 1;

export const TEST_PAYMENT_CHAIN_ID = 11155111;

export function paymentChainId(value: unknown): 1 | 11155111 | null {
  if (value === LIVE_PAYMENT_CHAIN_ID || value === "1") return LIVE_PAYMENT_CHAIN_ID;
  if (value === TEST_PAYMENT_CHAIN_ID || value === "11155111") return TEST_PAYMENT_CHAIN_ID;
  return null;
}

/** A printed menu can pin a network. An old or unsupported pin must never open checkout on another chain. */
export function menuPaymentChainId(mode: string | null | undefined, enableTestnet: boolean, requested?: unknown) {
  const configured = mode === "test" ? (enableTestnet ? TEST_PAYMENT_CHAIN_ID : null) : LIVE_PAYMENT_CHAIN_ID;
  if (requested !== undefined && paymentChainId(requested) !== configured) return null;
  return configured;
}
