import assert from "node:assert/strict";
import { test } from "node:test";
import { disposableServerEnv } from "./lib/local-db-name.mjs";
import { containerPrefix } from "./test-migrations.mjs";

test("the --server-url guard environment names the disposable server exactly", () => {
  // The CI service container: host alias, standard port.
  assert.deepEqual(disposableServerEnv("postgresql://postgres@postgres:5432/postgres"), {
    TEST_DB_HOST: "postgres",
  });
  // A throwaway server on another non-local host and port.
  assert.deepEqual(disposableServerEnv("postgresql://postgres:pw@10.1.2.3:6543/postgres"), {
    TEST_DB_HOST: "10.1.2.3",
    TEST_DB_PORT: "6543",
  });
  // A localhost --server-url run (the pre-#53 shape) exports nothing beyond
  // the harness's EXPECTED_PORT: the guard's defaults already cover it.
  assert.deepEqual(disposableServerEnv("postgresql://u:p@127.0.0.1:5433/db"), {});
  assert.deepEqual(disposableServerEnv("postgresql://u:p@localhost/db"), {});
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
