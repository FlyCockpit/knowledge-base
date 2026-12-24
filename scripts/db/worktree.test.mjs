import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { DEFAULT_MAIN_DB, localDatabaseNames } from "./lib/local-db-name.mjs";
import { adoptRefusal, withDatabaseUrl } from "./worktree.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const WORKTREE_SCRIPT = path.join(ROOT, "scripts/db/worktree.mjs");

/** Fake git metadata: /main is the main checkout, anything else a linked worktree. */
const gitRead = (cwd, args) => (args.includes("--git-common-dir") ? "/main/.git" : `${cwd}/.git`);

test("--adopt refuses an EXPECTED_DB that changes the main checkout's database", () => {
  assert.equal(adoptRefusal({ cwd: "/main", env: {}, gitRead }), null);
  assert.equal(
    adoptRefusal({ cwd: "/main", env: { EXPECTED_DB: DEFAULT_MAIN_DB }, gitRead }),
    null,
  );
  assert.match(
    adoptRefusal({ cwd: "/main", env: { EXPECTED_DB: "myapp" }, gitRead }) ?? "",
    /refuses EXPECTED_DB/,
  );
});

test("--adopt in a linked worktree ignores EXPECTED_DB (worktree names are always derived)", () => {
  assert.equal(adoptRefusal({ cwd: "/wt", env: { EXPECTED_DB: "myapp" }, gitRead }), null);
});

test("withDatabaseUrl replaces the live line and collapses duplicates", () => {
  assert.equal(
    withDatabaseUrl("A=1\nDATABASE_URL=x\nexport DATABASE_URL=y\n", "z"),
    "A=1\nDATABASE_URL=z\n",
  );
  assert.equal(withDatabaseUrl("A=1\n", "z"), "A=1\nDATABASE_URL=z\n");
});

test("db:worktree strictly rejects non-localhost hosts even if TEST_DB_HOST is set", () => {
  const { main } = localDatabaseNames({ cwd: ROOT, env: {} });
  for (const host of ["postgres", "203.0.113.10", "db.example.com"]) {
    const result = spawnSync(process.execPath, [WORKTREE_SCRIPT, "--adopt"], {
      cwd: ROOT,
      encoding: "utf8",
      env: {
        PATH: process.env.PATH,
        DATABASE_URL: `postgresql://postgres@${host}:5432/${main}`,
        TEST_DB_HOST: host,
        TEST_DB_PORT: "5432",
      },
    });
    assert.equal(result.status, 1, `${host}: ${result.stdout}${result.stderr}`);
    assert.match(result.stderr, /not a local Postgres/);
  }
});

test("db:worktree rejects query-parameter connection redirects before connecting", () => {
  const { main } = localDatabaseNames({ cwd: ROOT, env: {} });
  for (const param of [
    "host=remote.invalid",
    "hostaddr=203.0.113.10",
    "port=6543",
    "dbname=other",
  ]) {
    const result = spawnSync(process.execPath, [WORKTREE_SCRIPT, "--adopt"], {
      cwd: ROOT,
      encoding: "utf8",
      env: {
        PATH: process.env.PATH,
        DATABASE_URL: `postgresql://postgres@localhost:5432/${main}?${param}`,
      },
    });
    assert.notEqual(result.status, 0, `${param}: ${result.stdout}${result.stderr}`);
    assert.match(result.stderr, /can redirect the connection/);
  }
});
