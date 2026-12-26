/**
 * Read-only access to published SQLite index files (the readable formats of the
 * shared fixture). The server reaches index files
 * only through `openIndexReadOnly` (its single Database construction) and runs
 * every statement inside `runTask` (per-task temp state). Every statement is bounded
 * by a slice; the task control is checked between slices, documents and every 1,024 rows.
 * Statements are only ever run to completion with `.all()` / `.get()` / `.run()`.
 */
import { closeSync, existsSync, openSync, readSync } from "node:fs";
import type { SourceSpan } from "../chunk";
import type { KbDomainCode } from "../errors";
import { HYBRID_CANDIDATES_PER_ARM } from "../rrf";
import {
  matchStructuredDocument,
  type Scalar,
  type StructuredDocument,
  type StructuredFilters,
} from "../structured";
import {
  binaryBits,
  FTS_CONTEXT_WEIGHT,
  FTS_SLICE_ROWS,
  ftsMatch,
  ftsQuery,
  ftsUnits,
  generationFilePath,
  INDEX_FORMAT,
  type IndexedRow,
  type IndexQuantization,
  int8Bytes,
  isIdentifierQuery,
  isIndexQuantization,
  lexicalCoverageFloor,
  quantizeInt8,
  READABLE_INDEX_FORMATS,
  rescoreK,
  SLICE_ROWS,
  sectionBreadcrumb,
  sliceBounds,
  unitVector,
  VEC_VERSION,
  VEC0_SLICE_K,
} from "./format";
import { loadSqlite, loadVec, type SqliteDatabase } from "./sqlite";

const SQLITE_MAGIC = Buffer.from("SQLite format 3\0", "latin1");
const ROW_CHECK_INTERVAL = 1024;
/** Keyset batch sizes: no eligibility statement reads more rows than this at once. */
const DOCUMENT_BATCH = 256;
const CHUNK_BATCH = 1024;

/**
 * The Postgres generation row a file must match exactly (else INDEX_UNAVAILABLE). A
 * lexical-only generation has a null fingerprint and dimensions, and so must its file.
 */
export type ExpectedIndexMeta = {
  generationId: string;
  kbId: string;
  commitSha: string;
  fingerprint: string | null;
  dimensions: number | null;
  chunkCount: number;
  documentCount: number;
};

export type IndexFileMeta = ExpectedIndexMeta & {
  /** Null only for a lexical-only file, which has no vector tables. */
  quantization: IndexQuantization | null;
  int8Scale: number | null;
  /** Stored `meta.format` (`readMeta`); readers branch their bm25 arms on it. */
  format: number;
};

export type IndexHandle = {
  readonly db: SqliteDatabase;
  readonly meta: IndexFileMeta;
  readonly path: string;
  /** Set once the handle is closed (a failed ROLLBACK closes it); caches must reopen. */
  closed: boolean;
};

/** A read failure carried across the thread boundary as plain data. */
export class IndexReadError extends Error {
  constructor(
    readonly code: KbDomainCode,
    readonly fileMissing = false,
  ) {
    super(fileMissing ? "Index file missing" : "Index unavailable");
    this.name = "IndexReadError";
  }
}

/** Raised at a check point once the task's abort flag or deadline is reached. */
export class IndexTaskStopped extends Error {
  constructor(readonly status: "aborted" | "deadline") {
    super(status === "aborted" ? "Index read aborted" : "Index read deadline exceeded");
    this.name = "IndexTaskStopped";
  }
}

export type TaskControl = { check(): void };

export const NO_STOP: TaskControl = { check() {} };

/** Abort flag (shared Int32Array, 1 = aborted) plus wall-clock deadline. */
export function taskControl(abortFlag: Int32Array, deadlineAt: number): TaskControl {
  return {
    check() {
      if (Atomics.load(abortFlag, 0) !== 0) throw new IndexTaskStopped("aborted");
      if (Date.now() >= deadlineAt) throw new IndexTaskStopped("deadline");
    },
  };
}

function unavailable(): IndexReadError {
  return new IndexReadError("INDEX_UNAVAILABLE");
}

function sqliteCode(error: unknown): string | null {
  return error && typeof error === "object" && "code" in error && typeof error.code === "string"
    ? error.code
    : null;
}

/** Reads the 100-byte header: SQLite 3 magic and rollback-journal format (bytes 18-19 = 1). */
function checkHeader(path: string, indexDir: string): void {
  let fd: number;
  try {
    fd = openSync(path, "r");
  } catch (error) {
    if (sqliteCode(error) === "ENOENT" && existsSync(indexDir))
      throw new IndexReadError("INDEX_UNAVAILABLE", true);
    throw unavailable();
  }
  try {
    const header = Buffer.alloc(100);
    if (readSync(fd, header, 0, 100, 0) !== 100) throw unavailable();
    if (!header.subarray(0, 16).equals(SQLITE_MAGIC) || header[18] !== 1 || header[19] !== 1)
      throw unavailable();
  } finally {
    closeSync(fd);
  }
}

type MetaRow = {
  format: number;
  generation_id: string;
  kb_id: string;
  commit_sha: string;
  fingerprint: string | null;
  dimensions: number | null;
  quantization: string | null;
  int8_scale: number | null;
  document_count: number;
  chunk_count: number;
  vec_version: string;
};

function readMeta(db: SqliteDatabase, expected: ExpectedIndexMeta): IndexFileMeta {
  const rows = db
    .prepare(
      "SELECT format,generation_id,kb_id,commit_sha,fingerprint,dimensions,quantization,int8_scale,document_count,chunk_count,vec_version FROM meta LIMIT 2",
    )
    .all() as MetaRow[];
  const row = rows[0];
  const lexical = expected.fingerprint === null && expected.dimensions === null;
  if (
    rows.length !== 1 ||
    !row ||
    !READABLE_INDEX_FORMATS.includes(row.format) ||
    !db
      .prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='chunk_hash' LIMIT 1")
      .get() ||
    row.vec_version !== VEC_VERSION ||
    (lexical
      ? row.quantization !== null || row.int8_scale !== null
      : !isIndexQuantization(row.quantization) ||
        row.int8_scale === null ||
        !Number.isFinite(row.int8_scale) ||
        row.int8_scale <= 0) ||
    row.generation_id !== expected.generationId ||
    row.kb_id !== expected.kbId ||
    row.commit_sha !== expected.commitSha ||
    row.fingerprint !== expected.fingerprint ||
    row.dimensions !== expected.dimensions ||
    row.chunk_count !== expected.chunkCount ||
    row.document_count !== expected.documentCount
  )
    throw unavailable();
  return {
    ...expected,
    quantization: isIndexQuantization(row.quantization) ? row.quantization : null,
    int8Scale: row.int8_scale,
    format: row.format,
  };
}

/**
 * Single read-only Database construction allowed in server/worker index reads.
 * Refuses any handle whose `readonly` flag is not set before any statement runs.
 */
function openReadOnlySqlite(path: string): SqliteDatabase {
  const Database = loadSqlite();
  const db = new Database(path, { readonly: true, fileMustExist: true });
  if (db.readonly !== true) {
    db.close();
    throw unavailable();
  }
  return db;
}

/**
 * The server's only way to open an index file: header check before SQLite sees the file, then a
 * plain-path `readonly` open (no URI, no `immutable`), sqlite-vec, and the `meta` row check.
 * A missing file under an existing index directory reports `fileMissing`.
 */
export function openIndexReadOnly(indexDir: string, expected: ExpectedIndexMeta): IndexHandle {
  let path: string;
  try {
    path = generationFilePath(indexDir, expected.kbId, expected.generationId);
  } catch {
    throw unavailable();
  }
  checkHeader(path, indexDir);
  let db: SqliteDatabase;
  try {
    db = openReadOnlySqlite(path);
  } catch (error) {
    if (error instanceof IndexReadError) throw error;
    if (sqliteCode(error) === "SQLITE_CANTOPEN" && existsSync(indexDir))
      throw new IndexReadError("INDEX_UNAVAILABLE", true);
    throw unavailable();
  }
  try {
    loadVec(db);
    db.pragma("temp_store=MEMORY");
    return { db, meta: readMeta(db, expected), path, closed: false };
  } catch (error) {
    db.close();
    if (error instanceof IndexReadError) throw error;
    throw unavailable();
  }
}

/**
 * Checks read-only whether an active SQLite index file contains any document written before
 * `kind` metadata existed (`json_type(metadata_json, '$.kind') IS NULL`). Documents with an
 * explicit `"kind": null` (redacted or `SKIPPED_ERROR`) report `json_type = 'null'` (not SQL
 * `NULL`), so they never trigger repeated rebuilds. Unreadable or missing files return `false`
 * (handled by the normal missing-file recovery path).
 */
export function indexFileNeedsKindBackfill(filePath: string): boolean {
  let db: SqliteDatabase | null = null;
  try {
    db = openReadOnlySqlite(filePath);
    const row = db
      .prepare(
        "SELECT EXISTS(SELECT 1 FROM documents WHERE json_type(metadata_json, '$.kind') IS NULL) AS missing",
      )
      .get() as { missing?: number } | undefined;
    return row?.missing === 1;
  } catch {
    return false;
  } finally {
    try {
      db?.close();
    } catch {
      /* ignore close failure */
    }
  }
}

/**
 * Checks read-only whether an active SQLite index file was written by an older format than the
 * one the current writer produces (`meta.format < INDEX_FORMAT`): the KB then gets exactly one
 * vector-reusing rebuild (the `chunk_hash` keys exclude the structural context, so every stored
 * vector is reused unchanged). Until that rebuild is published the file keeps serving with its
 * own stored format's weights — the readers branch by the stored format, never as a newer one.
 * An unreadable or missing file reports `false` (the normal missing-file recovery handles it),
 * and a file already at or above the current format never triggers anything.
 */
export function indexFileNeedsFormatUpgrade(filePath: string): boolean {
  let db: SqliteDatabase | null = null;
  try {
    db = openReadOnlySqlite(filePath);
    const row = db.prepare("SELECT format FROM meta LIMIT 1").get() as
      | { format?: unknown }
      | undefined;
    return (
      typeof row?.format === "number" &&
      Number.isSafeInteger(row.format) &&
      row.format < INDEX_FORMAT
    );
  } catch {
    return false;
  } finally {
    try {
      db?.close();
    } catch {
      /* ignore close failure */
    }
  }
}

export function closeIndexHandle(handle: IndexHandle): void {
  if (handle.closed) return;
  handle.closed = true;
  try {
    handle.db.close();
  } catch {
    /* already unusable */
  }
}

/**
 * The only task entry: `BEGIN` → fn → `ROLLBACK` in `finally`, so temp tables never outlive the
 * task. A ROLLBACK that throws (e.g. a statement still open) closes the handle; the caller's
 * cache must then reopen it for the next task.
 */
export function runTask<T>(handle: IndexHandle, fn: (db: SqliteDatabase) => T): T {
  if (handle.closed) throw unavailable();
  handle.db.exec("BEGIN");
  try {
    return fn(handle.db);
  } finally {
    if (handle.db.inTransaction) {
      try {
        handle.db.exec("ROLLBACK");
      } catch {
        closeIndexHandle(handle);
      }
    }
  }
}

export type ArmHit = { id: number; path: string; chunkIndex: number; score: number };

/** One citation window of the leased file (span/snippet of the matched row when one is linked). */
export type IndexCitationRow = {
  id: number;
  path: string;
  chunkIndex: number;
  documentId: string | null;
  commitSha: string;
  blobSha: string;
  contentHash: string;
  span: SourceSpan;
  snippet: string;
  documentCitations: unknown;
  assetRefs: unknown;
  rowIndex: number;
  matchedRow: Record<string, Scalar> | null;
  /** The page's stored kind ("guide" | "code"), or null when the metadata has none (legacy). */
  kind: string | null;
  /** The page's stored display title, or null when the metadata has none (legacy). */
  displayTitle: string | null;
  /** Bounded section breadcrumb (at most 3 stored heading titles) of the chunk's position. */
  section: string[];
};

export type EligibilityInput = {
  pathPrefix: string | null;
  documentId: string | null;
  filters: StructuredFilters | null;
  /** Optional page-kind filter ("guide" | "code"): only documents of that kind are eligible. */
  kindFilter?: "guide" | "code" | null;
};

export type Eligibility = {
  /** False ⇒ every chunk is eligible and no temp table exists. */
  filtered: boolean;
  /** Structured row conditions restrict chunks to those intersecting a matched row. */
  rowFiltered: boolean;
  chunks: number;
  /** Path→kind for every kind-known document seen while building the temp state (may be absent). */
  kindByPath: Map<string, string>;
  /** Ids of chunks of kind=guide documents (the reserved guide arm's membership test). */
  guideIds: number[];
  /** Path→kind for every document in the file (page-level fusion + suppression inputs). */
  pageKindByPath: Map<string, string>;
};

function decodeJson<T>(raw: unknown): T {
  if (typeof raw !== "string") throw unavailable();
  try {
    return JSON.parse(raw) as T;
  } catch {
    throw unavailable();
  }
}

/** First index in sorted `rows` for which `pred` is false (rows partitioned by `pred`). */
function partitionPoint(rows: readonly IndexedRow[], pred: (row: IndexedRow) => boolean): number {
  let lo = 0;
  let hi = rows.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (pred(rows[mid]!)) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/**
 * Port of the CLI `prepare_eligible`: documents filtered by path prefix, document id and
 * `matchStructuredDocument` fill `temp.eligible`, `temp.matched_rows` and `temp.row_links`.
 * Must run inside `runTask` (ROLLBACK drops the temp tables).
 */
export function prepareEligible(
  db: SqliteDatabase,
  input: EligibilityInput & { always?: boolean },
  ctl: TaskControl,
): Eligibility {
  const filters = input.filters;
  const rowFiltered = (filters?.structured?.length ?? 0) > 0;
  const filtered =
    input.always === true ||
    input.pathPrefix !== null ||
    input.documentId !== null ||
    input.kindFilter != null ||
    (filters !== null && Object.values(filters).some((value) => value !== undefined));
  const kindByPath = new Map<string, string>();
  const pageKindByPath = new Map<string, string>();
  const guideIds: number[] = [];
  let work = 0;
  const tick = (rows = 1) => {
    const before = Math.floor(work / ROW_CHECK_INTERVAL);
    work += rows;
    if (Math.floor(work / ROW_CHECK_INTERVAL) !== before) ctl.check();
  };
  if (!filtered) {
    // The default (unfiltered) hybrid lane still runs the page-level policy: the reserved guide
    // arm needs the guide chunk ids and fusion/suppression need every page's kind. The arms stay
    // unfiltered (`filtered: false`); only the metadata and the guide chunks' ids are scanned.
    const documentBatch = db.prepare(
      "SELECT path,metadata_json AS metadata FROM documents WHERE path > @after ORDER BY path LIMIT @limit",
    );
    const guideChunks = db.prepare("SELECT id FROM chunks WHERE path=? ORDER BY id");
    let after = "";
    for (;;) {
      ctl.check();
      const documents = documentBatch.all({
        limit: DOCUMENT_BATCH,
        after,
      }) as Array<{ path: string; metadata: string }>;
      if (documents.length === 0) break;
      after = documents.at(-1)!.path;
      for (const document of documents) {
        ctl.check();
        let documentKind: string | null = null;
        try {
          const raw = (JSON.parse(document.metadata) as { kind?: unknown }).kind;
          if (raw === "guide" || raw === "code") documentKind = raw;
        } catch {
          documentKind = null;
        }
        pageKindByPath.set(document.path, documentKind ?? "");
        if (documentKind !== null) kindByPath.set(document.path, documentKind);
        if (documentKind !== "guide") continue;
        for (const chunk of guideChunks.all(document.path) as Array<{ id: number }>) {
          guideIds.push(chunk.id);
          tick();
        }
      }
    }
    return {
      filtered: false,
      rowFiltered: false,
      chunks: -1,
      kindByPath,
      guideIds,
      pageKindByPath,
    };
  }
  ctl.check();
  // matched_rows carries each row's first intersecting chunk (queryless pages read it through
  // the primary key); row_links is keyed by chunk for the per-hit matched-row lookup.
  db.exec(`CREATE TEMP TABLE eligible(id INTEGER PRIMARY KEY);
    CREATE TEMP TABLE matched_rows(path TEXT NOT NULL, row_index INTEGER NOT NULL, raw TEXT, first_chunk INTEGER NOT NULL, PRIMARY KEY(path,row_index));
    CREATE TEMP TABLE row_links(chunk_id INTEGER NOT NULL, row_index INTEGER NOT NULL, path TEXT NOT NULL, PRIMARY KEY(chunk_id,row_index)) WITHOUT ROWID`);
  const metadataFilters: StructuredFilters | null = filters
    ? { ...filters, structured: undefined }
    : null;
  // Every statement is a bounded keyset batch, and the control is checked at least every
  // ROW_CHECK_INTERVAL rows *scanned* (skipped rows count) and written.
  const documentSelect = "SELECT path,metadata_json AS metadata FROM documents";
  const documentFilters =
    "(@prefix IS NULL OR substr(path,1,length(@prefix))=@prefix) AND (@documentId IS NULL OR document_id=@documentId)";
  const firstDocumentBatch = db.prepare(
    `${documentSelect} WHERE ${documentFilters} ORDER BY path LIMIT @limit`,
  );
  const nextDocumentBatch = db.prepare(
    `${documentSelect} WHERE path > @after AND ${documentFilters} ORDER BY path LIMIT @limit`,
  );
  const rowsOf = db.prepare("SELECT rows_json AS rows FROM documents WHERE path=?");
  // Without row conditions the spans are unused (indexed is empty). Keep that scan on the
  // existing covering (path,chunk_index) index instead of reading every chunk's text page.
  const spans = rowFiltered
    ? "start_byte AS startByte,end_byte AS endByte"
    : "0 AS startByte,0 AS endByte";
  const chunkBatch = db.prepare(
    `SELECT id,chunk_index AS chunkIndex,${spans} FROM chunks WHERE path=@path AND chunk_index > @after ORDER BY chunk_index LIMIT @limit`,
  );
  const addChunk = db.prepare("INSERT INTO temp.eligible(id) VALUES(?)");
  const addRow = db.prepare(
    "INSERT INTO temp.matched_rows(path,row_index,raw,first_chunk) VALUES(?,?,?,?)",
  );
  const addLink = db.prepare("INSERT INTO temp.row_links(chunk_id,row_index,path) VALUES(?,?,?)");
  let chunks = 0;
  let afterPath: string | null = null;
  for (;;) {
    ctl.check();
    const params = {
      prefix: input.pathPrefix,
      documentId: input.documentId,
      limit: DOCUMENT_BATCH,
    };
    const documents = (
      afterPath === null
        ? firstDocumentBatch.all(params)
        : nextDocumentBatch.all({ ...params, after: afterPath })
    ) as Array<{ path: string; metadata: string }>;
    if (documents.length === 0) break;
    afterPath = documents.at(-1)!.path;
    for (const document of documents) {
      ctl.check();
      tick();
      // `kind` is stored resolved by the writer (structured.extractStructuredDocument); a
      // document without it stays unknown. It is collected for every scanned document.
      let documentKind: string | null = null;
      try {
        const raw = (JSON.parse(document.metadata) as { kind?: unknown }).kind;
        if (raw === "guide" || raw === "code") documentKind = raw;
      } catch {
        documentKind = null;
      }
      pageKindByPath.set(document.path, documentKind ?? "");
      if (documentKind !== null) kindByPath.set(document.path, documentKind);
      // A kind filter admits only documents whose metadata kind matches; a legacy document
      // without a stored kind matches neither guide nor code.
      if (input.kindFilter != null && documentKind !== input.kindFilter) continue;
      if (metadataFilters) {
        const doc: StructuredDocument = {
          ...decodeJson<Omit<StructuredDocument, "rows">>(document.metadata),
          rows: [],
        };
        if (matchStructuredDocument(doc, metadataFilters).length === 0) continue;
      }
      let indexed: IndexedRow[] = [];
      if (rowFiltered && filters) {
        // rows_json holds at most STRUCTURED_LIMITS.rows (1,024) rows per document.
        const stored = decodeJson<IndexedRow[]>(
          (rowsOf.get(document.path) as { rows: unknown } | undefined)?.rows,
        );
        tick(stored.length);
        const doc: StructuredDocument = {
          ...decodeJson<Omit<StructuredDocument, "rows">>(document.metadata),
          rows: stored.map(({ rowIndex, values, span }) => ({ rowIndex, values, span })),
        };
        const matched = new Set(
          matchStructuredDocument(doc, filters).flatMap((row) => (row ? [row.rowIndex] : [])),
        );
        indexed = stored.filter((row) => matched.has(row.rowIndex));
        if (indexed.length === 0) continue;
      }
      /** Smallest intersecting chunk id per matched row (index = position in `indexed`). */
      const firstChunk: Array<number | undefined> = new Array(indexed.length);
      let documentFirst: number | undefined;
      let afterIndex = -1;
      for (;;) {
        ctl.check();
        const batch = chunkBatch.all({
          path: document.path,
          after: afterIndex,
          limit: CHUNK_BATCH,
        }) as Array<{ id: number; chunkIndex: number; startByte: number; endByte: number }>;
        if (batch.length === 0) break;
        afterIndex = batch.at(-1)!.chunkIndex;
        for (const chunk of batch) {
          tick();
          // Parser rows have disjoint, increasing spans: two binary searches find the overlap.
          const first = partitionPoint(indexed, (row) => row.span.endByte <= chunk.startByte);
          const last = partitionPoint(indexed, (row) => row.span.startByte < chunk.endByte);
          if (rowFiltered && first === last) continue;
          addChunk.run(chunk.id);
          chunks += 1;
          if (documentKind === "guide") guideIds.push(chunk.id);
          tick();
          if (documentFirst === undefined || chunk.id < documentFirst) documentFirst = chunk.id;
          if (rowFiltered) {
            for (let at = first; at < last; at++) {
              addLink.run(chunk.id, indexed[at]!.rowIndex, document.path);
              const prior = firstChunk[at];
              if (prior === undefined || chunk.id < prior) firstChunk[at] = chunk.id;
              tick();
            }
          }
        }
        if (batch.length < CHUNK_BATCH) break;
      }
      // A row (or a metadata-only document) without any retained chunk can never be cited.
      if (rowFiltered) {
        for (let at = 0; at < indexed.length; at++) {
          const first = firstChunk[at];
          if (first === undefined) continue;
          addRow.run(document.path, indexed[at]!.rowIndex, JSON.stringify(indexed[at]), first);
          tick();
        }
      } else if (documentFirst !== undefined) {
        addRow.run(document.path, -1, null, documentFirst);
        tick();
      }
    }
    if (documents.length < DOCUMENT_BATCH) break;
  }
  ctl.check();
  return { filtered: true, rowFiltered, chunks, kindByPath, guideIds, pageKindByPath };
}

type Scored = { id: number; path: string; chunkIndex: number; score: number };

function byScoreThenId(a: Scored, b: Scored): number {
  return a.score - b.score || a.id - b.id;
}

/**
 * Fills the guide-only eligibility table (`temp.eligible_guide`) from the guide chunk ids the
 * eligibility pass collected and runs `run` with the table in scope. The task's
 * ROLLBACK is the outer boundary: every temp table of the request (this one included) is
 * discarded with it, so a run inside one task only ever needs its rows cleared first — the same
 * pattern as `temp.fts_coverage`.
 */
function withGuideEligible(
  db: SqliteDatabase,
  eligibility: Eligibility,
  run: () => ArmHit[],
): ArmHit[] {
  if (eligibility.guideIds.length === 0) return [];
  db.exec("CREATE TEMP TABLE IF NOT EXISTS temp.eligible_guide(id INTEGER PRIMARY KEY)");
  // Bounded by eligibility.guideIds (guide documents only); cleared per run, dropped by ROLLBACK.
  db.prepare("DELETE FROM temp.eligible_guide WHERE id IS NOT NULL").run();
  const insert = db.prepare("INSERT INTO temp.eligible_guide(id) VALUES(?)");
  for (const id of eligibility.guideIds) insert.run(id);
  return run();
}

/**
 * Vector arm. int8: per-slice vec0 KNN (`k = 128`), merged by (distance, id) — id order
 * is (path, chunk_index) order — and cut to `limit`. binary_int8_rescore: per-slice hamming to a
 * global K(n), then int8 cosine rescore of those candidates. With `guideLimit` > 0 a second,
 * guide-only bounded run restricted to `temp.eligible_guide` (see `withGuideEligible`) is
 * prepended; both runs respect the same slice preselection (`VEC0_SLICE_K` per vec0 slice,
 * `rescoreK(n)` over the run's own candidate pool), so the reserved slots never widen a scan.
 */
export function vectorArm(
  db: SqliteDatabase,
  meta: IndexFileMeta,
  rawQuery: ArrayLike<number>,
  eligibility: Eligibility,
  ctl: TaskControl,
  limit = HYBRID_CANDIDATES_PER_ARM,
  /** Hamming slice size (tests only; vec0 slices are the stored partition key). */
  hammingSliceRows = SLICE_ROWS,
  /** Reserved guide-only run depth (0 ⇒ off). Requires `temp.eligible_guide` in scope. */
  guideLimit = 0,
): ArmHit[] {
  // A lexical-only file has no vector arm; callers pass no query vector for it.
  if (meta.dimensions === null || meta.quantization === null) throw unavailable();
  let unit: Float32Array;
  try {
    unit = unitVector(rawQuery, meta.dimensions);
  } catch {
    throw unavailable();
  }
  const run = (guideOnly: boolean, depth: number): ArmHit[] => {
    // Membership test: the reserved run is restricted to guide chunks; the general run is
    // restricted to the eligibility temp table only when one exists (`filtered`). On the default
    // unfiltered lane there is no temp table, so the general run scans the file and the reserved
    // run still consults `temp.eligible_guide` — gating it on `filtered` would silently re-run
    // the general query instead of recovering starved guides.
    const table = guideOnly ? "temp.eligible_guide" : "temp.eligible";
    const restrict = guideOnly || eligibility.filtered;
    const filter = (col: string) => (restrict ? ` AND ${col} IN (SELECT id FROM ${table})` : "");
    if (meta.quantization === "binary_int8_rescore") {
      const n = restrict
        ? guideOnly
          ? eligibility.guideIds.length
          : eligibility.chunks
        : meta.chunkCount;
      const k = rescoreK(n);
      const bits = Buffer.from(binaryBits(unit));
      const hamming = db.prepare(
        `SELECT b.id AS id, vec_distance_hamming(vec_bit(b.b), vec_bit(?)) AS score FROM chunk_bits b WHERE b.id BETWEEN ? AND ?${filter("b.id")} ORDER BY score, b.id LIMIT ?`,
      );
      const merged: Scored[] = [];
      for (const [first, last] of sliceBounds(meta.chunkCount, hammingSliceRows)) {
        ctl.check();
        merged.push(...(hamming.all(bits, first, last, k) as Scored[]));
      }
      ctl.check();
      const candidates = merged
        .sort(byScoreThenId)
        .slice(0, k)
        .map((row) => row.id);
      if (candidates.length === 0 || meta.int8Scale === null) return [];
      return db
        .prepare(
          `WITH ranked AS MATERIALIZED (
            SELECT i.id AS id, vec_distance_cosine(vec_int8(i.e), vec_int8(?)) AS score
            FROM chunk_int8 i WHERE i.id IN (SELECT value FROM json_each(?))
            ORDER BY score, i.id LIMIT ?
          )
          SELECT c.id AS id, c.path AS path, c.chunk_index AS chunkIndex, r.score AS score
          FROM ranked r JOIN chunks c ON c.id = r.id ORDER BY r.score, r.id`,
        )
        .all(
          int8Bytes(quantizeInt8(unit, meta.int8Scale!)),
          JSON.stringify(candidates),
          depth,
        ) as ArmHit[];
    }
    if (meta.int8Scale === null) throw unavailable();
    const queryVector = int8Bytes(quantizeInt8(unit, meta.int8Scale));
    const knn = db.prepare(
      `SELECT v.rowid AS id, c.path AS path, c.chunk_index AS chunkIndex, v.distance AS score
      FROM chunk_vec v JOIN chunks c ON c.id = v.rowid
      WHERE v.embedding MATCH vec_int8(?) AND v.k = ? AND v.slice = ?${filter("v.rowid")}`,
    );
    const merged: Scored[] = [];
    const slices = sliceBounds(meta.chunkCount, SLICE_ROWS).length;
    for (let slice = 0; slice < slices; slice++) {
      ctl.check();
      merged.push(...(knn.all(queryVector, BigInt(VEC0_SLICE_K), BigInt(slice)) as Scored[]));
    }
    ctl.check();
    return merged.sort(byScoreThenId).slice(0, depth);
  };
  const hits = run(false, limit);
  if (guideLimit <= 0) return hits;
  return withGuideEligible(db, eligibility, () => run(true, guideLimit)).concat(hits);
}

/**
 * FTS5 arm (CLI `fts_arm`): candidates match at least `lexicalCoverageFloor` of the
 * query's units (`ftsUnits`) and rank by the number of distinct units they match, then bm25,
 * then id, so an all-units match ranks above any partial one. Format 2 ranks
 * `bm25(chunk_fts, 1.0, FTS_CONTEXT_WEIGHT)` (body, then the weighted structural context column);
 * a format 1 file has no context column and keeps the plain `bm25(chunk_fts)` — the stored format
 * branches the arm, never the reader's own format constant. Both passes run per
 * 262,144-row slice (`rowid BETWEEN`); bm25 statistics are table-global, so merging the slices'
 * winners by (coverage, bm25, id) and cutting to `limit` is exact up to ties. The reserved
 * guide-only pass is restricted to `temp.eligible_guide` even on the unfiltered lane (see
 * `vectorArm`).
 */
export function ftsArm(
  db: SqliteDatabase,
  meta: IndexFileMeta,
  text: string,
  eligibility: Eligibility,
  ctl: TaskControl,
  limit = HYBRID_CANDIDATES_PER_ARM,
  sliceRows = FTS_SLICE_ROWS,
  hybrid = false,
  /** Reserved guide-only run depth (0 ⇒ off). Requires `temp.eligible_guide` in scope. */
  guideLimit = 0,
): ArmHit[] {
  const units = ftsUnits(text);
  if (units.length === 0) return [];
  const floor = lexicalCoverageFloor(units.length, hybrid);
  const slices = sliceBounds(meta.chunkCount, sliceRows);
  // Coverage: one posting scan per unit (per slice) counts, in a request-scoped temp table, the
  // distinct units each chunk matches; every unit of the query takes part (no compound-select or
  // parameter limit applies). A single unit needs none (every match covers it).
  const counted = units.length > 1;
  if (counted) {
    db.exec(
      "CREATE TEMP TABLE IF NOT EXISTS fts_coverage(id INTEGER PRIMARY KEY, n INTEGER NOT NULL)",
    );
    db.prepare("DELETE FROM temp.fts_coverage WHERE id IS NOT NULL").run();
    const count = db.prepare(
      `INSERT INTO temp.fts_coverage(id, n) SELECT rowid, 1 FROM chunk_fts
      WHERE chunk_fts MATCH ? AND chunk_fts.rowid BETWEEN ? AND ?
      ON CONFLICT(id) DO UPDATE SET n = n + 1`,
    );
    for (const unit of units)
      for (const [first, last] of slices) {
        ctl.check();
        count.run(unit, first, last);
      }
  }
  // `+rowid`: MATCH drives the scan and eligibility is a membership test. Without it the planner
  // drives from temp.eligible and runs one FTS lookup per eligible id (≈1000× slower).
  // IDs have (path,chunk_index) order in v1 files. Rank before joining chunks so a common
  // term reads metadata only for the bounded winners, not every matching chunk's text page.
  // Format 2 ranks bm25(text, context) with the shared fixture weight; format 1 files have no
  // context column and keep the plain one-column bm25 (never served as a newer format).
  const contextWeighted = meta.format >= 2;
  if (
    contextWeighted &&
    !db.prepare("SELECT 1 FROM pragma_table_xinfo('chunk_fts') WHERE name='context'").get()
  )
    throw unavailable();
  const statement = (table: string | null) =>
    db.prepare(
      `WITH ranked AS MATERIALIZED (
      SELECT chunk_fts.rowid AS id, ${contextWeighted ? `bm25(chunk_fts, 1.0, ${FTS_CONTEXT_WEIGHT})` : "bm25(chunk_fts)"} AS score, ${counted ? "v.n" : "1"} AS coverage
      FROM chunk_fts${counted ? " JOIN temp.fts_coverage v ON v.id = chunk_fts.rowid" : ""}
      WHERE chunk_fts MATCH ? AND chunk_fts.rowid BETWEEN ? AND ?${counted ? " AND v.n >= ?" : ""}${table ? ` AND +chunk_fts.rowid IN (SELECT id FROM ${table})` : ""}
      ORDER BY coverage DESC, score, chunk_fts.rowid LIMIT ?
      )
      SELECT c.id AS id, c.path AS path, c.chunk_index AS chunkIndex, r.score AS score, r.coverage AS coverage
      FROM ranked r JOIN chunks c ON c.id = r.id ORDER BY r.coverage DESC, r.score, r.id`,
    );
  const query = ftsMatch(units);
  // Membership table per run: the reserved guide pass is always restricted to
  // `temp.eligible_guide` (even on the unfiltered lane); the general pass consults
  // `temp.eligible` only when an eligibility temp table actually exists.
  const run = (table: string | null, depth: number): ArmHit[] => {
    const merged: Array<Scored & { coverage: number }> = [];
    const prepared = statement(table);
    for (const [first, last] of slices) {
      ctl.check();
      const args = counted ? [query, first, last, floor, depth] : [query, first, last, depth];
      merged.push(...(prepared.all(...args) as Array<Scored & { coverage: number }>));
    }
    ctl.check();
    return merged
      .sort((a, b) => b.coverage - a.coverage || byScoreThenId(a, b))
      .slice(0, depth)
      .map(({ id, path, chunkIndex, score }) => ({ id, path, chunkIndex, score }));
  };
  const hits = run(eligibility.filtered ? "temp.eligible" : null, limit);
  if (guideLimit <= 0) return hits;
  return withGuideEligible(db, eligibility, () => run("temp.eligible_guide", guideLimit)).concat(
    hits,
  );
}

type ChunkRow = {
  id: number;
  path: string;
  chunkIndex: number;
  startToken: number;
  endToken: number;
  startByte: number;
  endByte: number;
  snippet: string;
  documentId: string | null;
  blobSha: string;
  contentHash: string;
  source: string;
  metadata: string;
};

type StoredSource = {
  commitSha?: unknown;
  documentCitations?: unknown;
  assetRefs?: unknown;
};

/** Stored document metadata fields the citation projection reads (all optional, redacted). */
type DocumentMeta = { kind?: unknown; displayTitle?: unknown; headings?: unknown };

/**
 * Section breadcrumb of a chunk: the stored body headings whose byte offset is <= the chunk's
 * start (the last one at each distinct level, deepest first, at most 3 levels), from the
 * document's redacted metadata. A heading inside a fenced code block is never stored, and the
 * values are already redacted at write time. Legacy documents without headings get an empty list.
 */
function sectionOf(metaJson: string, startByte: number): string[] {
  let headings: unknown;
  try {
    headings = (JSON.parse(metaJson) as DocumentMeta).headings;
  } catch {
    return [];
  }
  return sectionBreadcrumb(headings, startByte);
}

function citationRow(
  meta: IndexFileMeta,
  chunk: ChunkRow,
  row: IndexedRow | null,
): IndexCitationRow {
  const source = decodeJson<StoredSource>(chunk.source);
  if (source.commitSha !== meta.commitSha) throw unavailable();
  let documentMeta: DocumentMeta = {};
  try {
    documentMeta = JSON.parse(chunk.metadata) as DocumentMeta;
  } catch {
    documentMeta = {};
  }
  const kind =
    documentMeta.kind === "guide" || documentMeta.kind === "code" ? documentMeta.kind : null;
  const displayTitle =
    typeof documentMeta.displayTitle === "string" && documentMeta.displayTitle.length > 0
      ? documentMeta.displayTitle
      : null;
  return {
    id: chunk.id,
    path: chunk.path,
    chunkIndex: chunk.chunkIndex,
    documentId: chunk.documentId,
    commitSha: meta.commitSha,
    blobSha: chunk.blobSha,
    contentHash: chunk.contentHash,
    span: row?.span ?? {
      startToken: chunk.startToken,
      endToken: chunk.endToken,
      startByte: chunk.startByte,
      endByte: chunk.endByte,
    },
    snippet: row?.snippet ?? chunk.snippet,
    documentCitations: source.documentCitations,
    assetRefs: source.assetRefs,
    rowIndex: row?.rowIndex ?? -1,
    matchedRow: row?.values ?? null,
    kind,
    displayTitle,
    section: sectionOf(chunk.metadata, chunk.startByte),
  };
}

const CHUNK_SELECT = `SELECT c.id AS id, c.path AS path, c.chunk_index AS chunkIndex, c.start_token AS startToken,
  c.end_token AS endToken, c.start_byte AS startByte, c.end_byte AS endByte, c.snippet AS snippet,
  d.document_id AS documentId, d.blob_sha AS blobSha, d.content_hash AS contentHash, d.source_json AS source,
  d.metadata_json AS metadata
  FROM chunks c JOIN documents d ON d.path = c.path`;

/**
 * Citation rows of `ids` (CLI `citation::project` port). With row filters each chunk carries
 * its first linked matched row (lowest row index).
 */
export function projectChunks(
  db: SqliteDatabase,
  meta: IndexFileMeta,
  ids: readonly number[],
  eligibility: Eligibility,
  ctl: TaskControl,
): IndexCitationRow[] {
  if (ids.length === 0) return [];
  ctl.check();
  const chunks = db
    .prepare(`${CHUNK_SELECT} WHERE c.id IN (SELECT value FROM json_each(?)) ORDER BY c.id`)
    .all(JSON.stringify(ids)) as ChunkRow[];
  const matched = eligibility.rowFiltered
    ? db.prepare(
        "SELECT m.raw AS raw FROM temp.row_links l JOIN temp.matched_rows m ON m.path = l.path AND m.row_index = l.row_index WHERE l.chunk_id = ? ORDER BY l.row_index LIMIT 1",
      )
    : null;
  return chunks.map((chunk) => {
    const raw = matched ? (matched.get(chunk.id) as { raw: unknown } | undefined)?.raw : null;
    if (matched && raw === undefined) throw unavailable();
    return citationRow(meta, chunk, raw ? decodeJson<IndexedRow>(raw) : null);
  });
}

export type HybridTaskInput = EligibilityInput & {
  /** Already prepared (redacted) query text. */
  text: string;
  /** Raw query embedding; null ⇒ lexical-only. */
  vector: number[] | null;
  /** Exact basename/path query: injects the first chunk of the exact path, skips reserved slots. */
  exactPath: string | null;
  /** Optional kind filter ("guide" | "code"); null ⇒ no kind filter. */
  kindFilter: "guide" | "code" | null;
  /** Reserved guide-arm depth (0 or identifier query ⇒ off). */
  guideReserved: number;
};

export type HybridTaskResult = {
  vector: ArmHit[];
  fts: ArmHit[];
  /** Citation rows of every candidate in either arm (fusion runs on the main thread). */
  rows: IndexCitationRow[];
  /** Page kinds of every document ("" = unknown/legacy); page fusion + suppression inputs. */
  pageKinds: Record<string, string>;
  /** First chunk id per exact-path hit (deterministic basename/path lookup), when matched. */
  exactChunks: Array<{ path: string; chunkIndex: number }>;
  /** Full chunk text keyed by `${chunkIndex}\0${path}` for candidate chunks (near-duplicate suppression). */
  chunkTexts?: Record<string, string>;
};

export function readHybridTask(
  handle: IndexHandle,
  input: HybridTaskInput,
  ctl: TaskControl,
): HybridTaskResult {
  return runTask(handle, (db) => {
    const eligibility = prepareEligible(db, input, ctl);
    if (eligibility.filtered && eligibility.chunks === 0)
      return { vector: [], fts: [], rows: [], pageKinds: {}, exactChunks: [], chunkTexts: {} };
    // Reserved guide slots: off for identifier/symbol/exact queries, code kind filters, and
    // chunk-level (pathPrefix/documentId) searches — matching Rust `search.rs`.
    const guideReserved =
      isIdentifierQuery(input.text) ||
      input.exactPath != null ||
      input.kindFilter === "code" ||
      input.pathPrefix !== null ||
      input.documentId !== null
        ? 0
        : (input.guideReserved ?? 0);
    const vector = input.vector
      ? vectorArm(
          db,
          handle.meta,
          input.vector,
          eligibility,
          ctl,
          HYBRID_CANDIDATES_PER_ARM,
          SLICE_ROWS,
          guideReserved,
        )
      : [];
    const fts = ftsArm(
      db,
      handle.meta,
      input.text,
      eligibility,
      ctl,
      HYBRID_CANDIDATES_PER_ARM,
      FTS_SLICE_ROWS,
      input.vector !== null,
      guideReserved,
    );
    // Deterministic exact basename/path hit: matches exact path, `<path>.md`, or a nested
    // basename (`%/<path>` / `%/<path>.md`) with deterministic tie-breaking (exact full path
    // first, then shortest path, then lexicographical path, then lowest chunk_index). Gated on
    // `!eligibility.filtered` so ANY active filter (kind, pathPrefix, documentId, type, title,
    // tags, timestamp, structured rows) prevents an excluded document from ever being injected.
    let exactChunks: Array<{ path: string; chunkIndex: number }> = [];
    let exactHitId: number | null = null;
    if (input.exactPath != null && !eligibility.filtered) {
      const normalized = input.exactPath.replaceAll("\\", "/");
      const hit = db
        .prepare(
          `SELECT c.id AS id, c.path AS path, c.chunk_index AS chunkIndex
           FROM chunks c JOIN documents d ON d.path = c.path
           WHERE (
             c.path = @p
             OR c.path = @p || '.md'
             OR substr(c.path, -(length(@p) + 1)) = '/' || @p
             OR substr(c.path, -(length(@p) + 4)) = '/' || @p || '.md'
           )
           ORDER BY
             CASE
               WHEN c.path = @p THEN 0
               WHEN c.path = @p || '.md' THEN 1
               WHEN substr(c.path, -(length(@p) + 1)) = '/' || @p THEN 2
               ELSE 3
             END,
             length(c.path),
             c.path,
             c.chunk_index
           LIMIT 1`,
        )
        .get({ p: normalized }) as { id: number; path: string; chunkIndex: number } | undefined;
      if (hit) {
        exactChunks = [{ path: hit.path, chunkIndex: hit.chunkIndex }];
        exactHitId = hit.id;
      }
    }
    const ids = [...new Set([...vector, ...fts].map((hit) => hit.id))];
    if (exactHitId !== null && !ids.includes(exactHitId)) ids.push(exactHitId);
    const rows = projectChunks(db, handle.meta, ids, eligibility, ctl);
    const chunkTexts: Record<string, string> = {};
    if (ids.length > 0) {
      ctl.check();
      const textRows = db
        .prepare(
          "SELECT path, chunk_index AS chunkIndex, text FROM chunks WHERE id IN (SELECT value FROM json_each(?))",
        )
        .all(JSON.stringify(ids)) as Array<{ path: string; chunkIndex: number; text: string }>;
      for (const row of textRows) chunkTexts[`${row.chunkIndex}\0${row.path}`] = row.text;
    }
    return {
      vector,
      fts,
      rows,
      pageKinds: Object.fromEntries(eligibility.pageKindByPath),
      exactChunks,
      chunkTexts,
    };
  });
}

export type QuerylessTaskInput = EligibilityInput & {
  after: { path: string; rowIndex: number } | null;
  /** Rows to return (callers pass page size + 1). */
  limit: number;
};

/**
 * Queryless structured page: matched rows in (path bytes, row index) order after the keyset,
 * each with its first intersecting chunk; metadata-only matches use row index -1.
 */
export function readQuerylessTask(
  handle: IndexHandle,
  input: QuerylessTaskInput,
  ctl: TaskControl,
): IndexCitationRow[] {
  return runTask(handle, (db) => {
    prepareEligible(db, { ...input, always: true }, ctl);
    ctl.check();
    // Primary-key order (path bytes, row index) from the keyset; LIMIT bounds the scan.
    const pageSelect =
      "SELECT path, row_index AS rowIndex, raw, first_chunk AS chunkId FROM temp.matched_rows";
    const firstPage = db.prepare(`${pageSelect} ORDER BY path, row_index LIMIT @limit`);
    const nextPage = db.prepare(
      `${pageSelect} WHERE (path,row_index) > (@path,@rowIndex) ORDER BY path, row_index LIMIT @limit`,
    );
    const page = (
      input.after === null
        ? firstPage.all({ limit: input.limit })
        : nextPage.all({ ...input.after, limit: input.limit })
    ) as Array<{ path: string; rowIndex: number; raw: string | null; chunkId: number }>;
    const chunk = db.prepare(`${CHUNK_SELECT} WHERE c.id = ?`);
    return page.map((entry) => {
      ctl.check();
      const row = chunk.get(entry.chunkId) as ChunkRow | undefined;
      if (!row) throw unavailable();
      return citationRow(
        handle.meta,
        row,
        entry.rowIndex >= 0 ? decodeJson<IndexedRow>(entry.raw) : null,
      );
    });
  });
}

/**
 * Startup self-check on a known file: sqlite-vec version, one FTS5 query, one hamming query, a
 * refused main-database write and a temp table inside `runTask`. Throws on any failure.
 */
export function probeIndexHandle(handle: IndexHandle, ftsTerm: string): void {
  const { db } = handle;
  const version = (db.prepare("SELECT vec_version() AS v").get() as { v: unknown }).v;
  if (version !== VEC_VERSION) throw new Error("sqlite-vec version mismatch");
  const fts = db
    .prepare("SELECT count(*) AS n FROM chunk_fts WHERE chunk_fts MATCH ?")
    .get(ftsQuery(ftsTerm)) as { n: number };
  if (fts.n < 1) throw new Error("FTS5 probe found nothing");
  const hamming = db
    .prepare("SELECT min(vec_distance_hamming(vec_bit(b), vec_bit(b))) AS d FROM chunk_bits")
    .get() as { d: unknown };
  if (hamming.d !== 0) throw new Error("hamming probe failed");
  let refused = false;
  try {
    db.exec("CREATE TABLE main.probe_write(x)");
  } catch (error) {
    refused = sqliteCode(error) === "SQLITE_READONLY";
  }
  if (!refused) throw new Error("index handle accepted a write");
  runTask(handle, (tx) => {
    tx.exec("CREATE TEMP TABLE probe_temp(x INTEGER)");
    tx.prepare("INSERT INTO temp.probe_temp VALUES(1)").run();
  });
  if ((db.prepare("SELECT count(*) AS n FROM temp.sqlite_master").get() as { n: number }).n !== 0)
    throw new Error("temp state outlived its task");
}
