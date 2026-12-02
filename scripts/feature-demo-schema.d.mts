import type { ClientBase } from "pg";

export function ensureFeatureDemoMigrations(client: ClientBase): Promise<void>;
