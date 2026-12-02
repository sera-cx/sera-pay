import type { Request, Response } from "express";
import { createLocalJWKSet, createRemoteJWKSet, importSPKI, jwtVerify, type JWTPayload } from "jose";
import { ENV } from "./env";

type PrivyAuthErrorCode = "PRIVY_CONFIG_MISSING" | "PRIVY_TOKEN_MISSING" | "PRIVY_TOKEN_INVALID" | "PRIVY_WALLET_MISMATCH" | "PRIVY_USER_LOOKUP_FAILED";

export class PrivyAuthError extends Error {
  constructor(message: string, public code: PrivyAuthErrorCode, public status = 401) {
    super(message);
    this.name = "PrivyAuthError";
  }
}

export type PrivyIdentity = {
  userId: string;
  appId: string | null;
  email: string | null;
  name: string | null;
  payload: JWTPayload;
};

export type PrivyWalletRecord = {
  address: string;
  walletType: string;
  isPrivyWallet: boolean;
};

export type PrivyWalletOwnership = {
  walletAddress: string;
  userWallet: string;
  privyWallet: string | null;
  walletType: string;
};

let cachedRemoteJwks: ReturnType<typeof createRemoteJWKSet> | null = null;

let cachedRemoteJwksUrl = "";

let cachedLocalJwks: ReturnType<typeof createLocalJWKSet> | null = null;

let cachedLocalJwksSource = "";

let cachedVerificationKey: unknown = null;

let cachedVerificationKeySource = "";

function getBearerToken(req: Request): string | null {
  const header = req.headers.authorization;
  if (!header || !header.toLowerCase().startsWith("bearer ")) return null;
  const token = header.slice("bearer ".length).trim();
  return token || null;
}

function getJwksUrl(): string {
  if (!ENV.privyAppId) return "";
  return `https://auth.privy.io/api/v1/apps/${ENV.privyAppId}/jwks.json`;
}

function hasConfiguredVerificationKey(): boolean {
  return Boolean(ENV.privyJwks.trim());
}

function shouldRetryWithRemoteJwks(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /no applicable key|jwks|jwk|key set|kid/i.test(message);
}

function getRemoteVerificationKey() {
  const jwksUrl = getJwksUrl();
  if (!jwksUrl) {
    throw new PrivyAuthError("Privy JWKS URL or verification key is not configured", "PRIVY_CONFIG_MISSING", 503);
  }

  if (!cachedRemoteJwks || cachedRemoteJwksUrl !== jwksUrl) {
    cachedRemoteJwks = createRemoteJWKSet(new URL(jwksUrl));
    cachedRemoteJwksUrl = jwksUrl;
  }
  return cachedRemoteJwks;
}

async function getVerificationKey() {
  const configuredJwks = ENV.privyJwks.trim();
  if (configuredJwks) {
    if (/^https?:\/\//i.test(configuredJwks)) {
      if (!cachedRemoteJwks || cachedRemoteJwksUrl !== configuredJwks) {
        cachedRemoteJwks = createRemoteJWKSet(new URL(configuredJwks));
        cachedRemoteJwksUrl = configuredJwks;
      }
      return cachedRemoteJwks;
    }

    if (configuredJwks.startsWith("{")) {
      if (!cachedLocalJwks || cachedLocalJwksSource !== configuredJwks) {
        cachedLocalJwks = createLocalJWKSet(JSON.parse(configuredJwks));
        cachedLocalJwksSource = configuredJwks;
      }
      return cachedLocalJwks;
    }

    const source = configuredJwks;
    if (cachedVerificationKey && cachedVerificationKeySource === source) return cachedVerificationKey;
    cachedVerificationKey = await importSPKI(source.replace(/\\n/g, "\n"), "ES256");
    cachedVerificationKeySource = source;
    return cachedVerificationKey;
  }

  return getRemoteVerificationKey();
}

function getVerificationOptions() {
  return {
    algorithms: ["ES256"],
    audience: ENV.privyAppId,
    issuer: ENV.privyJwtIssuer,
    requiredClaims: ["sub", "exp"],
  };
}

function normalizeAddress(value: string): string | null {
  return /^0x[0-9a-fA-F]{40}$/.test(value) && !/^0x0{40}$/i.test(value) ? value.toLowerCase() : null;
}

function ethereumWalletRecords(accounts: readonly unknown[]): PrivyWalletRecord[] {
  const records: PrivyWalletRecord[] = [];
  for (const account of accounts) {
    if (!account || typeof account !== "object" || !("type" in account) || account.type !== "wallet") continue;
    if (!("chain_type" in account) || account.chain_type !== "ethereum" || !("address" in account) || typeof account.address !== "string") continue;
    const address = normalizeAddress(account.address);
    if (!address) continue;
    const client = "wallet_client_type" in account && typeof account.wallet_client_type === "string" ? account.wallet_client_type : "";
    const connector = "connector_type" in account && typeof account.connector_type === "string" ? account.connector_type : "";
    const isPrivyWallet = client === "privy" || connector === "embedded";
    records.push({ address, isPrivyWallet, walletType: isPrivyWallet ? "privy" : client || connector || "external" });
  }
  return records;
}

function getStringClaim(payload: JWTPayload, keys: string[]): string | null {
  for (const key of keys) {
    const value = (payload as Record<string, unknown>)[key];
    if (typeof value === "string" && value.trim()) return value;
  }
  return null;
}

function normalizePrivyDisplayName(value: string | null): string | null {
  if (!value) return null;
  const trimmed = value.trim();
  return /^0x[0-9a-fA-F]{4}\.\.\.[0-9a-fA-F]{4}$/.test(trimmed) || /^0x[0-9a-fA-F]{40}$/.test(trimmed)
    ? null
    : trimmed;
}

export async function verifyPrivyAccessToken(token: string): Promise<PrivyIdentity> {
  if (!ENV.privyAppId) {
    throw new PrivyAuthError("Privy App ID is not configured", "PRIVY_CONFIG_MISSING", 503);
  }

  try {
    const key = await getVerificationKey();
    const { payload } = await jwtVerify(token, key as never, getVerificationOptions());
    return buildPrivyIdentity(payload);
  } catch (error) {
    if (error instanceof PrivyAuthError) throw error;
    if (hasConfiguredVerificationKey() && shouldRetryWithRemoteJwks(error)) {
      try {
        const key = getRemoteVerificationKey();
        const { payload } = await jwtVerify(token, key as never, getVerificationOptions());
        return buildPrivyIdentity(payload);
      } catch (remoteError) {
        console.warn("[Privy] JWT remote JWKS fallback failed", { message: remoteError instanceof Error ? remoteError.message : String(remoteError) });
      }
    }
    console.warn("[Privy] JWT verification failed", { message: error instanceof Error ? error.message : String(error) });
    throw new PrivyAuthError("Invalid Privy access token", "PRIVY_TOKEN_INVALID", 401);
  }
}

function buildPrivyIdentity(payload: JWTPayload): PrivyIdentity {
  const userId = typeof payload.sub === "string" ? payload.sub.trim() : "";
  if (!userId) throw new PrivyAuthError("Privy token is missing subject", "PRIVY_TOKEN_INVALID", 401);

  return {
    userId,
    appId: getStringClaim(payload, ["aud", "appId", "app_id"]),
    email: getStringClaim(payload, ["email"]),
    name: normalizePrivyDisplayName(getStringClaim(payload, ["name"])),
    payload,
  };
}

export async function verifyPrivyRequest(req: Request): Promise<PrivyIdentity> {
  const token = getBearerToken(req);
  if (!token) throw new PrivyAuthError("Missing Authorization bearer token", "PRIVY_TOKEN_MISSING", 401);
  return verifyPrivyAccessToken(token);
}

export async function fetchPrivyUserWallets(identity: PrivyIdentity): Promise<PrivyWalletRecord[]> {
  if (!ENV.privyAppSecret) {
    throw new PrivyAuthError("PRIVY_SECRET is required to verify wallet ownership", "PRIVY_CONFIG_MISSING", 503);
  }

  const basicAuth = Buffer.from(`${ENV.privyAppId}:${ENV.privyAppSecret}`).toString("base64");
  let response: Awaited<ReturnType<typeof fetch>>;
  try {
    response = await fetch(`https://api.privy.io/v1/users/${encodeURIComponent(identity.userId)}`, {
      redirect: "error",
      cache: "no-store",
      signal: AbortSignal.timeout(8000),
      headers: {
        Authorization: `Basic ${basicAuth}`,
        "privy-app-id": ENV.privyAppId,
      },
    });
  } catch {
    throw new PrivyAuthError("Privy user lookup unavailable", "PRIVY_USER_LOOKUP_FAILED", 502);
  }
  if (response.status === 404) throw new PrivyAuthError("Privy account is unavailable", "PRIVY_TOKEN_INVALID");
  if (!response.ok) {
    console.warn("[Privy] User lookup failed", { status: response.status, userId: identity.userId });
    throw new PrivyAuthError("Privy user lookup failed", "PRIVY_USER_LOOKUP_FAILED", 502);
  }

  const user = await response.json().catch(() => null);
  if (user?.id !== identity.userId || !Array.isArray(user.linked_accounts)) {
    throw new PrivyAuthError("Privy user lookup returned an invalid account", "PRIVY_TOKEN_INVALID");
  }
  return ethereumWalletRecords(user.linked_accounts);
}

function walletOwnershipFromRecords(records: PrivyWalletRecord[], walletAddress: string): PrivyWalletOwnership | null {
  const normalized = normalizeAddress(walletAddress);
  if (!normalized) return null;
  const userWallet = records.find(record => record.address === normalized && !record.isPrivyWallet)
    ?? records.find(record => record.address === normalized);
  if (!userWallet) return null;
  const privyWallet = records.find(record => record.isPrivyWallet)?.address ?? null;
  return {
    walletAddress: normalized,
    userWallet: normalized,
    privyWallet,
    walletType: userWallet.isPrivyWallet ? "privy" : userWallet.walletType,
  };
}

export async function assertPrivyWalletOwnership(identity: PrivyIdentity, walletAddress: string): Promise<PrivyWalletOwnership> {
  const normalized = normalizeAddress(walletAddress);
  if (!normalized) throw new PrivyAuthError("Invalid wallet address", "PRIVY_WALLET_MISMATCH", 403);

  // Only the authenticated user's currently linked Ethereum wallets can act on this account.
  const records = await fetchPrivyUserWallets(identity);
  const ownership = walletOwnershipFromRecords(records, normalized);
  if (ownership) return ownership;

  console.warn("[Privy] Wallet ownership mismatch", { userId: identity.userId, walletAddress: normalized });
  throw new PrivyAuthError("Wallet address is not linked to the authenticated Privy user", "PRIVY_WALLET_MISMATCH", 403);
}

export function sendPrivyAuthError(res: Response, error: unknown, context?: { submitted?: boolean }): void {
  if (error instanceof PrivyAuthError) {
    res.status(error.status).json({ ...context, error: error.message, code: error.code });
    return;
  }
  console.error("[Privy] Authentication error", error);
  res.status(500).json({ ...context, error: "Authentication failed" });
}
