import { z } from "zod";
import {
  evmAddressSchema,
  DEFAULT_SERA_API_BASE_URL,
  DEFAULT_SERA_API_TESTNET_BASE_URL,
} from "../../shared/demo/gateway";
import type { WidgetNetwork } from "../../shared/integration-widget";
import { balanceUnits, balanceUpstreamTimeoutMs } from "../../shared/widget-balances";

const clobSnapshot = z.object({
  owner_address: evmAddressSchema,
  wallet_balance_available: z.boolean(),
  balances: z.array(z.unknown()),
});

const balanceRow = z.object({
  token: evmAddressSchema,
  wallet_balance: z.unknown().optional(),
  wallet_balance_owner: z.unknown().optional(),
  vault_available: z.unknown().optional(),
});

export class BalanceRateLimitError extends Error {
  constructor(readonly retryAfter: string | null) {
    super("Sera balance requests are rate limited.");
  }
}

export async function getWidgetBalances(
  network: WidgetNetwork,
  base: string,
  owner: string,
  signal: AbortSignal,
  credential: string | undefined,
) {
  const chainId = network === "live" ? 1 : 11155111;
  if (base !== (network === "live" ? DEFAULT_SERA_API_BASE_URL : DEFAULT_SERA_API_TESTNET_BASE_URL)) {
    throw new Error("Unexpected Sera network.");
  }
  if (!credential) return null;
  const response = await fetch(
    `${base}/balances?owner_address=${owner}&include_zero=true`,
    {
      headers: { Authorization: `Bearer ${credential}` },
      redirect: "error",
      signal: AbortSignal.any([signal, AbortSignal.timeout(balanceUpstreamTimeoutMs)]),
    },
  );
  if (response.status === 401 || response.status === 403) return null;
  if (response.status === 429) throw new BalanceRateLimitError(response.headers.get("Retry-After"));
  if (!response.ok) throw new Error("Sera balances unavailable.");
  const snapshot = clobSnapshot.parse(await response.json());
  if (snapshot.owner_address !== owner)
    throw new Error("Unexpected balance owner.");
  const wallet: Record<string, string> = {};
  const vault: Record<string, string> = {};
  for (const item of snapshot.balances) {
    const parsed = balanceRow.safeParse(item);
    if (!parsed.success) continue;
    const row = parsed.data;
    const available = balanceUnits.safeParse(row.vault_available);
    if (available.success) vault[row.token] = available.data;
    const units = balanceUnits.safeParse(
      row.wallet_balance_owner ?? row.wallet_balance,
    );
    if (snapshot.wallet_balance_available && units.success)
      wallet[row.token] = units.data;
  }
  return { owner, chainId, wallet, vault };
}
