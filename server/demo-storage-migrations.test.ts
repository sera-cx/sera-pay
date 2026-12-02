import { describe, expect, it } from "vitest";
import { ensureFeatureDemoMigrations } from "../scripts/feature-demo-schema.mjs";
import type { ClientBase } from "pg";

function recordingClient(alreadyMigrated: boolean, failAt?: string) {
  const statements: string[] = [];
  const client = {
    async query(sql: string) {
      statements.push(sql);
      if (failAt && sql.includes(failAt)) throw new Error("database unavailable");
      if (sql.includes("to_regclass")) return { rows: [{ present: alreadyMigrated }] };
      if (sql.startsWith("SELECT created_at")) return { rows: alreadyMigrated ? [{ created_at: Number.MAX_SAFE_INTEGER }] : [] };
      return { rows: [] };
    },
  };
  return { client: client as ClientBase, statements };
}

describe("demo storage initialization", () => {
  it("provisions a new schema and journals the shipped SQL in one locked transaction", async () => {
    const { client, statements } = recordingClient(false);
    await ensureFeatureDemoMigrations(client);
    expect(statements.slice(0, 2)).toEqual(["BEGIN", expect.stringContaining("pg_advisory_xact_lock")]);
    expect(statements).toContain('CREATE SCHEMA IF NOT EXISTS "sera_demo"');
    expect(statements.some(sql => sql.includes('CREATE TABLE "sera_demo"."merchants"'))).toBe(true);
    expect(statements.at(-2)).toContain('INSERT INTO "sera_demo"."__drizzle_migrations"');
    expect(statements.at(-1)).toBe("COMMIT");
  });

  it("skips DDL on a fully provisioned database", async () => {
    const { client, statements } = recordingClient(true);
    await ensureFeatureDemoMigrations(client);
    expect(statements).toHaveLength(5);
    expect(statements.join("\n")).not.toMatch(/CREATE |INSERT /);
    expect(statements.at(-1)).toBe("COMMIT");
  });

  it("rolls back failed provisioning without marking the migration as applied", async () => {
    const { client, statements } = recordingClient(false, 'CREATE TABLE "sera_demo"."merchants"');
    await expect(ensureFeatureDemoMigrations(client)).rejects.toThrow("database unavailable");
    expect(statements.at(-1)).toBe("ROLLBACK");
    expect(statements.some(sql => sql.startsWith('INSERT INTO "sera_demo"."__drizzle_migrations"'))).toBe(false);
  });
});
