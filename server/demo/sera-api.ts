export { DEFAULT_SERA_API_BASE_URL, DEFAULT_SERA_API_TESTNET_BASE_URL } from "../../shared/demo/gateway";
import { v4 as uuidv4 } from "uuid";
import { createSeraApiRequestLog } from "./db";
import { swapAdmissionRejection, swapDiagnosticDetail } from "./sera-swap-rejection";
import { DEFAULT_SERA_API_BASE_URL, seraPublicBaseUrlSchema } from "../../shared/demo/gateway";

export type SeraAuthMode = "none" | "api_key" | "eip712";

export interface SeraToken {
  address: string;
  symbol: string;
  decimals: number;
  currency: string;
  min_trade_amount_raw: string;
  min_trade_amount: string;
}

export interface SeraFxRate {
  pair: string;
  rate: string;
  as_of: number;
  rate_24h_ago: string | null;
  as_of_24h_ago: number | null;
  change_pct: string | null;
}

interface SeraRequestOptions {
  baseUrl?: string;
  path: string;
  method?: "GET" | "POST" | "DELETE";
  query?: Record<string, string | number | boolean | null | undefined>;
  body?: unknown;
  credential?: string | null;
  authMode?: SeraAuthMode;
  merchantId?: string | null;
  timeoutMs?: number;
  sensitiveRequest?: boolean;
  sensitiveResponse?: boolean;
}

export class SeraApiError extends Error {
  status: number;
  detail: unknown;
  errorCode: string | null;

  constructor(status: number, message: string, detail?: unknown, errorCode?: string | null) {
    super(message);
    this.name = "SeraApiError";
    this.status = status;
    this.detail = detail;
    this.errorCode = errorCode ?? null;
  }
}

export function normalizeSeraBaseUrl(value: string | null | undefined): string {
  return seraPublicBaseUrlSchema.parse(value ?? DEFAULT_SERA_API_BASE_URL);
}

function withTimeout(ms = 8_000): AbortSignal {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms);
  if (typeof timer === "object" && "unref" in timer) {
    timer.unref();
  }
  return controller.signal;
}

function buildQuery(query: SeraRequestOptions["query"]): string {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query ?? {})) {
    if (value !== undefined && value !== null && value !== "") {
      params.set(key, String(value));
    }
  }
  const text = params.toString();
  return text ? `?${text}` : "";
}

function parseJson(text: string): unknown {
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch (error) {
    return text;
  }
}

function objectMessage(value: unknown): string {
  if (typeof value === "string") return value;
  if (!value || typeof value !== "object") return "";
  const record = value as Record<string, unknown>;
  const nested = record.detail;
  const direct = record.error ?? record.error_code ?? record.message;
  if (typeof direct === "string") return direct;
  if (nested && nested !== value) return objectMessage(nested);
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function objectErrorCode(value: unknown): string | null {
  if (typeof value === "string") return /^[A-Za-z][A-Za-z0-9_:-]{0,99}$/.test(value) ? value : null;
  if (!value || typeof value !== "object") return null;
  const record = value as Record<string, unknown>;
  // Typed codes take precedence over human-readable provider error text.
  const direct = record.error_code ?? record.code ?? record.error;
  if (typeof direct === "string" && /^[A-Za-z][A-Za-z0-9_:-]{0,99}$/.test(direct)) return direct;
  if (record.detail && record.detail !== value) return objectErrorCode(record.detail);
  return null;
}

/** Only fixed, recognized failure reasons can enter the API audit for a signed request. */
export function signedRequestErrorForAudit(method: string, path: string, status: number, detail: unknown, code: string | null) {
  if (method !== "POST" || status < 400) return undefined;
  if (path === "/swap") return swapAdmissionRejection(status, detail, code) ?? swapDiagnosticDetail(status, detail);
  if (path !== "/api-keys") return undefined;
  if (status === 401 && detail === "Invalid signature") return detail;
  if (status === 400 && detail === "Signature expired or invalid timestamp") return detail;
  return undefined;
}

function redactedPayload(label: "request" | "response") {
  return { redacted: true, reason: `Sensitive Sera API ${label} omitted from logs` };
}

/**
 * These endpoints carry reusable signatures, API credentials, wallet-specific
 * permits, or short-lived executable quotes. Keep their payloads out of both
 * console output and the database-backed API audit log by default.
 */
export function isSensitiveSeraAuditPayload(path: string, label: "request" | "response"): boolean {
  const normalized = `/${path}`.replace(/\/{2,}/g, "/").toLowerCase();
  const sensitiveEndpoint = normalized.startsWith("/api-keys")
    || normalized.startsWith("/swap")
    || normalized.startsWith("/orders")
    || normalized.startsWith("/fills")
    || normalized.startsWith("/balances")
    || normalized.startsWith("/permit")
    || normalized.startsWith("/transfer")
    || normalized.startsWith("/withdraw")
    || normalized.includes("signature");
  return sensitiveEndpoint && (label === "request" || label === "response");
}

async function writeSeraApiLog(input: {
  merchantId?: string | null;
  baseUrl: string;
  path: string;
  method: string;
  authMode: SeraAuthMode;
  query?: Record<string, unknown>;
  body?: unknown;
  status?: number;
  response?: unknown;
  error?: string;
  durationMs: number;
}) {
  try {
    await createSeraApiRequestLog({
      id: uuidv4(),
      merchantId: input.merchantId ?? null,
      seraApiBaseUrl: input.baseUrl,
      endpoint: input.path,
      method: input.method,
      authMode: input.authMode,
      requestQuery: input.query ? JSON.stringify(input.query) : null,
      requestBody: input.body === undefined ? null : JSON.stringify(input.body),
      responseStatus: input.status ?? null,
      responseBody: input.response === undefined ? null : JSON.stringify(input.response),
      errorMessage: input.error ?? null,
      durationMs: input.durationMs,
    });
  } catch {
    // Do not print the database error object: driver errors can contain host,
    // query, or connection metadata. The API request itself must still work.
    console.warn("[Sera API] Request audit log unavailable");
  }
}

export async function callSeraApi<T>(options: SeraRequestOptions): Promise<T> {
  const baseUrl = normalizeSeraBaseUrl(options.baseUrl);
  const url = new URL(baseUrl + options.path);
  if (!options.path.startsWith("/") || url.origin !== new URL(baseUrl).origin
    || !url.pathname.startsWith("/api/v1/") || url.search || url.hash) {
    throw new Error("Invalid Sera API resource path.");
  }
  const method = options.method ?? "GET";
  const authMode = options.authMode ?? (options.credential ? "api_key" : "none");
  const pathWithQuery = `${options.path}${buildQuery(options.query)}`;
  const startedAt = Date.now();
  const headers: Record<string, string> = { Accept: "application/json" };
  if (options.body !== undefined) headers["Content-Type"] = "application/json";
  if (options.credential) headers.Authorization = `Bearer ${options.credential}`;
  const redactRequest = Boolean(options.sensitiveRequest) || isSensitiveSeraAuditPayload(options.path, "request");
  const redactResponse = Boolean(options.sensitiveResponse) || isSensitiveSeraAuditPayload(options.path, "response");

  try {
    const response = await fetch(`${baseUrl}${pathWithQuery}`, {
      method,
      redirect: "error",
      headers,
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
      signal: withTimeout(options.timeoutMs),
    });
    const text = await response.text();
    const parsed = parseJson(text);
    const durationMs = Date.now() - startedAt;

    const detail = typeof parsed === "object" && parsed && "detail" in parsed
      ? (parsed as { detail: unknown }).detail
      : parsed;
    const errorCode = response.ok ? null : objectErrorCode(parsed);

    await writeSeraApiLog({
      error: signedRequestErrorForAudit(method, options.path, response.status, detail, errorCode),
      merchantId: options.merchantId,
      baseUrl,
      path: options.path,
      method,
      authMode,
      query: redactRequest ? undefined : options.query,
      body: redactRequest && options.body !== undefined ? redactedPayload("request") : options.body,
      status: response.status,
      response: redactResponse && parsed !== undefined ? redactedPayload("response") : parsed,
      durationMs,
    });

    if (!response.ok) {
      const message = objectMessage(detail) || text || response.statusText;
      throw new SeraApiError(response.status, `Sera API ${response.status}: ${message}`, detail, errorCode);
    }

    return parsed as T;
  } catch (error) {
    if (error instanceof SeraApiError) {
      throw error;
    }
    const durationMs = Date.now() - startedAt;
    await writeSeraApiLog({
      merchantId: options.merchantId,
      baseUrl,
      path: options.path,
      method,
      authMode,
      query: redactRequest ? undefined : options.query,
      body: redactRequest && options.body !== undefined ? redactedPayload("request") : options.body,
      error: error instanceof Error ? error.message : "Unknown Sera API error",
      durationMs,
    });
    throw error;
  }
}

export async function getSeraTokens(baseUrl?: string, merchantId?: string | null) {
  return callSeraApi<{ tokens: SeraToken[] }>({ baseUrl, path: "/tokens", merchantId });
}

export async function getSeraFxRate(baseUrl: string | undefined, base: string, quote: string, merchantId?: string | null) {
  return callSeraApi<SeraFxRate>({
    baseUrl,
    path: "/fx/rate",
    query: { base: base.toUpperCase(), quote: quote.toUpperCase() },
    merchantId,
  });
}

export async function verifySeraApiCredential(baseUrl: string, credential: string, merchantId?: string | null): Promise<{
  ok: boolean;
  ownerAddress?: string;
  unavailable?: true;
  message: string;
}> {
  const [apiKey, apiSecret] = credential.split(":");
  if (!apiKey || !apiSecret) {
    return {
      ok: false,
      message: "Sera REST API keys are documented as api_key:api_secret pairs.",
    };
  }

  try {
    const result = await callSeraApi<{ valid?: boolean; owner_address?: string }>(
      {
        baseUrl,
        path: "/api-keys/verify",
        method: "POST",
        body: { api_key: apiKey, api_secret: apiSecret },
        authMode: "none",
        merchantId,
        sensitiveRequest: true,
      }
    );
    if (typeof result?.valid !== "boolean" || (result.valid && !/^0x[0-9a-f]{40}$/i.test(result.owner_address ?? ""))) {
      return { ok: false, unavailable: true, message: "Sera key verification is temporarily unavailable." };
    }
    return {
      ok: result.valid === true,
      ownerAddress: result.owner_address,
      message: result.valid ? "Sera API key verified." : "Sera API key was not accepted.",
    };
  } catch (error) {
    return {
      ok: false,
      ...(error instanceof SeraApiError && error.status === 401 ? {} : { unavailable: true as const }),
      message: "Unable to verify Sera API key",
    };
  }
}
