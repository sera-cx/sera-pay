import { setTimeout as delay } from "node:timers/promises";
import { DEFAULT_SERA_API_BASE_URL, DEFAULT_SERA_API_TESTNET_BASE_URL } from "../../shared/demo/gateway";
import type { WidgetNetwork } from "../../shared/integration-widget";
import { tradingErrorCode } from "./widget-trading";

type MetadataPath = "/config" | "/tokens";

type MetadataResult = {
  status: number;
  body: unknown;
  retryAfter?: string;
  failure?: "upstream_http" | "transport" | "timeout" | "invalid_json" | "invalid_metadata";
  transportCode?: string;
};

const pending = new Map<string, Promise<MetadataResult>>();

const transientStatuses = new Set([500, 502, 503, 504]);

function retryAfter(response: Response) {
  const header = response.headers.get("Retry-After");
  if (!header) return undefined;
  if (/^\d{1,9}$/.test(header)) return header;
  const date = Date.parse(header);
  return Number.isFinite(date) ? new Date(date).toUTCString() : undefined;
}

async function attempt(network: WidgetNetwork, path: MetadataPath, timeoutMs: number): Promise<MetadataResult> {
  const base = network === "live" ? DEFAULT_SERA_API_BASE_URL : DEFAULT_SERA_API_TESTNET_BASE_URL;
  const signal = AbortSignal.timeout(timeoutMs);
  try {
    const response = await fetch(base + path, {
      method: "GET", headers: { Accept: "application/json" }, redirect: "error", signal,
    });
    if (!response.ok) {
      const data = await response.json().catch(() => null);
      return {
        status: response.status, body: { error_code: tradingErrorCode(data) },
        failure: "upstream_http", retryAfter: retryAfter(response),
      };
    }
    const data = await response.json();
    const valid = path === "/config"
      ? data?.chain_id === (network === "sepolia" ? 11155111 : 1)
      : Array.isArray(data?.tokens);
    return valid
      ? { status: 200, body: data }
      : { status: 502, body: { error: "Unexpected Sera network configuration or token registry." }, failure: "invalid_metadata" };
  } catch (error) {
    const failure = signal.aborted ? "timeout" : error instanceof SyntaxError ? "invalid_json" : "transport";
    const cause = error instanceof Error ? error.cause : undefined;
    const code = cause && typeof cause === "object" && "code" in cause ? cause.code : undefined;
    return {
      status: failure === "timeout" ? 504 : 502, body: { error: "Sera metadata is unavailable." }, failure,
      ...(typeof code === "string" && /^[A-Z0-9_]{1,50}$/.test(code) && { transportCode: code }),
    };
  }
}

async function loadMetadata(network: WidgetNetwork, path: MetadataPath) {
  // Keep both attempts and the backoff inside the demo's 12-second request deadline.
  for (let attemptNumber = 1; ; attemptNumber++) {
    const result = await attempt(network, path, attemptNumber === 1 ? 6000 : 4000);
    if (!result.failure) return result;
    console.warn("[Sera metadata]", {
      network, path, attempt: attemptNumber, status: result.status, failure: result.failure,
      ...(result.transportCode && { code: result.transportCode }),
    });
    if (attemptNumber === 2 || result.failure === "invalid_metadata" || result.retryAfter || !transientStatuses.has(result.status)) {
      return result;
    }
    await delay(200);
  }
}

export function getWidgetMetadata(network: WidgetNetwork, path: MetadataPath) {
  // Only overlap identical public reads. A new signing flow always reads current config.
  const key = network + path;
  const existing = pending.get(key);
  if (existing) return existing;
  const request = loadMetadata(network, path).finally(() => pending.delete(key));
  pending.set(key, request);
  return request;
}
