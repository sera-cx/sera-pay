import { randomBytes, randomUUID } from "node:crypto";
import { Client } from "pg";
import { expect, it, vi } from "vitest";
import { ensureFeatureDemoMigrations } from "../scripts/feature-demo-schema.mjs";

// Use a disposable database with the public merchant migrations applied.
// The optional runtime URL may point to a transaction pooler or a DML-only role.
const testDb = process.env.SERA_DEMO_TEST_DATABASE_URL;
it.skipIf(!testDb)("keeps same-ID merchant and payment records isolated with the default search path", async () => {
  const admin = new Client({ connectionString: testDb });
  await admin.connect();
  const runtimeUrl = process.env.SERA_DEMO_TEST_RUNTIME_URL || testDb!;
  const merchantId = randomUUID();
  const paymentId = randomUUID();
  const wallet = "0x" + randomBytes(20).toString("hex");
  const hash = "0x" + randomBytes(32).toString("hex");
  try {
    await ensureFeatureDemoMigrations(admin);
    await admin.query('INSERT INTO public.merchants (id,"walletAddress",name,"apiKey") VALUES ($1,$2,$3,$4)',
      [merchantId, wallet, "Public store", randomUUID()]);
    await admin.query('INSERT INTO public.transactions (id,"merchantId","toAddress",coin,amount,"chainId") VALUES ($1,$2,$3,$4,21,1)',
      [paymentId, merchantId, wallet, "USDC"]);

    vi.stubEnv("DATABASE_URL", runtimeUrl);
    const db = await import("./demo/db");
    await db.assertDemoStorageReady();
    expect(await db.getMerchantByWallet(wallet)).toBeUndefined();
    expect(await db.getTransactionById(paymentId)).toBeUndefined();
    await db.createMerchant({ id: merchantId, walletAddress: wallet, name: "Demo store", apiKey: randomUUID() });
    await db.updateMerchant(merchantId, { name: "Updated demo store" }, wallet);
    const result = await db.createDirectTransactionWithReservation({ transaction: {
      id: paymentId, merchantId, toAddress: wallet, coin: "USDC", amount: "13",
      status: "pending", verified: 0, chainId: 11155111, txHash: hash,
    } });
    expect(result).toHaveProperty("transaction.id", paymentId);
    expect((await db.getMerchantByWallet(wallet))?.name).toBe("Updated demo store");
    expect((await db.getTransactionById(paymentId))?.chainId).toBe(11155111);
    expect((await admin.query('SELECT name FROM public.merchants WHERE id=$1', [merchantId])).rows[0].name).toBe("Public store");
    expect((await admin.query('SELECT "chainId" FROM public.transactions WHERE id=$1', [paymentId])).rows[0].chainId).toBe(1);
    // Only a confirmed, verified payment activates the ownership trigger.
    const runtime = new Client({ connectionString: runtimeUrl });
    await runtime.connect();
    try {
      await runtime.query("UPDATE sera_demo.transactions SET status='confirmed', verified=1 WHERE id=$1", [paymentId]);
    } finally { await runtime.end(); }
    expect((await admin.query('SELECT 1 FROM public.transaction_hash_ownership WHERE "txHash"=$1', [hash])).rowCount).toBe(0);
    expect((await admin.query('SELECT 1 FROM sera_demo.transaction_hash_ownership WHERE "txHash"=$1', [hash])).rowCount).toBe(1);
  } finally {
    vi.unstubAllEnvs();
    try {
      await admin.query('DELETE FROM sera_demo.transaction_hash_ownership WHERE "txHash"=$1', [hash]);
      await admin.query("DELETE FROM sera_demo.merchants WHERE id=$1", [merchantId]);
      await admin.query("DELETE FROM public.merchants WHERE id=$1", [merchantId]);
    } finally { await admin.end(); }
  }
});
