import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

// The credential sweeps and auth token lookups run on every password change
// and sign-in; their columns must stay indexed. Read both the model and the
// committed migrations so drift fails here, not on a production table scan.

const SCHEMA_DIR = join(import.meta.dirname, "../prisma/schema");
const MIGRATIONS_DIR = join(import.meta.dirname, "../prisma/migrations");

const authSchema = readFileSync(join(SCHEMA_DIR, "auth.prisma"), "utf8");
const blocksOf = (model: string) =>
  authSchema.split("model ").filter((block) => block.startsWith(`${model} {`))[0] ?? "";

/** All committed migration SQL. A release merges migration folders, so no folder is named here. */
function migrationSql(): string {
  return readdirSync(MIGRATIONS_DIR, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => readFileSync(join(MIGRATIONS_DIR, entry.name, "migration.sql"), "utf8"))
    .join("\n");
}

describe("auth lookup indexes", () => {
  it("indexes Session(impersonatedBy) and Verification(value) in the schema", () => {
    expect(blocksOf("Session")).toContain("@@index([impersonatedBy])");
    expect(blocksOf("Verification")).toContain("@@index([value], type: Hash)");
  });

  it("adds both indexes in a committed migration", () => {
    const sql = migrationSql();
    expect(sql).toContain(
      'CREATE INDEX "session_impersonatedBy_idx" ON "session"("impersonatedBy")',
    );
    expect(sql).toContain(
      'CREATE INDEX "verification_value_idx" ON "verification" USING HASH ("value")',
    );
  });
});
