import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  containerPrefix,
  FIXTURE_DIR_PREFIX,
  fixtureEnv,
  patchFixtureServer,
  runtimePrismaEnv,
  stripConflictingDbEnv,
} from "./test-migrations.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

/** Minimal temp fixture containing only the guard scripts and package metadata. */
function makeGuardFixture() {
  const repo = mkdtempSync(path.join(tmpdir(), FIXTURE_DIR_PREFIX));
  for (const rel of [
    "scripts/assert-local-database.sh",
    "scripts/db",
    "scripts/lib/bounded-child.mjs",
    "package.json",
  ]) {
    cpSync(path.join(ROOT, rel), path.join(repo, rel), {
      recursive: true,
      filter: (src) => !/\.test\.mjs$/.test(src),
    });
  }
  symlinkSync(path.join(ROOT, "node_modules"), path.join(repo, "node_modules"));
  return repo;
}

function runGuard(repo, cmdArgs, url, extraEnv = {}) {
  return spawnSync("bash", [path.join(repo, "scripts/assert-local-database.sh"), ...cmdArgs], {
    cwd: repo,
    encoding: "utf8",
    env: {
      PATH: process.env.PATH,
      DATABASE_URL: url,
      ...extraEnv,
    },
  });
}

test("fixtureEnv and runtimePrismaEnv strip all PG*, TEST_DB_*, guard escapes, and DB targets", () => {
  const dirty = {
    PATH: "/usr/bin",
    DATABASE_URL: "postgresql://postgres@db.example.com:5432/prod",
    SHADOW_DATABASE_URL: "postgresql://postgres@db.example.com:5432/prod_shadow",
    CHECK_DATABASE_URL: "postgresql://postgres@postgres:5432/postgres",
    DIRECT_URL: "postgresql://postgres@db.example.com:5432/prod",
    ASSERT_LOCAL_DB_ESCAPE: "I_UNDERSTAND_THIS_CAN_DESTROY_DATA",
    ALLOW_NONLOCAL_DB_MIGRATE_APPLY: "I_UNDERSTAND_THIS_CAN_DESTROY_DATA",
    EXPECTED_DB: "other_db",
    BACKUP_ENABLED: "true",
    BACKUP_S3_BUCKET: "prod-backups",
    TEST_DB_HOST: "postgres",
    TEST_DB_PORT: "5432",
    TEST_DB_EXTRA: "stale",
    PGHOST: "db.example.com",
    PGHOSTADDR: "203.0.113.10",
    PGPORT: "6543",
    PGDATABASE: "prod",
    PGUSER: "admin",
    PGPASSWORD: "stale",
    PGOPTIONS: "-c search_path=evil",
    PGSSLMODE: "require",
    PGSSLNEGOTIATION: "direct",
    PGCLIENT_ENCODING: "LATIN1",
    PGCONNECT_TIMEOUT: "1",
    PGAPPNAME: "stale-app",
  };
  const sanitized = fixtureEnv({ port: "5433" }, dirty);
  assert.equal(sanitized.PATH, "/usr/bin");
  assert.equal(sanitized.EXPECTED_PORT, "5433");
  assert.equal(sanitized.CHECKPOINT_DISABLE, "1");
  const strippedKeys = [
    "DATABASE_URL",
    "SHADOW_DATABASE_URL",
    "CHECK_DATABASE_URL",
    "DIRECT_URL",
    "ASSERT_LOCAL_DB_ESCAPE",
    "ALLOW_NONLOCAL_DB_MIGRATE_APPLY",
    "EXPECTED_DB",
    "BACKUP_ENABLED",
    "BACKUP_S3_BUCKET",
    "TEST_DB_HOST",
    "TEST_DB_PORT",
    "TEST_DB_EXTRA",
    "PGHOST",
    "PGHOSTADDR",
    "PGPORT",
    "PGDATABASE",
    "PGUSER",
    "PGPASSWORD",
    "PGOPTIONS",
    "PGSSLMODE",
    "PGSSLNEGOTIATION",
    "PGCLIENT_ENCODING",
    "PGCONNECT_TIMEOUT",
    "PGAPPNAME",
  ];
  for (const key of strippedKeys) {
    assert.equal(key in sanitized, false, `${key} should be stripped`);
  }

  // runtimePrismaEnv applies the same sanitization while preserving explicit call env.
  const runtimeEnv = runtimePrismaEnv(
    { port: "5433" },
    { DATABASE_URL: "postgresql://postgres@postgres:5433/knowledge_base_test_abc123" },
    dirty,
  );
  assert.equal(runtimeEnv.PATH, "/usr/bin");
  assert.equal(runtimeEnv.EXPECTED_PORT, "5433");
  assert.equal(runtimeEnv.CHECKPOINT_DISABLE, "1");
  assert.equal(
    runtimeEnv.DATABASE_URL,
    "postgresql://postgres@postgres:5433/knowledge_base_test_abc123",
  );
  for (const key of strippedKeys.filter((k) => k !== "DATABASE_URL")) {
    assert.equal(key in runtimeEnv, false, `runtimePrismaEnv should strip ${key}`);
  }

  // stripConflictingDbEnv cleans an env object in-place (used on process.env in runSteps).
  const inPlace = { ...dirty };
  stripConflictingDbEnv(inPlace);
  assert.equal(inPlace.PATH, "/usr/bin");
  for (const key of strippedKeys) {
    assert.equal(key in inPlace, false, `stripConflictingDbEnv should remove ${key}`);
  }
});

test("patchFixtureServer enforces canonical fixture containment, rejects symlinks and .. traversal", () => {
  const prodGuardBefore = readFileSync(path.join(ROOT, "scripts/assert-local-database.sh"), "utf8");
  assert.throws(
    () => patchFixtureServer(ROOT, "postgresql://postgres@postgres:5432/postgres"),
    /refusing to patch the real repository checkout/,
  );

  const repo = makeGuardFixture();
  const nonFixtureDir = mkdtempSync(path.join(tmpdir(), "kb-not-a-fixture-"));
  const symlinkAlias = path.join(tmpdir(), `${FIXTURE_DIR_PREFIX}symlink-root-${process.pid}`);
  const outsideDir = mkdtempSync(path.join(tmpdir(), "kb-outside-target-"));
  const outsideGuard = path.join(outsideDir, "assert-local-database.sh");
  writeFileSync(outsideGuard, prodGuardBefore);
  try {
    // Reject invalid hostname.
    assert.throws(
      () => patchFixtureServer(repo, "postgresql://postgres@bad%20host:5432/postgres"),
      /unexpected server host/,
    );

    // Reject a symlinked repo alias in tmpdir pointing to ROOT.
    symlinkSync(ROOT, symlinkAlias);
    assert.throws(
      () => patchFixtureServer(symlinkAlias, "postgresql://postgres@postgres:5432/postgres"),
      /symlinked fixture repo/,
    );

    // Reject a directory outside the fixture prefix and tmpdir itself.
    assert.throws(
      () => patchFixtureServer(nonFixtureDir, "postgresql://postgres@postgres:5432/postgres"),
      /non-fixture directory/,
    );
    assert.throws(
      () => patchFixtureServer(tmpdir(), "postgresql://postgres@postgres:5432/postgres"),
      /outside tmpdir/,
    );

    // Reject `..` traversal escaping the fixture repo (both raw `..` and resolved paths).
    const rawTraversalToRoot = `${repo}/../${path.relative(tmpdir(), ROOT)}`;
    assert.throws(
      () => patchFixtureServer(rawTraversalToRoot, "postgresql://postgres@postgres:5432/postgres"),
      /parent traversal/,
    );
    const rawTraversalToSelf = `${repo}/scripts/..`;
    assert.throws(
      () => patchFixtureServer(rawTraversalToSelf, "postgresql://postgres@postgres:5432/postgres"),
      /parent traversal/,
    );
    const resolvedTraversalToRoot = path.resolve(repo, "..", path.relative(tmpdir(), ROOT));
    assert.throws(
      () =>
        patchFixtureServer(resolvedTraversalToRoot, "postgresql://postgres@postgres:5432/postgres"),
      /refusing to patch the real repository checkout/,
    );

    // Reject a symlinked guard file pointing outside the fixture repo, leaving target untouched.
    const symlinkedGuardRepo = makeGuardFixture();
    try {
      const target = path.join(symlinkedGuardRepo, "scripts/assert-local-database.sh");
      rmSync(target);
      symlinkSync(outsideGuard, target);
      assert.throws(
        () =>
          patchFixtureServer(symlinkedGuardRepo, "postgresql://postgres@postgres:5432/postgres"),
        /symlinked fixture path/,
      );
      assert.equal(readFileSync(outsideGuard, "utf8"), prodGuardBefore);
    } finally {
      rmSync(symlinkedGuardRepo, { recursive: true, force: true });
    }

    // Reject a symlinked intermediate directory before any write happens (atomic pre-validation).
    const symlinkedDirRepo = makeGuardFixture();
    try {
      const guardBefore = readFileSync(
        path.join(symlinkedDirRepo, "scripts/assert-local-database.sh"),
        "utf8",
      );
      const libDir = path.join(symlinkedDirRepo, "scripts/db/lib");
      rmSync(libDir, { recursive: true, force: true });
      symlinkSync(path.join(ROOT, "scripts/db/lib"), libDir);
      assert.throws(
        () => patchFixtureServer(symlinkedDirRepo, "postgresql://postgres@postgres:5433/postgres"),
        /symlinked fixture path/,
      );
      assert.equal(
        readFileSync(path.join(symlinkedDirRepo, "scripts/assert-local-database.sh"), "utf8"),
        guardBefore,
      );
    } finally {
      rmSync(symlinkedDirRepo, { recursive: true, force: true });
    }

    assert.equal(
      readFileSync(path.join(ROOT, "scripts/assert-local-database.sh"), "utf8"),
      prodGuardBefore,
    );
  } finally {
    rmSync(symlinkAlias, { force: true });
    rmSync(repo, { recursive: true, force: true });
    rmSync(nonFixtureDir, { recursive: true, force: true });
    rmSync(outsideDir, { recursive: true, force: true });
  }
});

test("patchFixtureServer keeps localhost fixtures strictly localhost-only on default and custom ports", () => {
  const defaultRepo = makeGuardFixture();
  const customPortRepo = makeGuardFixture();
  try {
    const defaultResult = patchFixtureServer(
      defaultRepo,
      "postgresql://postgres@localhost:5432/postgres",
    );
    assert.deepEqual(defaultResult, { host: "localhost", port: "5432", patched: false });
    assert.equal(
      runGuard(
        defaultRepo,
        ["db:worktree", "--shadow"],
        "postgresql://postgres@localhost:5432/knowledge_base",
      ).status,
      0,
    );
    assert.equal(
      runGuard(
        defaultRepo,
        ["db:worktree", "--shadow"],
        "postgresql://postgres@postgres:5432/knowledge_base",
      ).status,
      1,
    );

    const customResult = patchFixtureServer(
      customPortRepo,
      "postgresql://postgres@127.0.0.1:5433/postgres",
    );
    assert.deepEqual(customResult, { host: "127.0.0.1", port: "5433", patched: false });
    assert.equal(
      runGuard(
        customPortRepo,
        ["db:worktree", "--shadow"],
        "postgresql://postgres@127.0.0.1:5433/knowledge_base",
      ).status,
      0,
    );
    assert.equal(
      runGuard(
        customPortRepo,
        ["db:worktree", "--shadow"],
        "postgresql://postgres@127.0.0.1:5432/knowledge_base",
      ).status,
      1,
    );
    assert.equal(
      runGuard(
        customPortRepo,
        ["db:worktree", "--shadow"],
        "postgresql://postgres@postgres:5433/knowledge_base",
      ).status,
      1,
    );
  } finally {
    rmSync(defaultRepo, { recursive: true, force: true });
    rmSync(customPortRepo, { recursive: true, force: true });
  }
});

test("patchFixtureServer scopes container host allowance to the temp fixture and keeps redirect rejection intact", async () => {
  const prodGuardBefore = readFileSync(path.join(ROOT, "scripts/assert-local-database.sh"), "utf8");
  const repo = makeGuardFixture();
  const customPortRepo = makeGuardFixture();
  try {
    // Default CI port 5432 with container host `postgres`.
    const patched = patchFixtureServer(repo, "postgresql://postgres@postgres:5432/postgres");
    assert.deepEqual(patched, { host: "postgres", port: "5432", patched: true });

    for (const cmdArgs of [
      ["db:worktree", "--shadow"],
      ["db:migrate", "--shadow"],
      ["db:migrate:apply"],
      ["db:reset:local"],
    ]) {
      const ok = runGuard(repo, cmdArgs, "postgresql://postgres@postgres:5432/knowledge_base");
      assert.equal(ok.status, 0, `${cmdArgs.join(" ")}: ${ok.stderr}`);
    }

    // Wrong port, unrelated hosts, public IP, and query redirects remain refused.
    assert.equal(
      runGuard(
        repo,
        ["db:worktree", "--shadow"],
        "postgresql://postgres@postgres:5433/knowledge_base",
      ).status,
      1,
    );
    assert.equal(
      runGuard(
        repo,
        ["db:worktree", "--shadow"],
        "postgresql://postgres@db.example.com:5432/knowledge_base",
      ).status,
      1,
    );
    assert.equal(
      runGuard(repo, ["db:reset:local"], "postgresql://postgres@203.0.113.10:5432/knowledge_base")
        .status,
      1,
    );
    for (const param of [
      "host=remote.invalid",
      "hostaddr=203.0.113.10",
      "port=6543",
      "dbname=other",
    ]) {
      const redirect = runGuard(
        repo,
        ["db:worktree", "--shadow"],
        `postgresql://postgres@postgres:5432/knowledge_base?${param}`,
      );
      assert.notEqual(redirect.status, 0, param);
      assert.match(redirect.stderr, /can redirect the connection/);
    }

    // Fixture local-db-name.mjs and scratch-db.mjs admit `postgres` and still refuse other remotes.
    const fixtureLocalNames = await import(
      pathToFileURL(path.join(repo, "scripts/db/lib/local-db-name.mjs")).href
    );
    assert.equal(fixtureLocalNames.isLocalHost("postgres"), true);
    assert.equal(fixtureLocalNames.isLocalHost("db.example.com"), false);
    assert.equal(fixtureLocalNames.isLocalHost("203.0.113.10"), false);

    const fixtureScratchDb = await import(
      pathToFileURL(path.join(repo, "scripts/db/lib/scratch-db.mjs")).href
    );
    const makeFakeClient = (host) => ({
      host,
      escapeIdentifier: (name) => `"${name}"`,
      escapeLiteral: (value) => `'${value}'`,
      async query(sql) {
        if (/shobj_description/.test(sql)) {
          return { rows: [{ mark: fixtureScratchDb.LOCAL_DB_MARK }], rowCount: 1 };
        }
        return { rows: [], rowCount: 1 };
      },
    });
    assert.equal(
      await fixtureScratchDb.removeDatabase(makeFakeClient("postgres"), "knowledge_base", {
        kind: "local",
        expected: "knowledge_base",
      }),
      true,
    );
    await assert.rejects(
      fixtureScratchDb.removeDatabase(makeFakeClient("db.example.com"), "knowledge_base", {
        kind: "local",
        expected: "knowledge_base",
      }),
      /not to localhost/,
    );

    // Fixture worktree.mjs refuses ?host= redirects before connecting.
    const worktreeRedirect = spawnSync(
      process.execPath,
      [path.join(repo, "scripts/db/worktree.mjs"), "--adopt"],
      {
        cwd: repo,
        encoding: "utf8",
        env: {
          PATH: process.env.PATH,
          DATABASE_URL: "postgresql://postgres@postgres:5432/knowledge_base?host=remote.invalid",
        },
      },
    );
    assert.notEqual(worktreeRedirect.status, 0);
    assert.match(worktreeRedirect.stderr, /can redirect the connection/);

    // Non-default port 5433 with container host `postgres`.
    const patchedPort = patchFixtureServer(
      customPortRepo,
      "postgresql://postgres@postgres:5433/postgres",
    );
    assert.deepEqual(patchedPort, { host: "postgres", port: "5433", patched: true });
    assert.equal(
      runGuard(
        customPortRepo,
        ["db:worktree", "--shadow"],
        "postgresql://postgres@postgres:5433/knowledge_base",
      ).status,
      0,
    );
    assert.equal(
      runGuard(
        customPortRepo,
        ["db:worktree", "--shadow"],
        "postgresql://postgres@postgres:5432/knowledge_base",
      ).status,
      1,
    );

    // Production guard in the real checkout was never modified.
    assert.equal(
      readFileSync(path.join(ROOT, "scripts/assert-local-database.sh"), "utf8"),
      prodGuardBefore,
    );
  } finally {
    rmSync(repo, { recursive: true, force: true });
    rmSync(customPortRepo, { recursive: true, force: true });
  }
});

test("the throwaway container: the flag replaces the name, TEST_CONTAINER_PREFIX goes in front", () => {
  assert.equal(containerPrefix([], {}), "knowledge-base-test-migrations");
  assert.equal(
    containerPrefix([], { TEST_CONTAINER_PREFIX: "" }),
    "knowledge-base-test-migrations",
  );
  assert.equal(
    containerPrefix([], { TEST_CONTAINER_PREFIX: "ci-x" }),
    "ci-x-knowledge-base-test-migrations",
  );
  assert.equal(
    containerPrefix([], { TEST_CONTAINER_PREFIX: "ci-x-" }),
    "ci-x-knowledge-base-test-migrations",
  );
  // The flag wins over the variable.
  assert.equal(
    containerPrefix(["node", "x", "--container-prefix", "ci-2"], {
      TEST_CONTAINER_PREFIX: "ci-x",
    }),
    "ci-2",
  );
  for (const bad of ["Bad_Prefix", "kb-x", "a-kb-test", "-x", "x".repeat(33)])
    assert.throws(
      () => containerPrefix([], { TEST_CONTAINER_PREFIX: bad }),
      /TEST_CONTAINER_PREFIX must be/,
      bad,
    );
  assert.throws(
    () => containerPrefix(["node", "x", "--container-prefix"], {}),
    /--container-prefix/,
  );
});
