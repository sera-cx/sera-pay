import { z } from "zod";

import { merchantPaymentSchema, merchantPaymentPageSize } from "./merchant-payment-history";

export const merchantQrPageSize = 10;

const wallet = z.string().regex(/^0x[0-9a-fA-F]{40}$/);

const token = z.object({ address: wallet, decimals: z.number().int().min(0).max(255) });

export const merchantQrRequestSchema = z.object({
  id: z.string().uuid(),
  createdAt: z.string().datetime(),
  receiverAddress: wallet,
  receiveCoin: z.string(),
  amount: z.string().nullable(),
  payCoin: z.string().nullable(),
  payAmount: z.string().nullable(),
  receiveToken: token.nullable(),
  payToken: token.nullable(),
  reference: z.string().nullable(),
  singleUse: z.boolean(),
  expiresAt: z.string().datetime().nullable(),
  status: z.enum(["open", "processing", "paid", "expired", "canceled"]),
});

export const merchantQrListSchema = z.object({
  owner: wallet,
  chainId: z.number().int(),
  requests: z.array(merchantQrRequestSchema).max(merchantQrPageSize),
  nextOffset: z.number().int().nonnegative().nullable(),
});

export const merchantQrDetailSchema = z.object({
  owner: wallet,
  chainId: z.number().int(),
  request: merchantQrRequestSchema.extend({
    checkoutUrl: z.string().url(),
    items: z.array(z.object({
      name: z.string(), quantity: z.number().int().positive(), unitPrice: z.string(), coin: z.string().nullable(),
    })).max(80).default([]),
  }),
  payments: z.array(merchantPaymentSchema).max(merchantPaymentPageSize),
  nextOffset: z.number().int().nonnegative().nullable(),
});
