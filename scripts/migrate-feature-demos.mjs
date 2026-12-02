import "dotenv/config";
import { Client } from "pg";
import { ensureFeatureDemoMigrations } from "./feature-demo-schema.mjs";

if (!process.env.DATABASE_URL)
  throw new Error("Set DATABASE_URL before migrating the feature demos.");
const client = new Client({ connectionString: process.env.DATABASE_URL });
await client.connect();
try {
  await ensureFeatureDemoMigrations(client);
  console.log("SeraPay feature demo schema is ready.");
} finally {
  await client.end();
}
