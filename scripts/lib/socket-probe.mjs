/**
 * Protocol-level readiness probes for the preview boot
 * (scripts/preview-start.sh). One process = one probe attempt:
 *
 *   node scripts/lib/socket-probe.mjs postgres localhost 5432
 *   node scripts/lib/socket-probe.mjs redis    localhost 6379
 *
 * Exit 0 = the service answered its protocol; exit 1 = not ready (or not that
 * service at all); exit 64 = bad usage. The caller re-runs the probe on a loop
 * with a deadline, so this file stays a single attempt and never sleeps.
 *
 * Why not just check that the port is bound: docker-proxy binds 127.0.0.1:5432
 * the moment the Postgres container starts, while a fresh volume runs initdb
 * for seconds before any backend accepts a connection. A listener check
 * (scripts/lib/dev-docker-runtime.sh) passes inside that window and the first
 * `pnpm db:worktree` connect dies under `set -euo pipefail`.
 *
 * Both probes are implemented here rather than shelling out to the containers,
 * so they work against any local Postgres/Redis, Docker or not — the same
 * choice scripts/setup.ts makes (its tcpProbe). Unlike a bare TCP connect,
 * these wait for an actual protocol answer:
 *   - Postgres: a version-3 start-up packet (user/database "postgres"). Any
 *     real backend reply — an authentication request (R), a parameter/ready
 *     message, an SSL-response (N), or an error (E) — proves a live Postgres
 *     is answering. Only "the database system is starting up"-class errors
 *     (SQLSTATE 57P01/57P02/57P03/53300, read from the ErrorResponse 'C'
 *     field) count as not ready; the caller retries those.
 *   - Redis/Valkey: `+PONG` in response to PING. A RESP error such as
 *     `-LOADING …` counts as not ready.
 * A plain TCP listener (or anything non-protocol) times out or is refused and
 * exits 1, which is what keeps a misconfigured port from being mistaken for a
 * ready database.
 */
import net from "node:net";

const [kind, host = "localhost", portArg] = process.argv.slice(2);
const port = Number(portArg);
if (
  (kind !== "postgres" && kind !== "redis") ||
  !Number.isInteger(port) ||
  port < 1 ||
  port > 65535
) {
  console.error("usage: node scripts/lib/socket-probe.mjs postgres|redis <host> <port>");
  process.exit(64);
}

/** Postgres protocol-3.0 start-up packet: (len, 3.0, "user\0postgres\0database\0postgres\0\0"). */
const PG_STARTUP = (() => {
  const params = Buffer.from("user\0postgres\0database\0postgres\0\0", "utf8");
  const packet = Buffer.alloc(8 + params.length);
  packet.writeUInt32BE(packet.length, 0); // total length, including itself
  packet.writeInt32BE(196608, 4); // protocol version 3.0
  params.copy(packet, 8);
  return packet;
})();

/** Errors that mean "a Postgres is there but not accepting connections yet". */
const PG_NOT_READY_SQLSTATES = new Set(["57P01", "57P02", "57P03", "53300"]);
/**
 * ErrorResponse field codes, per the frontend/backend protocol: 'S' (0x53) is
 * the (possibly localized) severity — "FATAL" — and 'C' (0x43) is the
 * SQLSTATE. The bundled pg-protocol parser maps them identically
 * (pg-protocol/dist/parser.js: `message.severity = fields.S; message.code =
 * fields.C`). Reading 'S' here would classify every not-ready error as ready,
 * because "FATAL" is never in the set below.
 */
const PG_ERROR_FIELD_SQLSTATE = 0x43; // 'C'
const PG_ERROR_FIELD_SEVERITY = 0x53; // 'S' — never the SQLSTATE

/**
 * Talk the protocol once. Resolves { ok, detail }: ok=false always means "ask
 * again later", the caller owns retry policy and the deadline.
 */
function probe(target, timeoutMs = 1500) {
  return new Promise((resolve) => {
    const socket = net.connect({ host, port });
    let settled = false;
    let received = Buffer.alloc(0);
    const finish = (ok, detail) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve({ ok, detail });
    };
    socket.setTimeout(timeoutMs, () => finish(false, `no reply within ${timeoutMs} ms`));
    socket.on("error", (error) => finish(false, error.code ?? error.message));

    if (target === "redis") {
      socket.on("connect", () => socket.write("PING\r\n"));
      socket.on("data", (chunk) => {
        const reply = chunk.toString("latin1");
        if (reply.startsWith("+PONG")) finish(true, "PONG");
        else finish(false, `unexpected reply: ${reply.split("\r\n", 1)[0].slice(0, 60)}`);
      });
      socket.on("close", () => finish(false, "connection closed without a reply"));
      return;
    }

    socket.on("connect", () => socket.write(PG_STARTUP));
    socket.on("data", (chunk) => {
      received = Buffer.concat([received, chunk]);
      // A backend message is 1 type byte + a 4-byte total length.
      if (received.length < 5) return;
      const type = String.fromCharCode(received[0]);
      const length = received.readUInt32BE(1);
      if (length < 4 || received.length < 1 + length) return; // wait for the rest
      if (type === "R" || type === "N" || type === "S" || type === "K" || type === "Z") {
        finish(true, `backend message ${type}`);
        return;
      }
      if (type === "E") {
        let severity = "";
        let state = "";
        for (let i = 5; i < 1 + length; ) {
          const code = received[i];
          if (code === 0) break;
          const end = received.indexOf(0, i + 1);
          if (end === -1) break;
          if (code === PG_ERROR_FIELD_SQLSTATE) state = received.toString("latin1", i + 1, end);
          else if (code === PG_ERROR_FIELD_SEVERITY)
            severity = received.toString("latin1", i + 1, end);
          i = end + 1;
        }
        if (state === "" && severity !== "") {
          // A real Postgres always sends field 'C' on an ErrorResponse; an
          // 'S'-only error is not a protocol-shaped reply we can classify.
          finish(false, `error response without a SQLSTATE (severity ${severity})`);
          return;
        }
        if (PG_NOT_READY_SQLSTATES.has(state)) {
          finish(false, `postgres is starting up (SQLSTATE ${state})`);
        } else {
          // A live backend answered with a real error (bad role, bad password,
          // unknown database…): it accepts connections.
          finish(true, `backend error ${state || "unknown"} (server is answering)`);
        }
        return;
      }
      finish(false, `not a Postgres reply (type byte 0x${received[0].toString(16)})`);
    });
    socket.on("close", () => finish(false, "connection closed without a reply"));
  });
}

const { ok, detail } = await probe(kind);
if (!ok) {
  console.error(`socket-probe: ${kind} at ${host}:${port} not ready: ${detail}`);
  process.exit(1);
}
