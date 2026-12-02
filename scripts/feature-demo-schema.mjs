import { fileURLToPath } from "node:url";
import { readMigrationFiles } from "drizzle-orm/migrator";

const migrationsFolder = fileURLToPath(new URL("../drizzle/demo-migrations/", import.meta.url));

/** Run on one checked-out client so concurrent replicas serialize inside the same transaction. */
export async function ensureFeatureDemoMigrations(client) {
  const migrations = readMigrationFiles({ migrationsFolder });
  await client.query("BEGIN");
  try {
    await client.query("SELECT pg_advisory_xact_lock(hashtext('serapay-feature-demo-migrations'))");
    const { rows: [journal] } = await client.query(
      "SELECT to_regclass('sera_demo.__drizzle_migrations') IS NOT NULL AS present",
    );
    if (!journal.present) {
      await client.query('CREATE SCHEMA IF NOT EXISTS "sera_demo"');
      await client.query(`CREATE TABLE "sera_demo"."__drizzle_migrations" (
        id serial PRIMARY KEY, hash text NOT NULL, created_at bigint
      )`);
    }
    // Match the existing Drizzle journal so manual and automatic upgrades use the same history.
    const { rows: [last] } = await client.query(
      'SELECT created_at FROM "sera_demo"."__drizzle_migrations" ORDER BY created_at DESC LIMIT 1',
    );
    for (const migration of migrations) {
      if (last && Number(last.created_at) >= migration.folderMillis) continue;
      for (const statement of migration.sql) await client.query(statement);
      await client.query(
        'INSERT INTO "sera_demo"."__drizzle_migrations" (hash, created_at) VALUES ($1, $2)',
        [migration.hash, migration.folderMillis],
      );
    }
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  }
}
