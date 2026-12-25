import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { gunzipSync } from "node:zlib";
import { afterEach, describe, expect, it, vi } from "vitest";
import cases from "../fixtures/index-quantization-cases.json" with { type: "json" };
import { removeEarlierAttemptTemps } from "./files";
import {
  chunkTextHash,
  EMPTY_INDEX_INT8_SCALE,
  generationFilePath,
  INDEX_QUANTIZATIONS,
  renderIndexDdl,
  renderLegacyFormat1Ddl,
} from "./format";
import { PROBE_EXPECTED, PROBE_FTS_TERM, PROBE_INDEX_GZIP_BASE64 } from "./probe-fixture";
import {
  closeIndexHandle,
  ftsArm,
  indexFileNeedsFormatUpgrade,
  NO_STOP,
  openIndexReadOnly,
  probeIndexHandle,
  readHybridTask,
  readQuerylessTask,
} from "./reader";
import { loadSqlite, loadVec } from "./sqlite";
import {
  buildLegacyFormat1Index,
  buildTestIndex,
  readStoredVector,
  TEST_COMMIT,
  TEST_FINGERPRINT,
  TEST_GENERATION_ID,
  TEST_KB_ID,
  testVector,
} from "./testing";
import { decodeStoredVector, IndexWriter, openIndexWriter, publishIndexFile } from "./writer";

const dirs: string[] = [];
const tempDir = () => {
  const dir = mkdtempSync(join(tmpdir(), "kb-index-writer-"));
  dirs.push(dir);
  return dir;
};
afterEach(() => {
  for (const dir of dirs.splice(0)) {
    try {
      chmodSync(dir, 0o700);
    } catch {
      /* gone */
    }
    rmSync(dir, { recursive: true, force: true });
  }
});

const base = {
  kbId: TEST_KB_ID,
  generationId: TEST_GENERATION_ID,
  commitSha: TEST_COMMIT,
  fingerprint: TEST_FINGERPRINT,
  dimensions: 8,
};

function document(path: string, chunks: number) {
  return {
    path,
    blobSha: "b".repeat(40),
    contentHash: "sha256:x",
    documentId: null,
    state: chunks > 0 ? ("INDEXED" as const) : ("EMPTY" as const),
    originalWindowCount: chunks,
    source: { commitSha: TEST_COMMIT, documentCitations: [], assetRefs: [] },
    metadata: {
      type: null,
      title: null,
      titleFolded: null,
      tags: [],
      timestamp: "2026-01-01T00:00:00Z",
    },
    rows: [],
  };
}

function chunk(chunkIndex: number, text = `text ${chunkIndex}`) {
  return {
    chunkIndex,
    span: {
      startToken: chunkIndex,
      endToken: chunkIndex + 1,
      startByte: chunkIndex,
      endByte: chunkIndex + 1,
    },
    text,
    snippet: text,
  };
}

describe("index writer", () => {
  it("prepares chunk lookups once and preserves order, duplicates and unknown-id errors", () => {
    const db = new (loadSqlite())(join(tempDir(), "lookups.sqlite"));
    const prepare = vi.spyOn(db, "prepare");
    const writer = new IndexWriter(
      { ...base, indexDir: tempDir(), attempt: 1, lexical: true },
      "unused",
      db,
    );
    try {
      writer.appendDocument(document("a.md", 2), [chunk(0, "alpha"), chunk(1, "猫")]);
      expect(prepare.mock.calls.filter(([sql]) => sql.startsWith("SELECT id,"))).toHaveLength(2);
      prepare.mockClear();
      for (const ids of [[], [2, 1, 2], [1], [2]]) {
        expect(writer.chunkTexts(ids)).toEqual(ids.map((id) => (id === 1 ? "alpha" : "猫")));
        expect(writer.chunkHashes(ids)).toEqual(
          ids.map((id) => chunkTextHash(id === 1 ? "alpha" : "猫")),
        );
      }
      expect(() => writer.chunkTexts([1, 999])).toThrow("unknown chunk id");
      expect(() => writer.chunkHashes([999])).toThrow("unknown chunk id");
      expect(prepare).not.toHaveBeenCalled();
    } finally {
      prepare.mockRestore();
      writer.abort();
    }
    expect(db.open).toBe(false);
    expect(() => writer.chunkTexts([])).toThrow("closed");
    expect(() => writer.chunkHashes([])).toThrow("closed");
  });

  it.each([1, 32, 777])(
    "groups vector pages independently of provider batches of %i",
    (providerBatch) => {
      const count = 20_537; // Multiple full write batches plus a partial final batch.
      const dimensions = 256;
      const writer = openIndexWriter({
        ...base,
        dimensions,
        indexDir: tempDir(),
        attempt: 1,
        quantization: "binary_int8_rescore",
      });
      writer.appendDocument(
        document("a.md", count),
        Array.from({ length: count }, (_, i) => chunk(i)),
      );
      writer.setInt8Scale(1 / Math.sqrt(dimensions));
      const vector = new Float32Array(dimensions).fill(1);
      for (let first = 1; first <= count; first += providerBatch)
        writer.appendVectors(
          Array.from({ length: Math.min(providerBatch, count - first + 1) }, (_, at) => ({
            id: first + at,
            vector,
          })),
        );
      writer.finalize();
      const db = new (loadSqlite())(writer.tempPath, { readonly: true });
      try {
        for (const [table, column, bytes] of [
          ["chunk_bits", "b", dimensions / 8],
          ["chunk_int8", "e", dimensions],
        ] as const) {
          const leaves = (
            db
              .prepare("SELECT pageno FROM dbstat WHERE name=? AND pagetype='leaf' ORDER BY path")
              .all(table) as { pageno: number }[]
          ).map((r) => r.pageno);
          expect(leaves.length).toBeGreaterThan(100);
          const consecutive = leaves.slice(1).filter((page, at) => page === leaves[at]! + 1).length;
          expect(consecutive / (leaves.length - 1)).toBeGreaterThanOrEqual(0.95);
          expect(
            db.prepare(`SELECT count(*) AS n FROM ${table} WHERE length(${column})=?`).get(bytes),
          ).toEqual({ n: count });
          const expected = Buffer.alloc(bytes, table === "chunk_bits" ? 255 : 127);
          for (const id of [1, 4096, 4097, count])
            expect(
              db.prepare(`SELECT ${column} AS vector FROM ${table} WHERE id=?`).get(id),
            ).toEqual({ vector: expected });
        }
        expect(readdirSync(dirname(writer.tempPath))).toEqual([writer.tempPath.split("/").at(-1)]);
      } finally {
        db.close();
      }
    },
  );

  it.each(INDEX_QUANTIZATIONS)(
    "%s: finalized file is rollback-journal format, journal_mode delete, no side files",
    async (quantization) => {
      const indexDir = tempDir();
      const built = await buildTestIndex({
        indexDir,
        quantization,
        documents: [
          { path: "a.md", chunks: ["alpha", "beta"] },
          { path: "b.md", chunks: [] },
          { path: "c.md", chunks: ["gamma"] },
        ],
      });
      const header = readFileSync(built.path).subarray(0, 100);
      expect(header.toString("latin1", 0, 16)).toBe("SQLite format 3\0");
      expect([header[18], header[19]]).toEqual([1, 1]);
      expect(readdirSync(dirname(built.path))).toEqual([`${TEST_GENERATION_ID}.sqlite`]);
      expect(statSync(built.path).mode & 0o777).toBe(0o444);
      const db = new (loadSqlite())(built.path, { readonly: true });
      try {
        expect(db.pragma("journal_mode", { simple: true })).toBe("delete");
        expect(db.pragma("page_size", { simple: true })).toBe(4096);
        expect(db.prepare("SELECT id,path,chunk_index AS c FROM chunks ORDER BY id").all()).toEqual(
          [
            { id: 1, path: "a.md", c: 0 },
            { id: 2, path: "a.md", c: 1 },
            { id: 3, path: "c.md", c: 0 },
          ],
        );
        expect(db.prepare("SELECT count(*) AS n FROM meta").get()).toEqual({ n: 1 });
        expect(
          db
            .prepare(
              "SELECT quantization, (int8_scale IS NULL) AS noScale, chunk_count, document_count FROM meta",
            )
            .get(),
        ).toEqual({
          quantization,
          noScale: 0,
          chunk_count: 3,
          document_count: 3,
        });
      } finally {
        db.close();
      }
    },
  );

  it("a writer failing mid-batch leaves only <tmp> / <tmp>-journal named for the attempt", () => {
    const indexDir = tempDir();
    const writer = openIndexWriter({ ...base, indexDir, attempt: 7, quantization: "int8" });
    writer.appendDocument(document("a.md", 3), [chunk(0), chunk(1), chunk(2)]);
    writer.setInt8Scale(1);
    expect(() =>
      writer.appendVectors([
        { id: 1, vector: testVector(1, 8) },
        { id: 2, vector: [1, 2, 3, 4, 5, 6, 7, Number.NaN] },
      ]),
    ).toThrow();
    expect(() => writer.appendVectors([{ id: 1, vector: [1, 2] }])).toThrow();
    writer.abort();
    const left = readdirSync(join(indexDir, TEST_KB_ID));
    expect(left.length).toBeGreaterThan(0);
    for (const name of left)
      expect([`${TEST_GENERATION_ID}.a7.tmp`, `${TEST_GENERATION_ID}.a7.tmp-journal`]).toContain(
        name,
      );
  });

  it.each([
    ["full", 4096, 2048, 0],
    ["final partial", 4099, 4098, 4096],
  ] as const)(
    "rolls back a SQLite failure inside a %s vector flush",
    async (_, count, failId, committed) => {
      const indexDir = tempDir();
      const previous = await buildTestIndex({
        indexDir,
        documents: [{ path: "old.md", chunks: ["previous active"] }],
      });
      const previousBytes = readFileSync(previous.path);
      const generationId = "failedgenfailedgenfailedgen";
      const writer = openIndexWriter({
        ...base,
        indexDir,
        generationId,
        attempt: 7,
        quantization: "binary_int8_rescore",
      });
      writer.appendDocument(
        document("a.md", count),
        Array.from({ length: count }, (_, i) => chunk(i)),
      );
      writer.setInt8Scale(1);
      const db = new (loadSqlite())(writer.tempPath, { fileMustExist: true });
      try {
        // The marker proves every bits row of this batch and some int8 rows were inserted.
        db.exec(`CREATE TRIGGER fail_grouped_flush BEFORE INSERT ON chunk_int8
        WHEN new.id=${failId} AND (SELECT count(*) FROM chunk_bits)=${count}
          AND (SELECT count(*) FROM chunk_int8)=${failId - 1}
        BEGIN SELECT RAISE(ABORT, 'injected grouped flush failure'); END`);
        const append = () =>
          writer.appendVectors(
            Array.from({ length: count }, (_, i) => ({
              id: i + 1,
              vector: testVector(i + 1, 8),
            })),
          );
        if (committed === 0) expect(append).toThrow("injected grouped flush failure");
        else append();
        expect(() => writer.finalize()).toThrow("injected grouped flush failure");
        for (const table of ["chunk_bits", "chunk_int8"])
          expect(db.prepare(`SELECT count(*) AS n FROM ${table}`).get()).toEqual({ n: committed });
        expect(db.prepare("SELECT count(*) AS n FROM meta").get()).toEqual({ n: 0 });
      } finally {
        db.close();
        writer.abort();
      }
      expect(() => writer.finalize()).toThrow("closed");
      expect(existsSync(generationFilePath(indexDir, TEST_KB_ID, generationId))).toBe(false);
      const leftovers = readdirSync(dirname(writer.tempPath)).filter((name) =>
        name.startsWith(generationId),
      );
      expect(leftovers).toContain(`${generationId}.a7.tmp`);
      for (const name of leftovers)
        expect([`${generationId}.a7.tmp`, `${generationId}.a7.tmp-journal`]).toContain(name);
      expect(await removeEarlierAttemptTemps(dirname(writer.tempPath), generationId, 8)).toBe(
        leftovers.length,
      );
      expect(readFileSync(previous.path)).toEqual(previousBytes);
      const handle = openIndexReadOnly(indexDir, previous.expected);
      closeIndexHandle(handle);
    },
  );

  it("enforces path order, chunk order, window counts and complete vectors", () => {
    const indexDir = tempDir();
    const writer = openIndexWriter({ ...base, indexDir, attempt: 1, quantization: "int8" });
    writer.appendDocument(document("b.md", 2), [chunk(0), chunk(1)]);
    expect(() => writer.appendDocument(document("a.md", 1), [chunk(0)])).toThrow(/path order/);
    expect(() => writer.appendDocument(document("c.md", 1), [chunk(1)])).toThrow(/chunk index/);
    expect(() => writer.appendDocument(document("c.md", 2), [chunk(1), chunk(0)])).toThrow(
      /chunk index/,
    );
    expect(() =>
      writer.appendDocument({ ...document("c.md", 0), state: "EMPTY" }, [chunk(0)]),
    ).toThrow(/non-indexed/);
    expect(() =>
      writer.appendDocument({ ...document("c.md", 1), source: { commitSha: "f".repeat(40) } }, [
        chunk(0),
      ]),
    ).toThrow(/foreign commit/);
    expect(() => writer.appendVectors([{ id: 1, vector: testVector(1, 8) }])).toThrow(/scale/);
    writer.setInt8Scale(0.5);
    writer.appendVectors([{ id: 1, vector: testVector(1, 8) }]);
    expect(() => writer.appendVectors([{ id: 1, vector: testVector(1, 8) }])).toThrow(/duplicate/);
    expect(() => writer.appendVectors([{ id: 3, vector: testVector(3, 8) }])).toThrow(/unknown/);
    expect(() => writer.appendDocument(document("d.md", 1), [chunk(0)])).toThrow(/after vectors/);
    expect(() => writer.finalize()).toThrow(/missing vectors/);
    writer.abort();
  });

  it("a lexical-only file has no vector tables and a null profile in meta", () => {
    const indexDir = tempDir();
    const writer = openIndexWriter({
      kbId: TEST_KB_ID,
      generationId: TEST_GENERATION_ID,
      commitSha: TEST_COMMIT,
      indexDir,
      attempt: 1,
      lexical: true,
    });
    writer.appendDocument(document("a.md", 1), [chunk(0, "alpha")]);
    expect(() => writer.appendVectors([{ id: 1, vector: testVector(1, 8) }])).toThrow(/lexical/);
    const finalized = writer.finalize();
    const db = new (loadSqlite())(finalized.tempPath, { readonly: true });
    try {
      const tables = (
        db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as {
          name: string;
        }[]
      ).map((row) => row.name);
      expect(tables).not.toContain("chunk_bits");
      expect(tables).not.toContain("chunk_int8");
      expect(
        db.prepare("SELECT fingerprint,dimensions,quantization,int8_scale FROM meta").get(),
      ).toEqual({ fingerprint: null, dimensions: null, quantization: null, int8_scale: null });
    } finally {
      db.close();
    }
  });

  it("never adopts an existing temp file and refuses an invalid attempt with the marker", () => {
    const indexDir = tempDir();
    mkdirSync(join(indexDir, TEST_KB_ID));
    writeFileSync(join(indexDir, TEST_KB_ID, `${TEST_GENERATION_ID}.a1.tmp`), "");
    expect(() => openIndexWriter({ ...base, indexDir, attempt: 1, quantization: "int8" })).toThrow(
      /EEXIST/,
    );
    expect(() => openIndexWriter({ ...base, indexDir, attempt: 0, quantization: "int8" })).toThrow(
      "__KB_INDEX_WRITER__: invalid attempt",
    );
  });

  it("publish never replaces an existing final file", async () => {
    const indexDir = tempDir();
    const built = await buildTestIndex({ indexDir, documents: [{ path: "a.md", chunks: ["x"] }] });
    const writer = openIndexWriter({ ...base, indexDir, attempt: 2, quantization: "int8" });
    writer.appendDocument(document("a.md", 1), [chunk(0)]);
    writer.setInt8Scale(1);
    writer.appendVectors([{ id: 1, vector: testVector(1, 8) }]);
    const { tempPath } = writer.finalize();
    const before = readFileSync(built.path);
    await expect(publishIndexFile(tempPath, built.path)).rejects.toMatchObject({ code: "EEXIST" });
    expect(readFileSync(built.path).equals(before)).toBe(true);
    expect(existsSync(tempPath)).toBe(true);
  });
});

describe("empty indexes", () => {
  const variants: Array<[string, Parameters<typeof buildTestIndex>[0]["documents"]]> = [
    ["no documents", []],
    [
      "only empty and redacted documents",
      [
        { path: "a.md", chunks: [] },
        { path: "b.md", chunks: [], state: "SKIPPED_REDACTED" },
      ],
    ],
  ];
  for (const quantization of INDEX_QUANTIZATIONS)
    for (const [name, documents] of variants)
      it(`${quantization}: ${name} finalizes, opens and reads empty`, async () => {
        const indexDir = tempDir();
        const built = await buildTestIndex({ indexDir, documents, quantization });
        expect(built.expected.chunkCount).toBe(0);
        expect(built.expected.documentCount).toBe(documents.length);
        const handle = openIndexReadOnly(indexDir, built.expected);
        try {
          expect(handle.meta.int8Scale).toBe(EMPTY_INDEX_INT8_SCALE);
          const hybrid = readHybridTask(
            handle,
            {
              text: "alpha",
              vector: [1, 2, 3, 4, 5, 6, 7, 8],
              pathPrefix: null,
              documentId: null,
              filters: null,
            },
            NO_STOP,
          );
          // The unfiltered lane still scans page-kind metadata (page fusion + suppression
          // inputs); each scanned page appears with kind "" when its metadata has none.
          expect(hybrid.vector).toEqual([]);
          expect(hybrid.fts).toEqual([]);
          expect(hybrid.rows).toEqual([]);
          expect(hybrid.exactChunks).toEqual([]);
          expect(new Set(Object.keys(hybrid.pageKinds))).toEqual(
            new Set(documents.map((document) => document.path)),
          );
          expect(
            readQuerylessTask(
              handle,
              { pathPrefix: null, documentId: null, filters: {}, after: null, limit: 5 },
              NO_STOP,
            ),
          ).toEqual([]);
        } finally {
          closeIndexHandle(handle);
        }
      });

  it("the empty-index scale is the shared fixture value", () => {
    expect(EMPTY_INDEX_INT8_SCALE).toBe(cases.emptyIndexInt8Scale);
    expect(EMPTY_INDEX_INT8_SCALE).toBeGreaterThan(0);
  });
});

describe("format 2 stored context and unchanged reuse keys", () => {
  it("stores the context column per chunk and leaves chunk_hash = SHA256(text) only", async () => {
    const indexDir = tempDir();
    const built = await buildTestIndex({
      indexDir,
      documents: [
        {
          path: "guides/ordered-edits.md",
          chunks: ["Ordered edits body text.", "Second chunk body."],
          metadata: {
            type: null,
            title: "Ordered edits",
            titleFolded: "ordered edits",
            displayTitle: "Ordered edits guide",
            headings: [
              { b: 0, l: 1, t: "Editing" },
              { b: 10, l: 2, t: "Reordering" },
            ],
            tags: [],
            timestamp: "2026-01-01T00:00:00Z",
          },
        },
      ],
    });
    const Database = loadSqlite();
    const db = new Database(built.path, { readonly: true });
    try {
      const rows = db.prepare("SELECT id, context FROM chunks ORDER BY id").all() as Array<{
        id: number;
        context: string;
      }>;
      expect(rows).toEqual([
        // displayTitle + split path tokens + breadcrumb (both headings at byte 0..10 <= 0? only b<=0)
        { id: 1, context: "Ordered edits guide guides ordered edits md Editing" },
        { id: 2, context: "Ordered edits guide guides ordered edits md Editing Reordering" },
      ]);
      // chunk_hash stays the text hash exactly (TS `chunkTextHash`), so a rebuild of an
      // unchanged body reuses 100% of the stored vectors.
      const hashes = db
        .prepare("SELECT h.id, h.h FROM chunk_hash h JOIN chunks c ON c.id = h.id ORDER BY h.id")
        .all() as Array<{ id: number; h: Buffer }>;
      const texts = db.prepare("SELECT id, text FROM chunks ORDER BY id").all() as Array<{
        id: number;
        text: string;
      }>;
      expect(hashes.map(({ id, h }) => ({ id, hex: h.toString("hex") }))).toEqual(
        texts.map(({ id, text }) => ({ id, hex: chunkTextHash(text).toString("hex") })),
      );
    } finally {
      db.close();
    }
    const handle = openIndexReadOnly(indexDir, built.expected);
    try {
      // The stored context is searchable with a weighted bm25 over text + context.
      const hits = ftsArm(
        handle.db,
        handle.meta,
        "ordered edits guide",
        { filtered: false, rowFiltered: false, chunks: 2 },
        NO_STOP,
      );
      expect(hits.map((hit) => hit.path)).toEqual([
        "guides/ordered-edits.md",
        "guides/ordered-edits.md",
      ]);
      expect(hits.map((hit) => hit.chunkIndex)).toEqual([0, 1]);
      expect(hits.every((hit) => Number.isFinite(hit.score))).toBe(true);
    } finally {
      closeIndexHandle(handle);
    }
  });

  it("reuses stored sentinel vectors and scale via appendStored across a format 2 rebuild without re-normalizing", async () => {
    const indexDir = tempDir();
    const sentinelScale = 0.421337;
    const sentinelBytes = [
      Buffer.from(new Int8Array([11, -22, 33, -44, 55, -66, 77, -88]).buffer),
      Buffer.from(new Int8Array([-13, 29, -37, 41, -53, 61, -71, 83]).buffer),
      Buffer.from(new Int8Array([97, -89, 73, -67, 59, -47, 43, -31]).buffer),
    ];
    const firstGen = "firstgenfirstgenfirstgen1";
    const firstWriter = openIndexWriter({
      ...base,
      indexDir,
      generationId: firstGen,
      attempt: 1,
      quantization: "int8",
    });
    firstWriter.appendDocument(document("a.md", 2), [
      chunk(0, "alpha body one"),
      chunk(1, "alpha body two"),
    ]);
    firstWriter.appendDocument(document("b.md", 1), [chunk(0, "beta body three")]);
    firstWriter.setInt8Scale(sentinelScale);
    firstWriter.appendStored(
      sentinelBytes.map((int8, idx) => ({ id: idx + 1, stored: { bits: null, int8 } })),
    );
    const firstFinal = firstWriter.finalize();
    const firstPath = generationFilePath(indexDir, TEST_KB_ID, firstGen);
    await publishIndexFile(firstFinal.tempPath, firstPath);

    // Rebuild (new generation, same bodies, richer metadata/context) copying vectors strictly via
    // `appendStored` — `appendVectors` is never called.
    const rebuildGen = "rebuildgenrebuildgenrebuild";
    const rebuildWriter = openIndexWriter({
      ...base,
      indexDir,
      generationId: rebuildGen,
      attempt: 1,
      quantization: "int8",
    });
    const appendVectorsSpy = vi.spyOn(rebuildWriter, "appendVectors");
    const firstDb = new (loadSqlite())(firstPath, { readonly: true });
    try {
      loadVec(firstDb);
      const { int8_scale: copiedScale } = firstDb.prepare("SELECT int8_scale FROM meta").get() as {
        int8_scale: number;
      };
      const byHash = new Map(
        (
          firstDb.prepare("SELECT id, h FROM chunk_hash ORDER BY id").all() as Array<{
            id: number;
            h: Buffer;
          }>
        ).map((row) => [row.h.toString("hex"), row.id]),
      );
      const readVec = firstDb.prepare("SELECT embedding FROM chunk_vec WHERE rowid = ?").pluck();
      rebuildWriter.appendDocument(
        {
          ...document("a.md", 2),
          metadata: {
            type: null,
            title: "Alpha guide",
            titleFolded: "alpha guide",
            tags: [],
            timestamp: "2026-01-01T00:00:00Z",
          },
        },
        [chunk(0, "alpha body one"), chunk(1, "alpha body two")],
      );
      rebuildWriter.appendDocument(document("b.md", 1), [chunk(0, "beta body three")]);
      rebuildWriter.setInt8Scale(copiedScale);
      const hashes = rebuildWriter.chunkHashes([1, 2, 3]);
      rebuildWriter.appendStored(
        hashes.map((hash, at) => {
          const oldId = byHash.get(hash.toString("hex"));
          expect(oldId).toBeDefined();
          return {
            id: at + 1,
            stored: decodeStoredVector("int8", 8, null, readVec.get(oldId!)),
          };
        }),
      );
      const secondFinal = rebuildWriter.finalize();
      const secondPath = generationFilePath(indexDir, TEST_KB_ID, rebuildGen);
      await publishIndexFile(secondFinal.tempPath, secondPath);
      expect(appendVectorsSpy).not.toHaveBeenCalled();
      expect([1, 2, 3].map((id) => readStoredVector(secondPath, id))).toEqual(
        [1, 2, 3].map((id) => readStoredVector(firstPath, id)),
      );
      const secondDb = new (loadSqlite())(secondPath, { readonly: true });
      try {
        expect(secondDb.prepare("SELECT int8_scale FROM meta").get()).toEqual({
          int8_scale: sentinelScale,
        });
      } finally {
        secondDb.close();
      }
    } finally {
      firstDb.close();
    }
  });

  it("upgrades a legacy format 1 file via appendStored: identical sentinel vectors/scale and v2 schema", async () => {
    const indexDir = tempDir();
    const sentinelScale = 0.314159;
    const sentinelInt8 = [
      Buffer.from(new Int8Array([19, -23, 29, -31, 37, -41, 43, -47]).buffer),
      Buffer.from(new Int8Array([-53, 59, -61, 67, -71, 73, -79, 83]).buffer),
      Buffer.from(new Int8Array([89, -97, 101, -103, 107, -109, 113, -127]).buffer),
    ];
    const documents = [
      {
        path: "guides/repeat.md",
        chunks: ["repeating edits body one", "repeat edits body two"],
        metadata: {
          type: null,
          title: "Repeating edits",
          tags: [],
          timestamp: "2026-01-01T00:00:00Z",
        } as Record<string, unknown>,
      },
      {
        path: "notes/plain.md",
        chunks: ["unrelated body three"],
        metadata: {
          type: null,
          title: null,
          tags: [],
          timestamp: "2026-01-01T00:00:00Z",
        } as Record<string, unknown>,
      },
    ];
    const legacyChunks = (texts: string[]) =>
      texts.map((text, chunkIndex) => ({
        text,
        span: { startByte: chunkIndex * 10, endByte: chunkIndex * 10 + text.length },
      }));
    const legacy = buildLegacyFormat1Index({
      indexDir,
      generationId: "legacygenlegacygenlegacygen1",
      quantization: "int8",
      dimensions: 8,
      vectorFor: testVector,
      int8Scale: sentinelScale,
      storedVectorFor: (id) => ({ int8: sentinelInt8[id - 1]!, bits: null }),
      documents: documents.map((doc) => ({
        path: doc.path,
        state: "INDEXED" as const,
        chunks: legacyChunks(doc.chunks),
        metadata: doc.metadata,
        source: { commitSha: TEST_COMMIT, documentCitations: [], assetRefs: [] },
      })),
    });
    const Database = loadSqlite();
    const schemaOf = (path: string) => {
      const db = new Database(path, { readonly: true });
      try {
        return (
          db
            .prepare(
              "SELECT sql FROM sqlite_master WHERE sql IS NOT NULL AND name NOT LIKE 'chunk_fts_%' AND name NOT LIKE 'chunk_vec_%' AND name != 'sqlite_sequence' ORDER BY rowid",
            )
            .all() as { sql: string }[]
        ).map((row) => row.sql);
      } finally {
        db.close();
      }
    };
    // The legacy file really is format 1: its schema is the exact legacy DDL (plus the
    // format-independent vector tables), and its FTS5 table has no context column.
    expect(schemaOf(legacy.path).sort()).toEqual(
      [...renderLegacyFormat1Ddl("hybrid"), ...renderIndexDdl("int8", 8).slice(-1)].sort(),
    );
    const legacyHandle = openIndexReadOnly(indexDir, legacy.expected);
    try {
      expect(
        legacyHandle.db
          .prepare("SELECT 1 FROM pragma_table_xinfo('chunk_fts') WHERE name='context'")
          .get(),
      ).toBeUndefined();
      expect(legacyHandle.meta.format).toBe(1);
      expect(legacyHandle.meta.int8Scale).toBe(sentinelScale);

      // Upgrade via IndexWriter + appendStored reading directly from the v1 file.
      const upgradedGen = "upgradedgenupgradedgenup1";
      const writer = openIndexWriter({
        ...base,
        indexDir,
        generationId: upgradedGen,
        attempt: 1,
        quantization: "int8",
      });
      const appendVectorsSpy = vi.spyOn(writer, "appendVectors");
      for (const doc of documents) {
        writer.appendDocument(
          {
            ...document(doc.path, doc.chunks.length),
            metadata: doc.metadata,
          },
          doc.chunks.map((text, idx) => chunk(idx, text)),
        );
      }
      const byHash = new Map(
        (
          legacyHandle.db.prepare("SELECT id, h FROM chunk_hash ORDER BY id").all() as Array<{
            id: number;
            h: Buffer;
          }>
        ).map((row) => [row.h.toString("hex"), row.id]),
      );
      const readVec = legacyHandle.db
        .prepare("SELECT embedding FROM chunk_vec WHERE rowid = ?")
        .pluck();
      writer.setInt8Scale(legacyHandle.meta.int8Scale!);
      writer.appendStored(
        writer.chunkHashes([1, 2, 3]).map((hash, at) => {
          const oldId = byHash.get(hash.toString("hex"));
          expect(oldId).toBeDefined();
          return {
            id: at + 1,
            stored: decodeStoredVector("int8", 8, null, readVec.get(oldId!)),
          };
        }),
      );
      const finalized = writer.finalize();
      const upgradedPath = generationFilePath(indexDir, TEST_KB_ID, upgradedGen);
      await publishIndexFile(finalized.tempPath, upgradedPath);
      expect(appendVectorsSpy).not.toHaveBeenCalled();

      // The rebuild's schema is exactly the format 2 DDL and preserves sentinel scale + vectors.
      expect(schemaOf(upgradedPath).sort()).toEqual(renderIndexDdl("int8", 8).sort());
      expect([1, 2, 3].map((id) => readStoredVector(upgradedPath, id))).toEqual(
        [1, 2, 3].map((id) => readStoredVector(legacy.path, id)),
      );
      const upgradedHandle = openIndexReadOnly(indexDir, {
        ...legacy.expected,
        generationId: upgradedGen,
      });
      try {
        expect(upgradedHandle.meta.format).toBe(2);
        expect(upgradedHandle.meta.int8Scale).toBe(sentinelScale);
        expect(
          (
            upgradedHandle.db.prepare("SELECT context FROM chunks ORDER BY id").all() as Array<{
              context: string;
            }>
          ).map((row) => row.context),
        ).toEqual([
          "Repeating edits guides repeat md",
          "Repeating edits guides repeat md",
          "notes plain md",
        ]);
      } finally {
        closeIndexHandle(upgradedHandle);
      }
      expect(indexFileNeedsFormatUpgrade(legacy.path)).toBe(true);
      expect(indexFileNeedsFormatUpgrade(upgradedPath)).toBe(false);
    } finally {
      closeIndexHandle(legacyHandle);
    }
  });
});

describe("reader pool probe fixture", () => {
  it("opens read-only, passes the probe and matches the rendered format", () => {
    const indexDir = tempDir();
    const path = generationFilePath(indexDir, PROBE_EXPECTED.kbId, PROBE_EXPECTED.generationId);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, gunzipSync(Buffer.from(PROBE_INDEX_GZIP_BASE64, "base64")), {
      mode: 0o444,
    });
    const handle = openIndexReadOnly(indexDir, PROBE_EXPECTED);
    try {
      probeIndexHandle(handle, PROBE_FTS_TERM);
      const schema = (
        handle.db
          .prepare(
            "SELECT sql FROM sqlite_master WHERE sql IS NOT NULL AND name NOT LIKE 'chunk_fts_%' ORDER BY rowid",
          )
          .all() as { sql: string }[]
      ).map((row) => row.sql);
      // Every DDL statement must match the shared format.
      expect(schema.sort()).toEqual(
        renderIndexDdl("binary_int8_rescore", PROBE_EXPECTED.dimensions).sort(),
      );
    } finally {
      closeIndexHandle(handle);
    }
    expect(readdirSync(dirname(path))).toEqual([`${PROBE_EXPECTED.generationId}.sqlite`]);
  });
});

describe("decodeStoredVector", () => {
  it("accepts only full-width stored vectors of the file's quantization", () => {
    const int8 = Buffer.alloc(12);
    const bits = Buffer.alloc(2);
    expect(decodeStoredVector("binary_int8_rescore", 12, bits, int8)).toEqual({ bits, int8 });
    expect(decodeStoredVector("int8", 12, null, int8)).toEqual({ bits: null, int8 });
    for (const [q, b, e] of [
      ["binary_int8_rescore", bits, Buffer.alloc(11)],
      ["binary_int8_rescore", Buffer.alloc(1), int8],
      ["binary_int8_rescore", null, int8],
      ["int8", bits, int8],
      ["int8", null, "not bytes"],
    ] as const)
      expect(() => decodeStoredVector(q, 12, b, e)).toThrow();
  });
});
