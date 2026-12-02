import type { ApiKeyConfigRecord } from "../../drizzle/demo-schema";
import { DEFAULT_SERA_API_BASE_URL, DEFAULT_SERA_API_TESTNET_BASE_URL } from "../../shared/demo/gateway";

type Stored = Pick<
  ApiKeyConfigRecord,
  | "mode"
  | "seraApiBaseUrl"
  | "seraApiKeyEncrypted"
  | "merchantKeyLiveEncrypted"
  | "merchantKeyTestEncrypted"
>;

const field = (base: string) =>
  base === DEFAULT_SERA_API_TESTNET_BASE_URL
    ? "merchantKeyTestEncrypted"
    : "merchantKeyLiveEncrypted";

function activeBase(config?: Stored) {
  if (
    (config?.mode === "live" || config?.mode === "mock") &&
    config.seraApiBaseUrl === DEFAULT_SERA_API_BASE_URL
  )
    return DEFAULT_SERA_API_BASE_URL;
  if (
    config?.mode === "test" &&
    config.seraApiBaseUrl === DEFAULT_SERA_API_TESTNET_BASE_URL
  )
    return DEFAULT_SERA_API_TESTNET_BASE_URL;
}

export function encryptedMerchantCredential(
  config: Stored | undefined,
  base: string,
) {
  if (
    base !== DEFAULT_SERA_API_BASE_URL &&
    base !== DEFAULT_SERA_API_TESTNET_BASE_URL
  )
    return null;
  if (activeBase(config) === base && config?.seraApiKeyEncrypted)
    return config.seraApiKeyEncrypted;
  return config?.[field(base)] ?? null;
}
