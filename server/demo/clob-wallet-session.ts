import { walletKeyId, type WalletKeyInfo } from "../../shared/demo/wallet-access";
import { createHash } from "node:crypto";
import { parse } from "cookie";
import type { Request, Response } from "express";
import {
  DEFAULT_SERA_API_BASE_URL,
  DEFAULT_SERA_API_TESTNET_BASE_URL,
  type seraApiKeyGenerationInputSchema,
} from "../../shared/demo/gateway";
import type { WidgetNetwork } from "../../shared/integration-widget";
import { z } from "zod";
import { callSeraApi, SeraApiError, verifySeraApiCredential } from "./sera-api";
import { decryptSecret, encryptSecret, isSecretEncryptionReady } from "../secret-vault";

const sessionDurationSeconds = 30 * 24 * 60 * 60;

const cookiePrefix = "serapay_demo_clob_";

const cookieNamePattern = /^serapay_demo_clob_(sepolia|live)_0x[0-9a-f]{40}(?:_invalid)?$/;

const credentialPattern = /^[\w.-]{1,256}:[\w.-]{1,256}$/;

const cookieName = (network: WidgetNetwork, owner: string) =>
  cookiePrefix + network + "_" + owner.toLowerCase();

const generation = (sealed: string) => createHash("sha256").update(sealed).digest("base64url");

const clobBase = (network: WidgetNetwork) =>
  network === "live" ? DEFAULT_SERA_API_BASE_URL : DEFAULT_SERA_API_TESTNET_BASE_URL;

const cookieOptions = () => ({
  path: "/api/integration-demo",
  httpOnly: true,
  sameSite: "lax" as const,
  secure: process.env.NODE_ENV === "production",
});

export type WalletClobSession = { credential: string; expiresAt: number };

type RequestCookies = Pick<Request, "headers">;

type KeyResult = {
  api_key?: string;
  api_secret?: string;
  apiKey?: string;
  apiSecret?: string;
  credential?: string;
  duration_seconds?: unknown;
  expires_at?: unknown;
};

export function readWalletClobSession(
  req: RequestCookies,
  network: WidgetNetwork,
  owner: string,
): WalletClobSession | undefined {
  if (!/^0x[0-9a-f]{40}$/i.test(owner)) return;
  const name = cookieName(network, owner);
  const cookies = parse(req.headers.cookie ?? "");
  const sealed = cookies[name];
  if (!sealed || sealed.length > 3000 || cookies[name + "_invalid"] === generation(sealed)) return;
  try {
    const plaintext = decryptSecret(sealed);
    if (!plaintext) return;
    const session = JSON.parse(plaintext);
    if (
      session.name !== name ||
      !Number.isSafeInteger(session.expiresAt) ||
      Date.now() >= session.expiresAt ||
      typeof session.credential !== "string" ||
      !credentialPattern.test(session.credential)
    )
      return;
    return { credential: session.credential, expiresAt: session.expiresAt };
  } catch {
    // Authenticated decryption fails after cookie tampering or server key rotation.
    return;
  }
}

export function readWalletClobCredential(
  req: RequestCookies,
  network: WidgetNetwork,
  owner: string,
) {
  return readWalletClobSession(req, network, owner)?.credential;
}

export function walletAccessForRequest(req: RequestCookies, owner: string) {
  return {
    sepolia: !!readWalletClobCredential(req, "sepolia", owner),
    live: !!readWalletClobCredential(req, "live", owner),
  };
}

// A late response must never clear a newer key issued in this or another tab.
export function invalidateWalletClobSession(
  req: RequestCookies,
  res: Response,
  network: WidgetNetwork,
  owner: string,
) {
  const name = cookieName(network, owner);
  const sealed = parse(req.headers.cookie ?? "")[name];
  const session = readWalletClobSession(req, network, owner);
  if (sealed && session) {
    res.cookie(name + "_invalid", generation(sealed), {
      ...cookieOptions(), maxAge: Math.max(0, session.expiresAt - Date.now()),
    });
  }
}

export async function replyToWalletClobRejection(
  req: RequestCookies,
  res: Response,
  network: WidgetNetwork,
  owner: string,
  credential: string,
  extra?: { submitted?: boolean },
) {
  // A protected endpoint can reject a request even when the key is still valid.
  const verified = await verifySeraApiCredential(clobBase(network), credential);
  if (verified.unavailable || (verified.ok && verified.ownerAddress?.toLowerCase() === owner)) {
    res.status(503).json({ ...extra, error: "Sera could not complete this wallet request. Try again shortly." });
    return;
  }
  invalidateWalletClobSession(req, res, network, owner);
  res.status(409).json({ ...extra, code: "CLOB_CREDENTIAL_REQUIRED" });
}

export function clearAllWalletClobSessions(req: RequestCookies, res: Response) {
  for (const name of Object.keys(parse(req.headers.cookie ?? ""))) {
    if (cookieNamePattern.test(name)) res.clearCookie(name, cookieOptions());
  }
}

export function setWalletClobSession(
  res: Response,
  network: WidgetNetwork,
  owner: string,
  credential: string,
  upstream: KeyResult = {},
) {
  if (!credentialPattern.test(credential) || !/^0x[0-9a-f]{40}$/i.test(owner))
    throw new Error("Invalid wallet credential.");
  const now = Date.now();
  let expiresAt = now + sessionDurationSeconds * 1000;
  if (upstream.duration_seconds != null) {
    const seconds = Number(upstream.duration_seconds);
    if (!Number.isFinite(seconds) || seconds <= 0)
      throw new Error("Invalid session duration.");
    expiresAt = Math.min(expiresAt, now + Math.floor(seconds * 1000));
  }
  if (upstream.expires_at != null) {
    const raw = upstream.expires_at;
    const numeric = Number(raw);
    const ms = Number.isFinite(numeric)
      ? numeric > 10_000_000_000
        ? numeric
        : numeric * 1000
      : Date.parse(String(raw));
    if (!Number.isFinite(ms) || ms <= now)
      throw new Error("Invalid session expiry.");
    expiresAt = Math.min(expiresAt, Math.floor(ms));
  }
  const name = cookieName(network, owner);
  const sealed = encryptSecret(JSON.stringify({ name, credential, expiresAt }));
  if (!sealed) throw new Error("Cannot seal wallet session.");
  res.cookie(name, sealed, { ...cookieOptions(), maxAge: expiresAt - now });
}

export async function issueWalletClobSession(
  req: RequestCookies,
  res: Response,
  network: WidgetNetwork,
  input: Pick<
    z.infer<typeof seraApiKeyGenerationInputSchema>,
    "owner" | "action" | "timestamp" | "signature"
  > & { label?: string },
) {
  res.setHeader("Cache-Control", "private, no-store");
  if (readWalletClobSession(req, network, input.owner)) {
    res.json(walletSessionResult(req, network, input.owner));
    return;
  }
  if (!walletSessionStorageReady(res)) return;
  const baseUrl = clobBase(network);
  const body = {
    owner_address: input.owner,
    action: input.action,
    timestamp: input.timestamp,
    signature: input.signature,
    label: input.label ?? "SeraPay wallet access",
  };
  const create = (duration?: number) =>
    callSeraApi<KeyResult>({
      baseUrl,
      path: "/api-keys",
      method: "POST",
      authMode: "eip712",
      body: duration ? { ...body, duration_seconds: duration } : body,
      sensitiveRequest: true,
      sensitiveResponse: true,
    });
  const result = await create(sessionDurationSeconds).catch(error => {
    // Older deployments reject duration_seconds during schema validation.
    if (error instanceof SeraApiError && error.status === 422) return create();
    throw error;
  });
  const key = result.api_key ?? result.apiKey;
  const secret = result.api_secret ?? result.apiSecret;
  setWalletClobSession(
    res,
    network,
    input.owner,
    result.credential ?? (key && secret ? key + ":" + secret : ""),
    result,
  );
  res.status(201).json(walletSessionResult(req, network, input.owner, true));
}

const storageProbe = "serapay_demo_cookie_check";

function walletSessionStorageReady(res: Response) {
  if (isSecretEncryptionReady()) return true;
  res.status(503).json({ error: "Wallet access is unavailable on this instance.", errorCode: "invalid_config" });
  return false;
}

export function replyWalletSessionStatus(req: RequestCookies, res: Response, network: WidgetNetwork, owner: string) {
  if (!walletSessionStorageReady(res)) return;
  const session = walletSessionResult(req, network, owner);
  const cookiesReady = session.config.walletAccess[network] || parse(req.headers.cookie ?? "")[storageProbe] === "1";
  // Confirm first-party cookies work before the user spends a signature and a key slot.
  if (!cookiesReady) res.cookie(storageProbe, "1", { ...cookieOptions(), maxAge: 5 * 60_000 });
  res.json({ ...session, cookiesReady });
}

export function walletSessionResult(req: RequestCookies, network: WidgetNetwork, owner: string, issued = false) {
  const walletAccess = walletAccessForRequest(req, owner);
  if (issued) walletAccess[network] = true;
  return { ownerAddress: owner, network, chainId: network === "sepolia" ? 11155111 : 1, config: { walletAccess } };
}

function keyDate(value: unknown) {
  if (typeof value !== "string" || !Number.isFinite(Date.parse(value))) return null;
  return new Date(value).toISOString();
}

export function walletKeyErrorCode(error: unknown) {
  if (!(error instanceof SeraApiError) || typeof error.detail !== "string") return;
  if (error.status === 401 && error.detail === "Invalid signature") return "WALLET_SIGNATURE_INVALID";
  if (error.status === 400 && error.detail === "Signature expired or invalid timestamp") return "WALLET_SIGNATURE_EXPIRED";
  if (error.status === 409 && error.detail === "Signature already used") return "WALLET_SIGNATURE_USED";
  if (error.status === 409 && /^Maximum 10 API keys per wallet\b/i.test(error.detail)) return "WALLET_KEY_LIMIT";
}

const resetReceipt = z.object({
  status: z.literal("ok"),
  revoked_api_keys: z.array(walletKeyId),
  count: z.int().nonnegative(),
}).refine(({ count, revoked_api_keys }) =>
  revoked_api_keys.length === count && new Set(revoked_api_keys).size === count
);

export async function resetWalletClobKeys(
  req: RequestCookies,
  res: Response,
  network: WidgetNetwork,
  input: { owner: string; action: "revoke_all"; timestamp: number; signature: string; confirmRevokeAll: true },
) {
  const { owner, action, timestamp, signature } = input;
  const response = await callSeraApi<unknown>({
    baseUrl: clobBase(network), path: "/api-keys/revoke-all", method: "POST",
    authMode: "eip712", sensitiveRequest: true, sensitiveResponse: true,
    body: { owner_address: owner, action, timestamp, signature },
  });
  const receipt = resetReceipt.safeParse(response);
  if (!receipt.success) {
    res.status(502).json({ code: "WALLET_RESET_UNCONFIRMED" });
    return;
  }
  // Even a zero count confirms an existing browser credential was already revoked.
  // Mark only the cookie generation that accompanied this signed request.
  invalidateWalletClobSession(req, res, network, owner);
  res.json({ ownerAddress: owner, network, revokedCount: receipt.data.count });
}

export async function manageWalletKey(
  network: WidgetNetwork,
  input: { owner: string; action: string; timestamp: number; signature: string },
) {
  const { owner, action, timestamp, signature } = input;
  const list = action === "list";
  const id = list ? undefined : walletKeyId.parse(action.slice("revoke_".length));
  if (!list && action !== "revoke_" + id) throw new Error("Invalid wallet key action.");
  const response = await callSeraApi<unknown>({
    baseUrl: clobBase(network), path: list ? "/api-keys/list" : "/api-keys/revoke",
    method: "POST", authMode: "eip712", sensitiveRequest: true, sensitiveResponse: true,
    body: { owner_address: owner, action, timestamp, signature, ...(id && { api_key: id }) },
  });
  if (!list) return;
  const keys = Array.isArray(response) ? response : response && typeof response === "object" && "keys" in response ? response.keys : undefined;
  if (!Array.isArray(keys)) throw new Error("Invalid key list.");
  return keys.map((row): WalletKeyInfo => {
    if (!row || (row.owner_address != null && String(row.owner_address).toLowerCase() !== owner.toLowerCase())) {
      throw new Error("Unexpected key owner.");
    }
    return { id: walletKeyId.parse(row.api_key), label: typeof row.label === "string" ? row.label.slice(0, 128) : "",
      createdAt: keyDate(row.create_time ?? row.created_at), lastUsedAt: keyDate(row.last_used_at ?? row.last_used_time) };
  });
}
