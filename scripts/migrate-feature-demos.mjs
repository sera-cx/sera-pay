import "dotenv/config";
import { fileURLToPath } from "node:url";
import { Client } from "pg";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";

if (!process.env.DATABASE_URL)
  throw new Error("Set DATABASE_URL before migrating the feature demos.");
const client = new Client({ connectionString: process.env.DATABASE_URL });
await client.connect();
try {
  // Serialize deployments that start against the same database.
  await client.query(
    "SELECT pg_advisory_lock(hashtext('serapay-feature-demo-migrations'))",
  );
  await migrate(drizzle(client), {
    migrationsFolder: fileURLToPath(
      new URL("../drizzle/demo-migrations/", import.meta.url),
    ),
    migrationsSchema: "sera_demo",
  });
  console.log("SeraPay feature demo schema is ready.");
} finally {
  await client.end();
}
