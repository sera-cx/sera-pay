import { v4 as uuidv4 } from "uuid";
import { createComplianceScreeningLog } from "./db";

export type ComplianceCheckType =
  | "merchant_wallet"
  | "sub_wallet"
  | "payer_wallet"
  | "recipient_wallet";

export async function screenWalletAddress(
  address: string,
  checkType: ComplianceCheckType,
  merchantId?: string | null,
) {
  // Older deployments may require a separate address screen before an action.
  // Sera enforces its checks on its own requests and has no standalone screen.
  const required = process.env.CHAINALYSIS_ENABLED === "true";
  const status = required ? "unavailable" : "skipped";
  const message = required
    ? "Standalone address screening is required by this deployment and is unavailable through Sera."
    : "Standalone address screening is disabled. Sera applies its own checks to Sera requests.";
  const normalizedAddress = address.toLowerCase();

  await createComplianceScreeningLog({
    id: uuidv4(),
    merchantId: merchantId ?? null,
    address: normalizedAddress,
    provider: "none",
    checkType,
    status,
    responseStatus: null,
    responseBody: null,
    errorMessage: required ? message : null,
  });
  return {
    provider: "none",
    address: normalizedAddress,
    checkType,
    status,
    blocked: required,
    identifications: [],
    message,
  };
}
