#!/usr/bin/env bash
# preview-start.sh — boot the REAL app for the Squadron preview only.
#
#   bash scripts/preview-start.sh
#
# One command brings a fresh checkout to a visible, sign-in-able app:
#   1. Refuses (before touching anything) any effective DATABASE_URL whose host
#      is not localhost / 127.0.0.1 / ::1. This script is for previews; the
#      repo's own local-database guard (scripts/assert-local-database.sh,
#      which every db wrapper also runs) stays the second line of defense.
#   2. Creates .env from .env.example when missing and generates
#      BETTER_AUTH_SECRET / KB_MASTER_KEY into it once (file chmod 0600, the
#      values are never printed). Persisted → stable across restarts.
#   3. Exports preview defaults. Exported env beats .env, because dotenv never
#      overrides an already-set variable: REDIS_URL, BETTER_AUTH_URL,
#      SIGNUP_ENABLED=true, ADMIN_EMAIL, SMTP_* at the local mailpit sink,
#      KB_DATA_ROOT under .preview-data (gitignored, full skeleton incl. the
#      repos/.private fences the server opens — created in step 4),
#      NODE_ENV=development, SERVER_PORT=3000, VITE_DEV_PORT=3001 +
#      VITE_DEV_SERVER_URL.
#   4. Requires /usr/local/bin/kb-child-guard up front (the local database
#      wrappers fail closed without it — this script prints setup.ts's install
#      commands instead of bypassing it), then starts Postgres + Redis +
#      mailpit with `pnpm dev:services` when their ports are unreachable, and
#      waits up to PREVIEW_SERVICE_WAIT seconds (default 60) for Postgres and
#      Redis to REALLY accept connections. A bound docker-proxy port is not
#      readiness: on a fresh volume the listener comes up while initdb or WAL
#      recovery is still running, so the wait probes the protocol (Postgres
#      start-up packet, Redis PING) like scripts/setup.ts does.
#   5. Runs `pnpm install` only when node_modules is missing, then
#      db:worktree → assert-local → migrations → seed.
#   6. Starts `pnpm --filter server run dev` and
#      `pnpm --filter web run dev --strictPort` in the background (worker
#      only with PREVIEW_WITH_WORKER=1), polls /health and the web port, and
#      stays in the foreground: either child exiting fails the run, INT/TERM
#      clean up both children.
#
# Preview-only knobs (all optional):
#   PREVIEW_ADMIN_EMAIL     first-admin address        (default admin@preview.local)
#   PREVIEW_WITH_WORKER=1   also run `pnpm --filter worker run dev`
#   PREVIEW_PREPARE_ONLY=1  do steps 1–5 (env, guard, services, deps, database)
#                           and exit without starting server/web
#   PREVIEW_SERVICE_WAIT=60 seconds to wait for Postgres/Redis protocol
#                           readiness (raise it for a slow first image pull)
#
# No mock mode, no production-code changes: everything reuses the repo's own
# dev scripts. The seed is intentionally empty (packages/db/prisma/seed.ts is
# a stub) — the FIRST signup, with ADMIN_EMAIL, becomes the instance admin.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
cd "$ROOT"

msg() { printf '[preview] %s\n' "$*"; }
warn() { printf '[preview] WARNING: %s\n' "$*" >&2; }
die() {
  printf '[preview] FATAL: %s\n' "$*" >&2
  exit 1
}

# --- step 1: locality guard (before anything else is touched) ---------------

# The db wrappers accept per-command escape hatches for non-local databases.
# A preview must never be able to inherit one from the caller's environment.
unset ALLOW_NONLOCAL_DB_SEED ALLOW_NONLOCAL_DB_STUDIO ALLOW_NONLOCAL_DB_MIGRATE_APPLY \
  || true
unset ASSERT_LOCAL_DB_ESCAPE || true

# FILE KEY → value from a dotenv file. Uses the real dotenv when it is
# installed (exact parity with how Prisma and packages/env read the root .env);
# falls back to a minimal last-wins parser on a fresh checkout that has no
# node_modules yet. Drift between the two can only over-refuse or push the
# refusal onto the wrappers' own guard — both fail closed.
dotenv_get() {
  node -e '
    const fs = require("node:fs");
    const path = require("node:path");
    const { createRequire } = require("node:module");
    const [root, envFile, key] = process.argv.slice(1);
    let parsed = {};
    try {
      parsed = createRequire(path.join(root, "package.json"))("dotenv").parse(
        fs.readFileSync(envFile),
      );
    } catch {
      for (const line of fs.readFileSync(envFile, "utf8").split(/\r?\n/)) {
        const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
        if (!m) continue;
        let value = m[2].trim();
        // Strip one pair of matching double or single quotes. Compared as
        // char codes (34 and 39) so this embedded script stays free of raw
        // apostrophes — any one of them would end the shell quoting around it.
        const first = value.charCodeAt(0);
        const last = value.charCodeAt(value.length - 1);
        if (value.length >= 2 && (first === 34 || first === 39) && last === first) {
          value = value.slice(1, -1);
        }
        parsed[m[1]] = value;
      }
    }
    process.stdout.write(parsed[key] ?? "");
  ' "$ROOT" "$1" "$2"
}

# DATABASE_URL → "host port" (credentials and database name are never printed).
# Query parameters that could redirect the connection are refused outright,
# like scripts/assert-local-database.sh does.
db_url_host_port() {
  DATABASE_URL="$1" node -e '
    const url = URL.parse(process.env.DATABASE_URL);
    if (!url) process.exit(3); // never let the exception print the credentials
    const SAFE_PARAMS = new Set([
      "schema", "sslmode", "sslaccept", "connection_limit", "pool_timeout",
      "connect_timeout", "socket_timeout", "statement_cache_size",
      "application_name", "pgbouncer",
    ]);
    for (const key of url.searchParams.keys()) {
      if (!SAFE_PARAMS.has(key.toLowerCase())) {
        process.stderr.write(
          `query parameter "${key}" can redirect the connection and is not allowed\n`,
        );
        process.exit(3);
      }
    }
    let host = url.hostname;
    if (host.startsWith("[") && host.endsWith("]")) host = host.slice(1, -1);
    process.stdout.write(`${host} ${url.port || "5432"}\n`);
  ' || return 1
}

effective_database_url() {
  if [ -n "${DATABASE_URL:-}" ]; then
    printf '%s\n' "$DATABASE_URL"
  elif [ -f "$ROOT/.env" ]; then
    dotenv_get "$ROOT/.env" DATABASE_URL
  fi
}

DB_URL="$(effective_database_url || true)"
[ -n "$DB_URL" ] || DB_URL="postgresql://postgres:password@localhost:5432/knowledge_base"

DB_HOST_PORT="$(db_url_host_port "$DB_URL")" || die "refusing DATABASE_URL: it could not be parsed safely. Nothing was started."
DB_HOST="${DB_HOST_PORT% *}"
case "$DB_HOST" in
  localhost | 127.0.0.1 | ::1) ;;
  *)
    die "refusing: the preview may only run against a database on this machine, but DATABASE_URL host is '$DB_HOST'. Nothing was started."
    ;;
esac
msg "DATABASE_URL host: $DB_HOST (local — proceeding)"

# --- step 2: .env + generated secrets ---------------------------------------

if [ ! -f "$ROOT/.env" ]; then
  [ -f "$ROOT/.env.example" ] || die ".env.example not found — cannot create .env"
  cp "$ROOT/.env.example" "$ROOT/.env"
  msg "created .env from .env.example"
fi

# KEY → generate `head -c 32 /dev/urandom | base64` when missing/empty in .env
# (the dev-docker.sh pattern), persist it, and never print the value.
ensure_secret() {
  local key="$1" current tmp
  current="$(dotenv_get "$ROOT/.env" "$key")" || die "could not read $key from .env"
  if [ -n "$current" ]; then
    msg "$key: already set in .env (kept)"
    return 0
  fi
  tmp="$(mktemp "$ROOT/.env.preview.XXXXXX")"
  grep -Ev "^[[:space:]]*(export[[:space:]]+)?${key}=" "$ROOT/.env" >"$tmp" || true
  printf '%s=%s\n' "$key" "$(head -c 32 /dev/urandom | base64 | tr -d '\n')" >>"$tmp"
  mv -f "$tmp" "$ROOT/.env"
  msg "$key: generated and written to .env (value not shown)"
}

ensure_secret BETTER_AUTH_SECRET
ensure_secret KB_MASTER_KEY
# Opt-in setup link for the preview: generating SETUP_KEY here keeps
# setup.claimFirstAdmin reachable during visual review (the value is
# never printed, and removing the line kills unspent links).
ensure_secret SETUP_KEY
chmod 600 "$ROOT/.env"

# --- step 3: exported preview defaults (exported env beats .env) ------------

# Always the local Redis that step 5 starts: an inherited URL could be remote.
export REDIS_URL=redis://localhost:6379
export BETTER_AUTH_URL="${BETTER_AUTH_URL:-http://localhost:3001}"
export NODE_ENV=development
export SIGNUP_ENABLED=true
export ADMIN_EMAIL="${ADMIN_EMAIL:-${PREVIEW_ADMIN_EMAIL:-admin@preview.local}}"
export SMTP_HOST=localhost
export SMTP_PORT=1025
export SMTP_FROM="${SMTP_FROM:-noreply@dev.local}"
export KB_DATA_ROOT="${KB_DATA_ROOT:-$ROOT/.preview-data}"
export SERVER_PORT="${SERVER_PORT:-3000}"
export VITE_DEV_PORT="${VITE_DEV_PORT:-3001}"
export VITE_DEV_SERVER_URL="${VITE_DEV_SERVER_URL:-http://localhost:${SERVER_PORT}}"

# Keep the preview's local data out of git. Idempotent: re-running never adds
# a second entry. (The root .gitignore already covers every .env* except the
# committed examples, so generated secrets never reach a commit.)
if [ -f "$ROOT/.gitignore" ] && ! grep -qxF '.preview-data/' "$ROOT/.gitignore"; then
  printf '\n# Preview-only local data (scripts/preview-start.sh)\n.preview-data/\n' >>"$ROOT/.gitignore"
  msg "added .preview-data/ to .gitignore"
fi

# --- step 4: dependencies, tool preflight ------------------------------------

# Fail fast on a machine the preview cannot run migrations on, before any
# service is started or image is pulled. The local database wrappers fail
# closed without this native helper, so there is no way around it.
if [ ! -x /usr/local/bin/kb-child-guard ]; then
  cat >&2 <<'EOF_GUARD'
[preview] FATAL: /usr/local/bin/kb-child-guard is missing. The local database
[preview] wrappers (db:worktree, db:migrate:apply) fail closed without it.
[preview] Machine owner: compile and install the helper once (a root-level
[preview] install, run by a person — never from automation, never bypassed):
[preview]
[preview]   cc -O2 -Wall -Wextra -Werror apps/worker/src/native/child-guard.c -o /tmp/kb-child-guard
[preview]   install -m 0755 /tmp/kb-child-guard /usr/local/bin/kb-child-guard
[preview]
[preview] (as root, e.g. with sudo) — then re-run: bash scripts/preview-start.sh
EOF_GUARD
  exit 1
fi

for tool in pnpm node curl; do
  command -v "$tool" >/dev/null 2>&1 || die "$tool is required but was not found in PATH."
done

# The fenced server opens <KB_DATA_ROOT>/repos/.private/server.fence at boot
# (apps/server/native/kb-supervisor.c) and dies with FENCE_UNAVAILABLE (exit
# 84) when the directory is missing. scripts/init-kb-volumes.mjs owns the real
# skeleton — the same layout the Dockerfile entrypoint creates, fences and
# .private directories included — so reuse it instead of hand-rolling a
# second, drifting list of directories here. Idempotent, refuses symlinks.
node "$SCRIPT_DIR/init-kb-volumes.mjs" >/dev/null
msg "KB data root: $KB_DATA_ROOT (skeleton incl. repos/.private fences ready)"

# --- step 5: services (Postgres, Redis, mailpit) -----------------------------

# shellcheck source=lib/dev-docker-runtime.sh
. "$SCRIPT_DIR/lib/dev-docker-runtime.sh"

# Seconds to give Postgres/Redis before giving up. Overridable so a test can
# prove the failure path in seconds instead of minutes.
SERVICE_WAIT="${PREVIEW_SERVICE_WAIT:-60}"
case "$SERVICE_WAIT" in
  '' | *[!0-9]*) die "PREVIEW_SERVICE_WAIT must be a whole number of seconds (got '$SERVICE_WAIT')." ;;
esac
# A bound port is not readiness (see lib/socket-probe.mjs), so the wait below
# probes the protocol — the same real probe the stub-PATH tests run against
# fake protocol servers standing in for the compose stack.
SOCKET_PROBE="$SCRIPT_DIR/lib/socket-probe.mjs"
wait_for_service() { # kind port label
  local kind="$1" port="$2" label="$3" deadline=$((SECONDS + SERVICE_WAIT)) probe_out
  # The probe's stderr says WHY the service is not ready ("no reply within …",
  # "SQLSTATE 57P03 …") — keep the last attempt's text so a timeout is
  # diagnosable instead of a bare "never became ready".
  until probe_out="$(node "$SOCKET_PROBE" "$kind" localhost "$port" 2>&1)"; do
    if [ "$SECONDS" -ge "$deadline" ]; then
      warn "$label did not become ready on localhost:$port within ${SERVICE_WAIT}s."
      [ -n "$probe_out" ] && warn "last probe: $probe_out"
      return 1
    fi
    sleep 1
  done
}

if dev_docker_port_in_use 5432 && dev_docker_port_in_use 6379; then
  msg "Postgres (5432) and Redis (6379) already have listeners — confirming readiness"
else
  msg "starting Postgres + Redis + mailpit via pnpm dev:services (first run pulls images)"
  # A stalled image download must fail here, so the preview runner can restart us.
  # --foreground keeps it in our process group; macOS may have no `timeout`.
  limit=()
  if command -v timeout >/dev/null 2>&1; then limit=(timeout --foreground 300); fi
  ${limit[@]+"${limit[@]}"} pnpm run dev:services ||
    die "could not start the dev services (or they took over 5 minutes). Docker (or podman) must be available for the preview; install it, or start Postgres/Redis manually and re-run."
fi
wait_for_service postgres 5432 "Postgres" ||
  die "Postgres never became ready on localhost:5432 (a bound port is not enough — the probe waits for a real backend reply). Is Docker running? See the dev:services output above."
wait_for_service redis 6379 "Redis" ||
  die "Redis never became ready on localhost:6379 (a bound port is not enough — the probe waits for a PING reply). Is Docker running? See the dev:services output above."
msg "services are ready (mailpit UI: http://localhost:8025)"

# --- step 6: database --------------------------------------------------------

if [ ! -d "$ROOT/node_modules" ]; then
  msg "node_modules missing — running pnpm install"
  pnpm install
fi

msg "ensuring this checkout's local databases (pnpm db:worktree)"
pnpm run db:worktree

msg "checking the local-database guard"
bash "$SCRIPT_DIR/assert-local-database.sh" db:migrate:apply

msg "applying migrations (pnpm db:migrate:apply)"
pnpm run db:migrate:apply

msg "seeding (pnpm db:seed — the seed itself is an empty stub)"
pnpm run db:seed

if [ "${PREVIEW_PREPARE_ONLY:-0}" = "1" ]; then
  msg "PREVIEW_PREPARE_ONLY=1 — environment, services, migrations and seed are done; not starting server/web."
  exit 0
fi

# --- step 7: run the app ------------------------------------------------------

PIDS=()
start_bg() { # label command...
  local label="$1"
  shift
  msg "starting $label"
  # Its own process group (set -m), so cleanup also stops what pnpm started.
  set -m
  "$@" &
  PIDS+=("$!")
  set +m
}

cleanup() {
  local status="$?"
  trap - EXIT INT TERM
  local pid
  for pid in ${PIDS[@]+"${PIDS[@]}"}; do
    kill -- "-$pid" 2>/dev/null || true
  done
  wait 2>/dev/null || true
  exit "$status"
}
trap 'exit 130' INT
trap 'exit 143' TERM
trap cleanup EXIT

start_bg "API server (pnpm --filter server run dev)" \
  pnpm --filter server run dev
start_bg "web dev server (pnpm --filter web run dev --strictPort)" \
  pnpm --filter web run dev --strictPort
if [ "${PREVIEW_WITH_WORKER:-0}" = "1" ]; then
  start_bg "worker (pnpm --filter worker run dev)" pnpm --filter worker run dev
fi

wait_for_url() { # url label seconds
  local url="$1" label="$2" deadline=$((SECONDS + $3))
  until curl -fsS --max-time 10 -o /dev/null "$url" 2>/dev/null; do
    if [ "$SECONDS" -ge "$deadline" ]; then
      warn "$label did not answer $url within $3 s."
      return 1
    fi
    sleep 1
  done
}

# /health is liveness only and never gates on the worker; /ready WOULD 503
# without one (workers:false is expected here), so it is not polled.
wait_for_url "http://localhost:${SERVER_PORT}/health" "API server" 120 ||
  die "the API server never became healthy on :${SERVER_PORT} — see its output above."
wait_for_url "http://localhost:${VITE_DEV_PORT}/" "web dev server" 120 ||
  die "the web dev server never answered on :${VITE_DEV_PORT} — see its output above."

msg "ready — the real app is serving:"
msg "  open this:          http://localhost:${VITE_DEV_PORT}/en-US/login"
msg "  signed-in page:     http://localhost:${VITE_DEV_PORT}/en-US/kbs"
msg "  API health:         http://localhost:${SERVER_PORT}/health"
msg "  mail sink (mailpit):http://localhost:8025"
msg "no account is seeded. The FIRST signup becomes the instance admin:"
msg "  open http://localhost:${VITE_DEV_PORT}/en-US/signup and use"
msg "  ADMIN_EMAIL=${ADMIN_EMAIL}"
msg "  (the address is shown on the signup form, so a reviewer does not need to"
msg "   read this log to know which address to use)"
msg "verify the address through the mailpit inbox above (2FA enrollment has a"
msg "short grace window). Ctrl-C stops everything."

# Foreground: the first child that exits fails the script (and the EXIT trap
# cleans the other one up).
while :; do
  for pid in ${PIDS[@]+"${PIDS[@]}"}; do
    if ! kill -0 "$pid" 2>/dev/null; then
      wait "$pid" || true
      die "a preview process exited unexpectedly — see its output above."
    fi
  done
  sleep 2
done
