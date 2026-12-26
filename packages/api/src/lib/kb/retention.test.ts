import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@knowledge-base/db", () => ({ default: {} }));

const checkoutMock = vi.fn();
const scheduleBuildMock = vi.fn();
vi.mock("./lock", async (actual) => {
  const mod = await actual<typeof import("./lock")>();
  return { ...mod, checkoutPinnedSession: (...args: unknown[]) => checkoutMock(...args) };
});
vi.mock("./generations", async (actual) => {
  const mod = await actual<typeof import("./generations")>();
  return { ...mod, scheduleIndexBuild: (...args: unknown[]) => scheduleBuildMock(...args) };
});

const { RETENTION, RETENTION_CLASSES, retentionClassesFor, scheduleKindBackfillRebuilds } =
  await import("./retention");
const { indexFileNeedsKindBackfill } = await import("./index-file/reader");
const { loadSqlite } = await import("./index-file/sqlite");
const { GENERATION_LEASE_MS, QUERY_DEADLINE_MS, QUERY_SCRUB_MS } = await import(
  "./query-embedding"
);
const { STRUCTURED_GENERATION_RETENTION_MS } = await import("./structured-search");

const dirs: string[] = [];
afterEach(() => {
  checkoutMock.mockReset();
  scheduleBuildMock.mockReset();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

describe("retention windows", () => {
  it("pins every exact TTL", () => {
    expect(RETENTION).toEqual({
      queryScrubMs: 5 * MINUTE,
      queryJanitorIntervalMs: 30_000,
      queryCleanupLeadMs: 2 * MINUTE,
      uploadTtlMs: HOUR,
      exportTtlMs: 15 * MINUTE,
      bullCompletedAgeSeconds: 24 * 3600,
      bullFailedAgeSeconds: 7 * 24 * 3600,
      supersededGenerationMs: 7 * DAY,
      failedBuildMs: DAY,
      operationBodyMs: 30 * DAY,
      auditMs: 90 * DAY,
      deviceArtifactGraceMs: DAY,
      oauthArtifactGraceMs: DAY,
      refreshFamilyGraceMs: DAY,
      dpopVerifierGraceMs: 1000,
    });
  });
  it("applies the BullMQ payload ages to every queue's defaults", async () => {
    const { BULL_PAYLOAD_RETENTION } = await import("../../../../queue/src/jobs");
    expect(BULL_PAYLOAD_RETENTION).toEqual({
      completedAgeSeconds: RETENTION.bullCompletedAgeSeconds,
      failedAgeSeconds: RETENTION.bullFailedAgeSeconds,
    });
  });
  it("keeps the query deadline tied to the request scrub and beyond every lease/request limit", () => {
    expect(RETENTION.queryScrubMs).toBe(QUERY_SCRUB_MS);
    expect(RETENTION.queryScrubMs).toBeGreaterThan(GENERATION_LEASE_MS);
    expect(RETENTION.queryScrubMs).toBeGreaterThan(QUERY_DEADLINE_MS);
    // A superseded generation outlives every signed cursor that may still pin it.
    expect(RETENTION.supersededGenerationMs).toBeGreaterThan(STRUCTURED_GENERATION_RETENTION_MS);
    // Cleanup starts after the legitimate request/lease windows and before the hard deadline.
    expect(RETENTION.queryScrubMs - RETENTION.queryCleanupLeadMs).toBeGreaterThan(
      GENERATION_LEASE_MS,
    );
    expect(RETENTION.queryCleanupLeadMs).toBeGreaterThan(RETENTION.queryJanitorIntervalMs * 2);
    expect(RETENTION.queryJanitorIntervalMs).toBeLessThan(RETENTION.queryScrubMs / 2);
  });
});

describe("retention schedule", () => {
  it("runs query scrub and staging expiry every minute, not only hourly", () => {
    expect(retentionClassesFor("minute")).toEqual(["queryData", "stagedUploads"]);
  });
  it("hourly also covers generations, receipts and audit (and repeats the minute classes)", () => {
    expect(retentionClassesFor("hourly")).toEqual([
      "queryData",
      "stagedUploads",
      "generations",
      "operationReceipts",
      "auditEvents",
    ]);
  });
  it("only the generations class touches the filesystem (index files on the data volume)", () => {
    const touching = Object.entries(RETENTION_CLASSES)
      .filter(([, cls]) => cls.touchesFilesystem)
      .map(([name]) => name);
    expect(touching).toEqual(["generations"]);
  });
});

describe("shared cost limits fail closed", () => {
  it("rejects costly admission as STORAGE_UNAVAILABLE during a Redis outage", async () => {
    const { chargeRate, createRedisRatePort } = await import("./limits");
    // An ioredis client whose connection ended: the same shape oRPC, MCP, Git and job
    // producers see, because they all share this one port implementation.
    const port = createRedisRatePort({ status: "end", defineCommand() {} });
    for (const kind of ["create", "query", "rebuild", "probe", "mutation", "upload"] as const)
      await expect(chargeRate(port, { kind, key: "user:kb" })).rejects.toMatchObject({
        code: "STORAGE_UNAVAILABLE",
      });
  });
});

describe("server-side kind metadata backfill sweep", () => {
  const makeIndexFile = (metadatas: Record<string, unknown>[]) => {
    const dir = mkdtempSync(join(tmpdir(), "kb-backfill-"));
    dirs.push(dir);
    const file = join(dir, "gen.sqlite");
    const Database = loadSqlite();
    const db = new Database(file);
    try {
      db.exec("CREATE TABLE documents(path TEXT PRIMARY KEY, metadata_json TEXT NOT NULL)");
      const ins = db.prepare("INSERT INTO documents VALUES(?, ?)");
      metadatas.forEach((meta, i) => {
        ins.run(`doc${i}.md`, JSON.stringify(meta));
      });
    } finally {
      db.close();
    }
    return file;
  };

  it("detects legacy files lacking $.kind while ignoring explicit null (redacted/skipped) and populated files", () => {
    const legacy = makeIndexFile([
      { type: null, title: "Old", tags: [], timestamp: "2026-01-01T00:00:00Z" },
    ]);
    const current = makeIndexFile([
      { type: null, title: "New", kind: "guide", tags: [], timestamp: "2026-01-01T00:00:00Z" },
    ]);
    const redactedOrSkipped = makeIndexFile([
      { type: null, title: null, kind: null, tags: [], timestamp: "2026-01-01T00:00:00Z" },
    ]);
    expect(indexFileNeedsKindBackfill(legacy)).toBe(true);
    expect(indexFileNeedsKindBackfill(current)).toBe(false);
    expect(indexFileNeedsKindBackfill(redactedOrSkipped)).toBe(false);
    expect(indexFileNeedsKindBackfill(join(tmpdir(), "nonexistent-kb-backfill.sqlite"))).toBe(
      false,
    );
  });

  it("schedules vector-reusing rebuilds bounded per tick and skips already-current or concurrently moved KBs", async () => {
    const kb1 = "a".repeat(24);
    const kb2 = "b".repeat(24);
    const kb3 = "c".repeat(24);
    const gen1 = "g".repeat(24);
    const gen2 = "h".repeat(24);
    const gen3 = "i".repeat(24);

    // kb1 needs backfill; kb2 is already populated; kb3 needs backfill but tick limit is 1.
    const needs = new Set([`/idx/${kb1}/${gen1}.sqlite`, `/idx/${kb3}/${gen3}.sqlite`]);
    const candidates = [
      { id: kb1, generationId: gen1 },
      { id: kb2, generationId: gen2 },
      { id: kb3, generationId: gen3 },
    ];
    let lockedRecheck = true;
    checkoutMock.mockImplementation(async () => ({
      query: async () => ({ rows: candidates, rowCount: candidates.length }),
      transaction: async <T>(fn: (q: unknown) => Promise<T>) =>
        fn(async () => ({
          rows: lockedRecheck ? [{ id: kb1 }] : [],
          rowCount: lockedRecheck ? 1 : 0,
        })),
      close: async () => {},
    }));
    scheduleBuildMock.mockResolvedValue({ generationId: "next", jobId: "j1", state: "PENDING" });

    const count = await scheduleKindBackfillRebuilds({
      connectionString: "postgres://unused",
      indexDir: "/idx",
      kindBackfillLimit: 1,
      inspectKindBackfill: (p) => needs.has(p),
    });
    expect(count).toBe(1);
    expect(scheduleBuildMock).toHaveBeenCalledTimes(1);
    expect(scheduleBuildMock).toHaveBeenCalledWith(expect.any(Function), kb1);

    // Idempotency: when the row-locked recheck sees desiredEpoch already moved, nothing schedules.
    scheduleBuildMock.mockClear();
    lockedRecheck = false;
    const second = await scheduleKindBackfillRebuilds({
      connectionString: "postgres://unused",
      indexDir: "/idx",
      kindBackfillLimit: 5,
      inspectKindBackfill: (p) => needs.has(p),
    });
    expect(second).toBe(0);
    expect(scheduleBuildMock).not.toHaveBeenCalled();
  });

  it("schedules one format-upgrade rebuild per stale KB, sharing the tick cap and desiredEpoch-once semantics", async () => {
    const kb1 = "d".repeat(24);
    const kb2 = "e".repeat(24);
    const gen1 = "j".repeat(24);
    const gen2 = "k".repeat(24);
    // kb1's file is format 1 (or unreadable to the kind inspector only); kb2 is current format.
    const stale = new Set([`/idx/${kb1}/${gen1}.sqlite`]);
    const candidates = [
      { id: kb1, generationId: gen1 },
      { id: kb2, generationId: gen2 },
    ];
    let lockedRecheck = true;
    checkoutMock.mockImplementation(async () => ({
      query: async () => ({ rows: candidates, rowCount: candidates.length }),
      transaction: async <T>(fn: (q: unknown) => Promise<T>) =>
        fn(async () => ({
          rows: lockedRecheck ? [{ id: kb1 }] : [],
          rowCount: lockedRecheck ? 1 : 0,
        })),
      close: async () => {},
    }));
    scheduleBuildMock.mockResolvedValue({ generationId: "next", jobId: "j1", state: "PENDING" });

    // Only the format inspector flags kb1; the kind inspector sees nothing to backfill.
    const count = await scheduleKindBackfillRebuilds({
      connectionString: "postgres://unused",
      indexDir: "/idx",
      inspectFormatUpgrade: (p) => stale.has(p),
      inspectKindBackfill: () => false,
    });
    expect(count).toBe(1);
    expect(scheduleBuildMock).toHaveBeenCalledTimes(1);
    expect(scheduleBuildMock).toHaveBeenCalledWith(expect.any(Function), kb1);

    // Once scheduled (desiredEpoch advanced), the next tick schedules nothing again.
    scheduleBuildMock.mockClear();
    lockedRecheck = false;
    const second = await scheduleKindBackfillRebuilds({
      connectionString: "postgres://unused",
      indexDir: "/idx",
      inspectFormatUpgrade: (p) => stale.has(p),
      inspectKindBackfill: () => false,
    });
    expect(second).toBe(0);
    expect(scheduleBuildMock).not.toHaveBeenCalled();
  });

  it("shares the per-tick cap across both inspectors and runs without either seam", async () => {
    const kb1 = "f".repeat(24);
    const gen1 = "l".repeat(24);
    const kb2 = "g".repeat(24);
    const gen2 = "m".repeat(24);
    const kb3 = "h".repeat(24);
    const gen3 = "n".repeat(24);
    const kindStale = new Set([`/idx/${kb1}/${gen1}.sqlite`, `/idx/${kb3}/${gen3}.sqlite`]);
    const formatStale = new Set([`/idx/${kb2}/${gen2}.sqlite`]);
    const candidates = [
      { id: kb1, generationId: gen1 },
      { id: kb2, generationId: gen2 },
      { id: kb3, generationId: gen3 },
    ];
    checkoutMock.mockImplementation(async () => ({
      query: async () => ({ rows: candidates, rowCount: candidates.length }),
      transaction: async <T>(fn: (q: unknown) => Promise<T>) =>
        fn(async () => ({ rows: [{ id: candidates[0]!.id }], rowCount: 1 })),
      close: async () => {},
    }));
    scheduleBuildMock.mockResolvedValue({ generationId: "next", jobId: "j1", state: "PENDING" });
    // Cap of 1 across both seams: the first stale KB wins, the rest wait for the next tick.
    const capped = await scheduleKindBackfillRebuilds({
      connectionString: "postgres://unused",
      indexDir: "/idx",
      kindBackfillLimit: 1,
      inspectFormatUpgrade: (p) => formatStale.has(p),
      inspectKindBackfill: (p) => kindStale.has(p),
    });
    expect(capped).toBe(1);
    expect(scheduleBuildMock).toHaveBeenCalledTimes(1);
    expect(scheduleBuildMock).toHaveBeenCalledWith(expect.any(Function), kb1);

    // No inspector injected ⇒ the sweep does nothing (worker never loaded SQLite).
    expect(
      await scheduleKindBackfillRebuilds({
        connectionString: "postgres://unused",
        indexDir: "/idx",
      }),
    ).toBe(0);
    expect(scheduleBuildMock).toHaveBeenCalledTimes(1);
  });
});
