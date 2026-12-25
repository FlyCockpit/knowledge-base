import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

// The credential sweeps and auth token lookups run on every password change
// and sign-in; their columns must stay indexed. Read both the model and the
// committed index migration so drift fails here, not on a production table scan.

const SCHEMA_DIR = join(import.meta.dirname, "../prisma/schema");
const MIGRATIONS_DIR = join(import.meta.dirname, "../prisma/migrations");
const AUTH_SWEEP_INDEXES_MIGRATION = "20261225092432_add_auth_sweep_indexes";

const authSchema = readFileSync(join(SCHEMA_DIR, "auth.prisma"), "utf8");
const blocksOf = (model: string) =>
  authSchema.split("model ").filter((block) => block.startsWith(`${model} {`))[0] ?? "";

/** The repo's committed migrations in apply order (folder names sort by date prefix). */
function migrationFolders(): string[] {
  return readdirSync(MIGRATIONS_DIR, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
}

describe("auth lookup indexes", () => {
  it("indexes Session(impersonatedBy) and Verification(value) in the schema", () => {
    expect(blocksOf("Session")).toContain("@@index([impersonatedBy])");
    expect(blocksOf("Verification")).toContain("@@index([value], type: Hash)");
  });

  it("adds both indexes in an additive committed migration", () => {
    const folders = migrationFolders();
    expect(folders).toContain(AUTH_SWEEP_INDEXES_MIGRATION);
    const sql = readFileSync(
      join(MIGRATIONS_DIR, AUTH_SWEEP_INDEXES_MIGRATION, "migration.sql"),
      "utf8",
    );
    expect(sql).toContain(
      'CREATE INDEX "session_impersonatedBy_idx" ON "session"("impersonatedBy")',
    );
    expect(sql).toContain(
      'CREATE INDEX "verification_value_idx" ON "verification" USING HASH ("value")',
    );
    // Additive only: nothing already indexed is dropped or rewritten, and no
    // column changes, so the deploy never rewrites a live auth table.
    expect(sql).not.toMatch(/DROP (INDEX|TABLE|COLUMN)/);
    expect(sql).not.toMatch(/ALTER TABLE/);
  });
});
