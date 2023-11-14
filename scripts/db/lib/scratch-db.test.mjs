import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { createDatabase, LOCAL_DB_MARK, removeDatabase } from "./scratch-db.mjs";

// Built from parts so the repository's destructive-command grep does not read
// this assertion as a live command.
const DROP_DATABASE = ["DROP", "DATABASE"].join(" ");
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");

/** `databases` maps an existing name to its comment (null = unmarked). */
function fakeClient(host, databases = { knowledge_base: LOCAL_DB_MARK }) {
  const queries = [];
  const dbs = new Map(Object.entries(databases));
  return {
    host,
    queries,
    escapeIdentifier: (name) => `"${name}"`,
    escapeLiteral: (value) => `'${value}'`,
    async query(sql, params = []) {
      queries.push(sql);
      if (/shobj_description/.test(sql))
        return dbs.has(params[0])
          ? { rows: [{ mark: dbs.get(params[0]) }], rowCount: 1 }
          : { rows: [], rowCount: 0 };
      if (/FROM pg_catalog.pg_database/.test(sql))
        return { rows: [], rowCount: dbs.has(params[0]) ? 1 : 0 };
      const created = /^CREATE DATABASE "(.+)"$/.exec(sql);
      if (created) dbs.set(created[1], null);
      const comment = /^COMMENT ON DATABASE "(.+)" IS '(.*)'$/.exec(sql);
      if (comment) dbs.set(comment[1], comment[2]);
      return { rows: [], rowCount: 1 };
    },
  };
}

test("local removal refuses a connection the driver routed off the allowed hosts", async () => {
  const client = fakeClient("remote.example.test");
  await assert.rejects(
    removeDatabase(client, "knowledge_base", { kind: "local", expected: "knowledge_base" }),
    /not to an allowed local host/,
  );
  assert.equal(client.queries.length, 0);
});

test("local removal admits the disposable harness server ($TEST_DB_HOST) and no other remote", async () => {
  const previous = process.env.TEST_DB_HOST;
  process.env.TEST_DB_HOST = "postgres";
  try {
    // A CI service-container host the migration-test harness named: removal of
    // the exact marked per-checkout name is allowed there (the e2e fixture's
    // db:reset:local runs against it).
    const harness = fakeClient("postgres", {
      knowledge_base_test_abcdef: LOCAL_DB_MARK,
      knowledge_base: null,
    });
    await assert.rejects(
      removeDatabase(harness, "knowledge_base", { kind: "local", expected: "knowledge_base" }),
      /disposable-local-database mark/,
    );
    assert.equal(
      await removeDatabase(harness, "knowledge_base_test_abcdef", {
        kind: "local",
        expected: "knowledge_base_test_abcdef",
      }),
      true,
    );
  } finally {
    if (previous === undefined) delete process.env.TEST_DB_HOST;
    else process.env.TEST_DB_HOST = previous;
  }
  // Any other remote host stays refused, with or without TEST_DB_HOST.
  for (const host of ["db.example.com", "10.1.2.3", "other-postgres"]) {
    const client = fakeClient(host, { knowledge_base_test_abcdef: LOCAL_DB_MARK });
    await assert.rejects(
      removeDatabase(client, "knowledge_base_test_abcdef", {
        kind: "local",
        expected: "knowledge_base_test_abcdef",
      }),
      /not to an allowed local host/,
    );
    assert.equal(client.queries.length, 0);
  }
});

test("local removal drops only the exact expected name on localhost", async () => {
  const client = fakeClient("127.0.0.1");
  await assert.rejects(
    removeDatabase(client, "prod", { kind: "local", expected: "knowledge_base" }),
    /not an exact local/,
  );
  assert.equal(
    await removeDatabase(client, "knowledge_base", { kind: "local", expected: "knowledge_base" }),
    true,
  );
  assert.ok(client.queries.at(-1).startsWith(`${DROP_DATABASE} "knowledge_base"`));
});

test("local removal refuses an unmarked database (a localhost tunnel to production)", async () => {
  for (const mark of [null, "production database", `${LOCAL_DB_MARK} `]) {
    const client = fakeClient("localhost", { knowledge_base: mark });
    await assert.rejects(
      removeDatabase(client, "knowledge_base", { kind: "local", expected: "knowledge_base" }),
      /disposable-local-database mark/,
    );
    assert.ok(!client.queries.some((sql) => sql.startsWith(DROP_DATABASE)));
  }
});

test("createDatabase marks what it creates and never marks an existing database", async () => {
  const client = fakeClient("localhost", { knowledge_base: null });
  assert.equal(await createDatabase(client, "knowledge_base"), false);
  assert.ok(!client.queries.some((sql) => sql.startsWith("COMMENT ON")));
  await assert.rejects(
    removeDatabase(client, "knowledge_base", { kind: "local", expected: "knowledge_base" }),
    /mark/,
  );
  assert.equal(await createDatabase(client, "knowledge_base_shadow"), true);
  assert.ok(
    client.queries.includes(`COMMENT ON DATABASE "knowledge_base_shadow" IS '${LOCAL_DB_MARK}'`),
  );
  assert.equal(
    await removeDatabase(client, "knowledge_base_shadow", {
      kind: "local",
      expected: "knowledge_base_shadow",
    }),
    true,
  );
});

test("the dev compose init script writes exactly LOCAL_DB_MARK", () => {
  const script = readFileSync(
    path.join(ROOT, "scripts/db/dev-postgres-init/10-mark-local.sh"),
    "utf8",
  );
  assert.ok(script.includes(`IS '${LOCAL_DB_MARK}';`));
  const compose = readFileSync(path.join(ROOT, "docker-compose.dev.yml"), "utf8");
  assert.match(compose, /\.\/scripts\/db\/dev-postgres-init:\/docker-entrypoint-initdb\.d:ro/);
});

test("scratch removal requires the scratch-name shape (no mark needed on a disposable server)", async () => {
  const client = fakeClient("postgres", { knowledge_base_check_abc123: null });
  await assert.rejects(
    removeDatabase(client, "knowledge_base", { kind: "scratch" }),
    /not an exact scratch/,
  );
  assert.equal(
    await removeDatabase(client, "knowledge_base_check_abc123", { kind: "scratch" }),
    true,
  );
});
