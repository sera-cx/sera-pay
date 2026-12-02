// The CLOB returns these exact HTTP details during validation, before claiming the
// quote or forwarding an order. Settlement and transport failures can share their
// HTTP status, so status alone or partial string matches cannot establish rejection.
export function swapAdmissionRejection(status: number, detail: unknown, errorCode: string | null) {
  if (status === 409 && errorCode?.toUpperCase() === "QUOTE_STALE") return "quote_stale";
  if (errorCode || typeof detail !== "string") return null;
  if (status === 409 && detail === "Permit nonce stale; re-quote required") return "quote_stale";
  if (status !== 400) return null;
  switch (detail) {
    case "Invalid signature": return "invalid_signature";
    case "Invalid permit signature": return "invalid_permit_signature";
    case "Quote requires an EIP-2612 permit. Include permit_signature and permit_deadline in the request body.":
      return "swap_permit_required";
    case "Quote is not executable: minOutputAmount is zero. Increase from_amount or use gas_mode='pay_more'.":
      return "no_liquidity";
    default:
      if (/^Swap input token wallet balance is insufficient \(wallet_balance=\d{1,78}, required=\d{1,78}\)\. Fund the wallet or request a smaller swap quote and retry\.$/.test(detail)) {
        return "insufficient_wallet_balance";
      }
      if (/^Swap input token does not support EIP-2612 permit and the current SOR allowance is insufficient \(current_allowance=\d{1,78}, required=\d{1,78}\)\. Build an approval with POST \/api\/v1\/approve using the SOR address as spender, submit it on-chain, then request a fresh quote and retry\.$/.test(detail)) {
        return "allowance_insufficient";
      }
      return null;
  }
}

// These public CLOB replies describe execution or a prior claim. They can help
// interpret a failed request, but do not prove whether this payment settled.
const publicSwapDetails = new Set([
  "Quote expired, not found, or already consumed",
  "Quote already consumed by a different request",
  "Quote submission is already in progress",
  "Quote is already being submitted by a different request",
  "Quote expired, not found, already consumed, or already submitting",
  "Quote was rejected; request a fresh quote",
  "Swap execution failed",
  "Internal service unavailable",
  "Wallet balance verification unavailable",
  "Permit nonce check unavailable; retry",
  "Signature verification unavailable (domain separator not loaded)",
]);

/** Only display vetted CLOB text. Keep private funding figures, bodies and signatures out of logs. */
export function swapDiagnosticDetail(status: number, detail: unknown): string | undefined {
  const message = typeof detail === "string" ? detail
    : typeof detail === "object" && detail !== null && "detail" in detail ? detail.detail : undefined;
  if (typeof message !== "string") return undefined;
  if (publicSwapDetails.has(message)) return message;
  // Check the text independently of any typed code so an arbitrary typed-error
  // message never reaches the logs. Funding replies contain private figures.
  const recognized = swapAdmissionRejection(status, message, null);
  if (recognized === "insufficient_wallet_balance") return "Swap input token wallet balance is insufficient";
  if (recognized === "allowance_insufficient") return "Swap input token allowance is insufficient";
  if (recognized) return message;
}
