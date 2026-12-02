import { z } from "zod";

// Only fields a merchant needs to display a payment attempt.
export const merchantPaymentPageSize = 10;

export const merchantPaymentSchema = z.object({
  id: z.string().uuid(),
  qrRequestId: z.string().uuid().nullable().default(null),
  at: z.string().datetime().nullable(),
  payer: z.string().regex(/^0x[0-9a-fA-F]{40}$/).nullable(),
  reference: z.string().max(500).nullable(),
  status: z.enum(["awaiting", "confirming", "submitted", "unconfirmed", "received", "failed", "canceled"]),
  requested: z.string().max(320),
  received: z.string().max(320).nullable(),
  paid: z.string().max(320).nullable(),
  receiptAvailable: z.boolean(),
  hash: z.string().regex(/^0x[0-9a-fA-F]{64}$/).nullable(),
});

export const merchantPaymentPageSchema = z.object({
  owner: z.string().regex(/^0x[0-9a-fA-F]{40}$/),
  chainId: z.number().int(),
  payments: z.array(merchantPaymentSchema).max(merchantPaymentPageSize),
  nextOffset: z.number().int().nonnegative().nullable(),
});
