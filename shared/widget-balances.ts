import { z } from "zod";

import { evmAddressSchema } from "./demo/gateway";

// Sera's balance reconciliation can take up to 30 seconds on a cold read.
export const balanceUpstreamTimeoutMs = 35_000;

export const balanceUnits = z
  .string()
  .refine((value) => /^\d{1,78}$/.test(value) && BigInt(value) < 1n << 256n);

export const widgetBalancesSchema = z.object({
  owner: evmAddressSchema,
  chainId: z.number().int(),
  wallet: z.record(evmAddressSchema, balanceUnits),
  vault: z.record(evmAddressSchema, balanceUnits),
});
