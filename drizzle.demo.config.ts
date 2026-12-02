import { defineConfig } from "drizzle-kit";

export default defineConfig({
  dialect: "postgresql",
  schema: "./drizzle/demo-schema.ts",
  out: "./drizzle/demo-migrations",
  schemaFilter: ["sera_demo"],
  migrations: { schema: "sera_demo" },
});
