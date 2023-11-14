import net from "node:net";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Test helper: speak enough of the Postgres / Redis protocols for
 * scripts/lib/socket-probe.mjs to accept the connection as "ready".
 *
 *   node scripts/lib/fake-pg-redis.mjs postgres 15432   # run as a server
 *   import { startFakeProtocolServer } from ".../fake-pg-redis.mjs";
 *   const server = await startFakeProtocolServer("postgres", 15432);
 *
 * Built for scripts/preview-start.test.mjs, whose stub `pnpm dev:services`
 * stands in for the compose stack. There the preview script's readiness probe
 * must observe a real protocol answer, not just a bound port — the exact
 * distinction the probe exists to make (a docker-proxy listener comes up
 * while initdb is still running).
 *
 * The Postgres side answers every received byte with a backend message the
 * probe accepts as proof of a live server ('R', Authentication). With mode
 * "starting" it instead answers with a realistic ErrorResponse —
 * S=FATAL, V=FATAL, C=57P03, M="the database system is starting up",
 * R=ProcessStartupPacket, exactly the fields a real backend sends during the
 * fresh-volume initdb/WAL-recovery window — for `startingForMs`, then begins
 * answering 'R'. This exercises the probe's not-ready path end to end: field
 * 'S' is the severity (localized text, never the SQLSTATE) and 'C' (0x43) is
 * the SQLSTATE (pg-protocol@1.16.1 dist/parser.js: `message.severity =
 * fields.S; message.code = fields.C`).
 *
 * The Postgres side validates what it receives (a well-formed version-3
 * start-up packet) so the probe's real packet — the one a live Postgres
 * accepted — is the only thing that gets a reply; a broken packet is dropped,
 * which makes the probe time out instead of passing.
 */

/** The exact ErrorResponse a Postgres sends while the database starts up. */
export function pgStartingUpError() {
  const fields = Buffer.concat(
    Object.entries({
      S: "FATAL", // severity — NOT the SQLSTATE (the field the old probe read)
      V: "FATAL", // non-localized severity
      C: "57P03", // SQLSTATE: the database system is starting up
      M: "the database system is starting up",
      R: "ProcessStartupPacket",
      F: "postmaster.c",
      L: "1",
    }).map(([code, value]) => Buffer.from(`${code}${value}\0`, "latin1")),
  );
  const packet = Buffer.alloc(5 + fields.length);
  packet.write("E", 0, "latin1");
  packet.writeUInt32BE(4 + fields.length, 1);
  fields.copy(packet, 5);
  return packet;
}

/**
 * Bind `kind`'s fake protocol server on 127.0.0.1:port. `mode` "starting"
 * (Postgres only) answers `startingForMs` ms of 57P03 ErrorResponses before
 * becoming healthy; null when the port is taken.
 */
export function startFakeProtocolServer(kind, port, { mode = "ready", startingForMs = 0 } = {}) {
  const startingUntil = Date.now() + startingForMs;
  return new Promise((resolve, reject) => {
    const server = net.createServer((socket) => {
      if (kind === "redis") {
        socket.on("data", (chunk) => {
          if (chunk.toString("latin1").startsWith("PING")) socket.write("+PONG\r\n");
        });
        return;
      }
      // A well-formed version-3 start-up packet: int32 length (>= 8, its own
      // size incl. itself), int32 196608 (3.0), then NUL-terminated params.
      socket.on("data", (chunk) => {
        if (chunk.length < 8) return;
        const length = chunk.readUInt32BE(0);
        if (length < 8 || chunk.length < length || length > chunk.length) return;
        if (chunk.readUInt32BE(4) !== 196608) return;
        if (!chunk.subarray(8, length).includes(0)) return; // params NUL-terminated
        if (kind === "postgres" && mode === "starting" && Date.now() < startingUntil) {
          socket.write(pgStartingUpError());
          return;
        }
        // Backend message: type 'R' (Authentication), length 8 (including
        // itself), int32 3 (md5/password request) — the first thing a real
        // Postgres sends after a start-up packet it accepted.
        socket.write(Buffer.from([0x52, 0, 0, 0, 8, 0, 0, 0, 3]));
      });
    });
    server.once("error", (error) => {
      if (error.code === "EADDRINUSE") resolve(null);
      else reject(error);
    });
    server.listen(port, "127.0.0.1", () => resolve(server));
  });
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  // usage: fake-pg-redis.mjs postgres|redis <port> [starting <ms>]
  const [kind, portArg, mode, msArg] = process.argv.slice(2);
  const port = Number(portArg);
  const startingMs = mode === "starting" ? Number(msArg) : 0;
  if (
    !["postgres", "redis"].includes(kind) ||
    !Number.isInteger(port) ||
    (mode !== undefined && mode !== "starting") ||
    !Number.isFinite(startingMs) ||
    startingMs < 0
  ) {
    console.error("usage: fake-pg-redis.mjs postgres|redis <port> [starting <ms>]");
    process.exit(64);
  }
  const server = await startFakeProtocolServer(kind, port, {
    mode: startingMs > 0 ? "starting" : "ready",
    startingForMs: startingMs,
  });
  if (!server) {
    console.error(`fake-pg-redis: port ${port} is already in use`);
    process.exit(1);
  }
  const stop = () => {
    server.close();
    process.exit(0);
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
}
