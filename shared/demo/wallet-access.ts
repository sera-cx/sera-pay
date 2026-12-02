import { z } from "zod";

/** The CLOB returns a public key ID when listing keys. A secret is only returned at creation. */
export const walletKeyId = z
  .string()
  .regex(/^[A-Za-z0-9_-]{1,93}$/)
  .refine((id) => id !== "all");
export const walletKeyInfo = z.object({
  id: walletKeyId,
  label: z.string(),
  createdAt: z.iso.datetime().nullable(),
  lastUsedAt: z.iso.datetime().nullable(),
});
export type WalletKeyInfo = z.infer<typeof walletKeyInfo>;
