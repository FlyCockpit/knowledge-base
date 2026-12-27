/**
 * preview-start.sh must refuse to boot a preview against a non-local database
 * before anything starts, generate the root .env's secrets exactly once
 * (file 0600, values never printed, stable across re-runs), and drive the
 * repo's existing dev scripts in a fixed order with the preview env exported.
 *
 * Runs the REAL script from a scratch checkout with a stubbed `pnpm` on PATH
 * (dev-docker.test.mjs stub-PATH style). The child-guard preflight path is
 * string-replaced to a fixture path so tests never need root — the same thing
 * scripts/db/test-migrations.mjs does to its copies of the wrappers.
 */
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
// Credential-free URLs on purpose (the same style assert-local-database.sh's
// self-test uses): the script under test parses only the host, never
// credentials, and this file must not look like it carries any.
const REMOTE_URL = "postgresql://db.example.com:5432/knowledge_base";
const LOCAL_URL = "postgresql://localhost:5432/knowledge_base";
const GUARD_PATH = "/usr/local/bin/kb-child-guard";

const STUB_PNPM = `#!/usr/bin/env bash
printf 'pnpm %s\\n' "$*" >> "$FAKE_LOG"
env | grep -E "^(NODE_ENV|SIGNUP_ENABLED|ADMIN_EMAIL|SMTP_HOST|SMTP_PORT|SMTP_FROM|REDIS_URL|BETTER_AUTH_URL|KB_DATA_ROOT|SERVER_PORT|VITE_DEV_PORT|VITE_DEV_SERVER_URL)" >> "$FAKE_LOG"
case "$*" in
  "install")
    # Stand in for a real install: the wrappers' dotenv becomes loadable.
    mkdir -p "$REPO_ROOT/node_modules"
    [ -e "$REPO_ROOT/node_modules/dotenv" ] || ln -s "$REAL_ROOT/node_modules/dotenv" "$REPO_ROOT/node_modules/dotenv"
    exit 0 ;;
  "run dev:services")
    # Stand in for the compose stack: bind the REAL service ports (5432/6379)
    # with real protocol servers (scripts/lib/fake-pg-redis.mjs) so the
    # script's real readiness probe observes services become ready.
    # FAKE_PROTOCOL_PORTS entries are kind:port or kind:port:startingMs (a
    # Postgres that answers 57P03 "starting up" ErrorResponses for that many
    # ms before accepting — the fresh-volume initdb window, review P1).
    # Detached with a 120 s timeout backstop; pids recorded for the fixture's
    # cleanup to kill.
    for spec in $FAKE_PROTOCOL_PORTS; do
      kind="\${spec%%:*}"
      rest="\${spec#*:}"
      port="\${rest%%:*}"
      ms="\${rest#*:}"
      fake_args=""
      if [ "$ms" != "$port" ]; then fake_args="starting $ms"; fi
      setsid timeout -k 2 120 node "$REAL_ROOT/scripts/lib/fake-pg-redis.mjs" "$kind" "$port" $fake_args >/dev/null 2>&1 &
      echo $! >>"$FAKE_SERVICE_PIDS"
    done
    exit 0 ;;
  --filter*)
    echo "unexpected child start in prepare-only mode: $*" >&2
    exit 7 ;;
  *) exit 0 ;;
esac
`;

/** First value of `key` in a dotenv-shaped file, without regex games. */
function readEnvValue(file, key) {
  const prefix = [key, ""].join("=");
  const line = readFileSync(file, "utf8")
    .split("\n")
    .find((candidate) => candidate.startsWith(prefix));
  return line === undefined ? undefined : line.slice(prefix.length);
}

function fixture({ envEntries, files = {} } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "kb-preview-start-"));
  const repo = join(dir, "repo");
  mkdirSync(join(repo, "scripts/lib"), { recursive: true });
  mkdirSync(join(repo, "scripts/db/lib"), { recursive: true });
  let script = readFileSync(join(ROOT, "scripts/preview-start.sh"), "utf8");
  script = script.replaceAll(GUARD_PATH, join(dir, "child-guard"));
  const scriptPath = join(repo, "scripts/preview-start.sh");
  writeFileSync(scriptPath, script);
  chmodSync(scriptPath, 0o755);
  copyFileSync(
    join(ROOT, "scripts/assert-local-database.sh"),
    join(repo, "scripts/assert-local-database.sh"),
  );
  copyFileSync(
    join(ROOT, "scripts/lib/dev-docker-runtime.sh"),
    join(repo, "scripts/lib/dev-docker-runtime.sh"),
  );
  // Standalone (no repo-internal imports), so a single-file copy is enough.
  copyFileSync(
    join(ROOT, "scripts/init-kb-volumes.mjs"),
    join(repo, "scripts/init-kb-volumes.mjs"),
  );
  // The readiness probe the script execs from its own scripts/lib.
  copyFileSync(
    join(ROOT, "scripts/lib/socket-probe.mjs"),
    join(repo, "scripts/lib/socket-probe.mjs"),
  );
  copyFileSync(
    join(ROOT, "scripts/db/lib/local-db-name.mjs"),
    join(repo, "scripts/db/lib/local-db-name.mjs"),
  );
  copyFileSync(join(ROOT, ".env.example"), join(repo, ".env.example"));
  writeFileSync(
    join(repo, "package.json"),
    JSON.stringify({ name: "preview-fixture", private: true, type: "module" }, null, 2),
  );
  if (envEntries !== undefined) {
    writeFileSync(
      join(repo, ".env"),
      envEntries.map(([key, value]) => [key, value].join("=")).join("\n") + "\n",
    );
  }
  for (const [name, content] of Object.entries(files)) {
    writeFileSync(join(repo, name), content);
  }

  mkdirSync(join(dir, "stub"), { recursive: true });
  const stub = join(dir, "stub", "pnpm");
  writeFileSync(stub, STUB_PNPM);
  chmodSync(stub, 0o755);

  const log = join(dir, "calls.log");
  writeFileSync(log, "");
  const run = (extraEnv) =>
    spawnSync("bash", [scriptPath], {
      encoding: "utf8",
      env: {
        PATH: [join(dir, "stub"), process.env.PATH].join(":"),
        FAKE_LOG: log,
        FAKE_SERVICE_PIDS: join(dir, "service-pids"),
        REPO_ROOT: repo,
        REAL_ROOT: ROOT,
        PREVIEW_PREPARE_ONLY: "1",
        ...extraEnv,
      },
    });
  const guardPath = join(dir, "child-guard");
  return {
    dir,
    repo,
    run,
    log: () => readFileSync(log, "utf8"),
    envPath: join(repo, ".env"),
    guardPath,
    installGuard: () => {
      writeFileSync(guardPath, "#!/bin/sh\nexit 0\n");
      chmodSync(guardPath, 0o755);
    },
    // Kill the stub dev:services listeners (their detached process groups are
    // recorded by the stub) and remove the scratch checkout.
    cleanup: () => {
      try {
        const pidFile = join(dir, "service-pids");
        if (existsSync(pidFile)) {
          for (const pid of readFileSync(pidFile, "utf8").split(/\s+/).filter(Boolean)) {
            try {
              process.kill(-Number(pid), "SIGKILL");
            } catch {
              // Already gone.
            }
          }
        }
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  };
}

/** The exported env the stub recorded, keyed by name (last call wins). */
function recordedEnv(logText) {
  const env = new Map();
  for (const line of logText.split("\n")) {
    const eq = line.indexOf("=");
    if (eq <= 0 || !/^[A-Z_][A-Z0-9_]*$/.test(line.slice(0, eq))) continue;
    env.set(line.slice(0, eq), line.slice(eq + 1));
  }
  return env;
}

/**
 * Hold the service ports so the script sees Postgres/Redis as reachable.
 * The suite owns 5432/6379: run it on a machine where the dev stack is down
 * (the same contract scripts/dev-docker.test.mjs has on its ports).
 */
async function holdPorts(ports) {
  const servers = await Promise.all(
    ports.map(
      (port) =>
        new Promise((resolve, reject) => {
          const server = net.createServer();
          // Already in use on this machine (a real dev stack): good enough.
          server.once("error", (error) => {
            if (error.code === "EADDRINUSE") {
              reject(
                new Error(
                  `port ${port} is already in use — stop the dev stack (docker compose -f docker-compose.dev.yml down) before running this suite`,
                ),
              );
            } else {
              reject(error);
            }
          });
          server.listen(port, "127.0.0.1", () => resolve(server));
        }),
    ),
  );
  return () => {
    for (const server of servers) server?.close();
  };
}

test("refuses a remote DATABASE_URL before starting anything", () => {
  const f = fixture();
  try {
    const result = f.run({ DATABASE_URL: REMOTE_URL });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /refus/i);
    assert.match(result.stderr, /db\.example\.com/);
    assert.equal(f.log(), "");
    assert.equal(existsSync(f.envPath), false, ".env was created despite the remote database");
  } finally {
    f.cleanup();
  }
});

test("refuses a remote DATABASE_URL that only the root .env carried", () => {
  const f = fixture({ envEntries: [["DATABASE_URL", REMOTE_URL]] });
  try {
    const result = f.run();
    assert.notEqual(result.status, 0);
    assert.equal(f.log(), "");
    assert.equal(
      readEnvValue(f.envPath, "DATABASE_URL"),
      REMOTE_URL,
      ".env was rewritten despite the remote database",
    );
  } finally {
    f.cleanup();
  }
});

test("refuses a malformed DATABASE_URL without printing its password", () => {
  const f = fixture();
  try {
    const password = ["synthetic", "pw", "value"].join("-");
    const result = f.run({ DATABASE_URL: `postgresql://user:${password}@localhost:bad/kb` });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /could not be parsed/);
    assert.ok(!`${result.stdout}${result.stderr}`.includes(password), "the password was printed");
    assert.equal(f.log(), "");
  } finally {
    f.cleanup();
  }
});

test("generates missing secrets once: file 0600, values never printed, stable on re-run", async () => {
  const f = fixture({
    envEntries: [
      ["DATABASE_URL", LOCAL_URL],
      ["BETTER_AUTH_SECRET", ""],
      ["KB_MASTER_KEY", ""],
    ],
  });
  try {
    f.installGuard();
    const first = f.run({ FAKE_PROTOCOL_PORTS: "postgres:5432 redis:6379" });
    assert.equal(first.status, 0, first.stderr);
    const authSecret = readEnvValue(f.envPath, "BETTER_AUTH_SECRET");
    const masterKey = readEnvValue(f.envPath, "KB_MASTER_KEY");
    assert.ok(authSecret && authSecret.length >= 32, "BETTER_AUTH_SECRET was not generated");
    assert.ok(masterKey && masterKey.length >= 40, "KB_MASTER_KEY was not generated");
    assert.equal(statSync(f.envPath).mode & 0o777, 0o600, ".env is not 0600");
    for (const output of [first.stdout, first.stderr]) {
      assert.ok(!output.includes(authSecret), "BETTER_AUTH_SECRET value was printed");
      assert.ok(!output.includes(masterKey), "KB_MASTER_KEY value was printed");
    }
    assert.match(first.stdout, /BETTER_AUTH_SECRET: generated/);

    const second = f.run();
    assert.equal(second.status, 0, second.stderr);
    assert.equal(readEnvValue(f.envPath, "BETTER_AUTH_SECRET"), authSecret);
    assert.equal(readEnvValue(f.envPath, "KB_MASTER_KEY"), masterKey);
    assert.match(second.stdout, /BETTER_AUTH_SECRET: already set/);
    assert.doesNotMatch(second.stdout, /generated/);
  } finally {
    f.cleanup();
  }
});

test("boots a fresh checkout through the repo's own scripts in order, with the preview env exported", async () => {
  const f = fixture({
    // No .env at all: the exact fresh-clone path (.env.example's localhost
    // DATABASE_URL, empty secret placeholders).
    files: { ".gitignore": "node_modules\n" },
  });
  try {
    f.installGuard();
    const result = f.run({
      PREVIEW_ADMIN_EMAIL: "admin@preview.local",
      REDIS_URL: "redis://cache.example.com:6379", // must be ignored: it is not on this machine
      FAKE_PROTOCOL_PORTS: "postgres:5432 redis:6379",
    });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /DATABASE_URL host: localhost/);
    assert.match(result.stdout, /created \.env from \.env\.example/);
    assert.match(result.stdout, /BETTER_AUTH_SECRET: generated/);

    const calls = f
      .log()
      .split("\n")
      .filter((line) => line.startsWith("pnpm "));
    assert.deepEqual(calls, [
      // Services first (step 5) — they take the longest; deps and the DB come
      // after (step 6), exactly the planner's flow.
      "pnpm run dev:services",
      "pnpm install",
      "pnpm run db:worktree",
      "pnpm run db:migrate:apply",
      "pnpm run db:seed",
    ]);

    const env = recordedEnv(f.log());
    assert.equal(env.get("NODE_ENV"), "development");
    assert.equal(env.get("SIGNUP_ENABLED"), "true");
    assert.equal(env.get("ADMIN_EMAIL"), "admin@preview.local");
    assert.equal(env.get("SMTP_HOST"), "localhost");
    assert.equal(env.get("SMTP_PORT"), "1025");
    assert.equal(env.get("SMTP_FROM"), "noreply@dev.local");
    assert.equal(env.get("REDIS_URL"), "redis://localhost:6379");
    assert.equal(env.get("BETTER_AUTH_URL"), "http://localhost:3001");
    assert.equal(env.get("SERVER_PORT"), "3000");
    assert.equal(env.get("VITE_DEV_PORT"), "3001");
    assert.equal(env.get("VITE_DEV_SERVER_URL"), "http://localhost:3000");
    assert.equal(env.get("KB_DATA_ROOT"), join(f.repo, ".preview-data"));

    // The full skeleton must exist, not just four directories: the fenced
    // server opens repos/.private/server.fence at boot and dies with
    // FENCE_UNAVAILABLE (exit 84) without it (review finding P1-2).
    for (const dir of [
      "repos",
      "repos/.private",
      "repos/.private/tmp",
      "assets",
      "assets/.private",
      "assets/.private/staging",
      "assets/.private/tmp",
      "models",
      "models/.private",
      "models/.private/tmp",
      "index",
    ]) {
      assert.equal(
        statSync(join(f.repo, ".preview-data", dir)).isDirectory(),
        true,
        `${dir} missing`,
      );
    }
    for (const file of ["repos/.private/server.fence", "repos/.private/worker.fence"]) {
      assert.equal(statSync(join(f.repo, ".preview-data", file)).isFile(), true, `${file} missing`);
    }
  } finally {
    f.cleanup();
  }
});

test("a missing kb-child-guard prints the install commands and never touches the database", async () => {
  const f = fixture({ envEntries: [["DATABASE_URL", LOCAL_URL]] });
  try {
    rmSync(f.guardPath, { force: true });
    const result = f.run();
    assert.notEqual(result.status, 0);
    assert.match(
      result.stderr,
      /cc -O2 -Wall -Wextra -Werror apps\/worker\/src\/native\/child-guard\.c/,
    );
    assert.match(result.stderr, /install -m 0755/);
    assert.doesNotMatch(f.log(), /db:worktree/);
  } finally {
    f.cleanup();
  }
});

test("adds the preview data root to .gitignore once", async () => {
  const f = fixture({
    envEntries: [["DATABASE_URL", LOCAL_URL]],
    files: { ".gitignore": "node_modules\n" },
  });
  try {
    f.installGuard();
    assert.equal(f.run({ FAKE_PROTOCOL_PORTS: "postgres:5432 redis:6379" }).status, 0);
    const gitignore = readFileSync(join(f.repo, ".gitignore"), "utf8");
    assert.match(gitignore, /^\.preview-data\/$/m);
    assert.equal(gitignore.match(/^\.preview-data\/$/gm)?.length, 1, "added more than once");
  } finally {
    f.cleanup();
  }
});

test("a bound 5432 that never speaks the protocol is not readiness: nothing runs on the database", async () => {
  // The exact shape the review reproduced: docker-proxy binds 127.0.0.1:5432
  // while a fresh-volume Postgres is still in initdb. The listener check the
  // old wait used saw "reachable" and db:worktree connected into nothing.
  const releasePg = await holdPorts([5432]);
  assert.ok(releasePg, "5432 is already in use — stop the dev stack before running this suite");
  const f = fixture({ envEntries: [["DATABASE_URL", LOCAL_URL]] });
  try {
    f.installGuard();
    const result = f.run({
      FAKE_PROTOCOL_PORTS: "redis:6379", // Redis answers; Postgres only listens
      PREVIEW_SERVICE_WAIT: "2",
    });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /Postgres never became ready/);
    assert.match(result.stderr, /a bound port is not enough/);
    // The DB steps must never have been reached.
    assert.doesNotMatch(f.log(), /db:worktree/);
  } finally {
    releasePg();
    f.cleanup();
  }
});

test("PREVIEW_SERVICE_WAIT must be a whole number of seconds", async () => {
  const f = fixture({ envEntries: [["DATABASE_URL", LOCAL_URL]] });
  try {
    f.installGuard();
    const result = f.run({ PREVIEW_SERVICE_WAIT: "soon" });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /PREVIEW_SERVICE_WAIT/);
    assert.doesNotMatch(f.log(), /db:worktree/);
  } finally {
    f.cleanup();
  }
});

test("already-bound service ports skip the dev:services start but still wait for readiness", async () => {
  // A dev box (or a re-run) with the compose stack already up: the script must
  // NOT call `pnpm dev:services` again (compose up would conflict), but it
  // still confirms real readiness before touching the database.
  //
  // The fakes must be DETACHED processes: the spawnSync below blocks this
  // process's event loop, so in-process servers could never answer the probe.
  const pids = [];
  for (const [kind, port] of [
    ["postgres", 5432],
    ["redis", 6379],
  ]) {
    const child = spawn(
      process.execPath,
      [join(ROOT, "scripts/lib/fake-pg-redis.mjs"), kind, String(port)],
      {
        stdio: "ignore",
        detached: true,
      },
    );
    child.unref();
    pids.push(child.pid);
  }
  const f = fixture({ envEntries: [["DATABASE_URL", LOCAL_URL]] });
  try {
    f.installGuard();
    const result = f.run();
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /already have listeners/);
    assert.equal(
      f.log().includes("dev:services"),
      false,
      "dev:services was re-run on a live stack",
    );
    assert.match(f.log(), /db:worktree/);
  } finally {
    // SIGKILL the fakes' whole process groups: a graceful SIGTERM can outlive
    // this finally block by a tick, and the next test's port hold would then
    // see EADDRINUSE. The fakes hold no state worth flushing.
    for (const pid of pids) {
      try {
        process.kill(-pid, "SIGKILL");
      } catch {
        try {
          process.kill(pid, "SIGKILL");
        } catch {
          // Already gone.
        }
      }
    }
    f.cleanup();
  }
});

test("a Postgres answering 'starting up' ErrorResponses waits, then proceeds to the database", async () => {
  // The presentation the SQLSTATE sub-check must catch (review P1): on a fresh
  // volume the docker-proxy listener is up while Postgres is still starting,
  // and a backend that has begun accepting answers a start-up packet with
  // exactly this ErrorResponse — S=FATAL (severity), C=57P03 (SQLSTATE). The
  // fake below is protocol-realistic: field 'S' carries "FATAL", so a probe
  // that read severity (the bug) would have classified it ready on the first
  // packet, run db:worktree into nothing, and died under set -e.
  const f = fixture({ envEntries: [["DATABASE_URL", LOCAL_URL]] });
  try {
    f.installGuard();
    // 2.2 s of 57P03, then healthy: longer than one probe attempt (1.5 s
    // timeout), shorter than the 6 s PREVIEW_SERVICE_WAIT.
    const result = f.run({
      FAKE_PROTOCOL_PORTS: "postgres:5432:2200 redis:6379",
      PREVIEW_SERVICE_WAIT: "6",
    });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /services are ready/);
    assert.match(f.log(), /db:worktree/, "the database steps never ran");
  } finally {
    f.cleanup();
  }
});

test("a Postgres that never stops answering 'starting up' fails before the database steps", async () => {
  const f = fixture({ envEntries: [["DATABASE_URL", LOCAL_URL]] });
  try {
    f.installGuard();
    const result = f.run({
      FAKE_PROTOCOL_PORTS: "postgres:5432:119000 redis:6379",
      PREVIEW_SERVICE_WAIT: "2",
    });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /Postgres never became ready/);
    assert.match(result.stderr, /SQLSTATE 57P03/, "the not-ready error lost its SQLSTATE detail");
    assert.doesNotMatch(f.log(), /db:worktree/, "db:worktree ran against a not-ready Postgres");
  } finally {
    f.cleanup();
  }
});
