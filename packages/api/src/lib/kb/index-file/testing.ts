/** Test support: deterministic index files built through the real writer. Never imported by app code. */

import { closeSync, mkdirSync, openSync, unlinkSync } from "node:fs";
import { dirname } from "node:path";
import { CHUNK_OVERLAP, CHUNK_WORDS, sourceTokens } from "../chunk";
import retrieval from "../fixtures/retrieval-quality.json" with { type: "json" };
import { fusePageReciprocalRanks, fuseReciprocalRanks, suppressNearDuplicates } from "../rrf";
import { kindOfBody } from "../structured";
import {
  calibrationIds,
  chunkTextHash,
  EMPTY_INDEX_INT8_SCALE,
  float32Bytes,
  generationFilePath,
  type IndexedRow,
  type IndexQuantization,
  indexPragmas,
  int8Bytes,
  int8Scale,
  isIdentifierQuery,
  pad8,
  quantizeInt8,
  renderIndexDdl,
  renderLegacyFormat1Ddl,
  sliceOf,
  unitVector,
} from "./format";
import { configureIndexReader, createIndexReaderPool, type IndexReaderPool } from "./pool";
import {
  closeIndexHandle,
  type ExpectedIndexMeta,
  NO_STOP,
  openIndexReadOnly,
  readHybridTask,
} from "./reader";
import { loadSqlite, loadVec } from "./sqlite";
import { openIndexWriter, publishIndexFile } from "./writer";

export { attemptTempPath, generationFilePath, unitVector } from "./format";
export { loadSqlite } from "./sqlite";

export const TEST_KB_ID = "kbtestkbtestkbtestkbtest";
export const TEST_GENERATION_ID = "gentestgentestgentestgen";
export const TEST_COMMIT = "a".repeat(40);
export const TEST_FINGERPRINT = "fp-test";

export type TestDocument = {
  path: string;
  chunks: string[];
  documentId?: string | null;
  /** Defaults to INDEXED with chunks, EMPTY without. */
  state?: "INDEXED" | "EMPTY" | "SKIPPED_REDACTED" | "SKIPPED_ERROR";
  metadata?: Record<string, unknown>;
  rows?: IndexedRow[];
  /** Byte spans per chunk (defaults to consecutive 10-byte windows). */
  spans?: Array<{ startByte: number; endByte: number }>;
};

/** Deterministic pseudo-random raw vector for chunk `id` (xorshift; not unit length). */
export function testVector(id: number, dims: number): number[] {
  let state = (id * 2654435761) >>> 0 || 1;
  const out: number[] = [];
  for (let i = 0; i < dims; i++) {
    state ^= state << 13;
    state >>>= 0;
    state ^= state >>> 17;
    state ^= state << 5;
    state >>>= 0;
    out.push((state / 0xffffffff) * 2 - 1);
  }
  return out;
}

export type BuiltIndex = { path: string; expected: ExpectedIndexMeta; int8Scale: number | null };

export async function buildTestIndex(options: {
  indexDir: string;
  documents: TestDocument[];
  quantization?: IndexQuantization;
  dimensions?: number;
  kbId?: string;
  generationId?: string;
  attempt?: number;
  vectorFor?: (id: number, dims: number) => number[];
  vectorBatch?: number;
  /** Generation row identity the file must match (defaults: TEST_COMMIT, TEST_FINGERPRINT). */
  commitSha?: string;
  fingerprint?: string;
  /** A lexical-only (FTS5) file: no profile, no vectors. */
  lexical?: boolean;
}): Promise<BuiltIndex> {
  const quantization = options.quantization ?? "binary_int8_rescore";
  const dimensions = options.dimensions ?? 8;
  const kbId = options.kbId ?? TEST_KB_ID;
  const generationId = options.generationId ?? TEST_GENERATION_ID;
  const vectorFor = options.vectorFor ?? testVector;
  const commitSha = options.commitSha ?? TEST_COMMIT;
  const fingerprint = options.fingerprint ?? TEST_FINGERPRINT;
  const lexical = options.lexical === true;
  const writer = openIndexWriter({
    indexDir: options.indexDir,
    kbId,
    generationId,
    attempt: options.attempt ?? 1,
    commitSha,
    ...(lexical ? { lexical: true as const } : { fingerprint, quantization, dimensions }),
  });
  try {
    for (const document of options.documents) {
      writer.appendDocument(
        {
          path: document.path,
          blobSha: "b".repeat(40),
          contentHash: `sha256:${"c".repeat(64)}`,
          documentId: document.documentId ?? null,
          state: document.state ?? (document.chunks.length > 0 ? "INDEXED" : "EMPTY"),
          originalWindowCount: document.chunks.length,
          source: {
            commitSha,
            blobSha: "b".repeat(40),
            contentHash: `sha256:${"c".repeat(64)}`,
            documentId: document.documentId ?? null,
            documentCitations: [],
            assetRefs: [],
          },
          metadata: document.metadata ?? {
            type: null,
            title: null,
            titleFolded: null,
            tags: [],
            timestamp: "2026-01-01T00:00:00Z",
          },
          rows: document.rows ?? [],
        },
        document.chunks.map((text, chunkIndex) => {
          const span = document.spans?.[chunkIndex] ?? {
            startByte: chunkIndex * 10,
            endByte: chunkIndex * 10 + 10,
          };
          return {
            chunkIndex,
            span: { startToken: chunkIndex, endToken: chunkIndex + 1, ...span },
            text,
            snippet: text.slice(0, 40),
          };
        }),
      );
    }
    const chunkCount = options.documents.reduce((n, d) => n + d.chunks.length, 0);
    let scale: number | null = null;
    if (chunkCount > 0 && !lexical) {
      scale = int8Scale(
        calibrationIds(chunkCount).map((id) => unitVector(vectorFor(id, dimensions), dimensions)),
      );
      writer.setInt8Scale(scale);
    }
    const batch = options.vectorBatch ?? 4096;
    for (let first = 1; !lexical && first <= chunkCount; first += batch) {
      const entries = [];
      for (let id = first; id < Math.min(chunkCount + 1, first + batch); id++)
        entries.push({ id, vector: vectorFor(id, dimensions) });
      writer.appendVectors(entries);
    }
    const finalized = writer.finalize();
    const path = generationFilePath(options.indexDir, kbId, generationId);
    await publishIndexFile(finalized.tempPath, path);
    return {
      path,
      int8Scale: scale,
      expected: {
        generationId,
        kbId,
        commitSha,
        fingerprint: lexical ? null : fingerprint,
        dimensions: lexical ? null : dimensions,
        chunkCount: finalized.chunkCount,
        documentCount: finalized.documentCount,
      },
    };
  } catch (error) {
    writer.abort();
    throw error;
  }
}

/**
 * Starts and registers a real reader pool over `indexDir` (thread entry from source under tsx),
 * as the server's `kb-runtime.ts` does. Integration suites stop it in `afterAll`.
 */
export async function startTestIndexReader(
  indexDir: string,
  options: { checkDelayMs?: number } = {},
): Promise<IndexReaderPool> {
  const pool = createIndexReaderPool({
    entry: new URL("./reader-thread.ts", import.meta.url),
    execArgv: ["--import", "tsx"],
    indexDir,
    ...(options.checkDelayMs ? { testHooks: { checkDelayMs: options.checkDelayMs } } : {}),
  });
  await pool.start();
  configureIndexReader(pool);
  return pool;
}

export type IndexFileContents = {
  meta: Record<string, unknown>;
  documents: Array<{ path: string; state: string; source: Record<string, unknown> }>;
  chunks: Array<{
    id: number;
    path: string;
    chunkIndex: number;
    startToken: number;
    endToken: number;
    startByte: number;
    endByte: number;
    text: string;
    snippet: string;
  }>;
  vectors: number;
  journalMode: string;
};

/** Reads a published (or temp) index file read-only, for assertions. */
export function readIndexFile(path: string): IndexFileContents {
  const Database = loadSqlite();
  const db = new Database(path, { readonly: true, fileMustExist: true });
  try {
    loadVec(db);
    const meta = db.prepare("SELECT * FROM meta").get() as Record<string, unknown>;
    const documents = (
      db
        .prepare("SELECT path, state, source_json AS source FROM documents ORDER BY path")
        .all() as Array<{
        path: string;
        state: string;
        source: string;
      }>
    ).map((row) => ({ ...row, source: JSON.parse(row.source) as Record<string, unknown> }));
    const chunks = db
      .prepare(
        "SELECT id, path, chunk_index AS chunkIndex, start_token AS startToken, end_token AS endToken, start_byte AS startByte, end_byte AS endByte, text, snippet FROM chunks ORDER BY id",
      )
      .all() as IndexFileContents["chunks"];
    const quantization = meta.quantization;
    const table = quantization === "binary_int8_rescore" ? "chunk_int8" : "chunk_vec";
    const vectors = (db.prepare(`SELECT count(*) AS n FROM ${table}`).get() as { n: number }).n;
    const journalMode = String(db.pragma("journal_mode", { simple: true }));
    return { meta, documents, chunks, vectors, journalMode };
  } finally {
    db.close();
  }
}

/** Stored vector bytes of one chunk (int8 values, plus bit bytes hex for binary files). */
export function readStoredVector(
  path: string,
  id: number,
): { int8: number[]; bitsHex: string | null } {
  const Database = loadSqlite();
  const db = new Database(path, { readonly: true, fileMustExist: true });
  try {
    loadVec(db);
    const { quantization } = db.prepare("SELECT quantization FROM meta").get() as {
      quantization: IndexQuantization;
    };
    const int8 = (
      db
        .prepare(
          quantization === "int8"
            ? "SELECT embedding AS e FROM chunk_vec WHERE rowid = ?"
            : "SELECT e FROM chunk_int8 WHERE id = ?",
        )
        .get(id) as { e: Buffer }
    ).e;
    const bits =
      quantization === "binary_int8_rescore"
        ? (db.prepare("SELECT b FROM chunk_bits WHERE id = ?").get(id) as { b: Buffer }).b
        : null;
    return {
      int8: [...new Int8Array(int8.buffer, int8.byteOffset, int8.length)],
      bitsHex: bits?.toString("hex") ?? null,
    };
  } finally {
    db.close();
  }
}

/** Shared retrieval-quality corpus (`fixtures/retrieval-quality.json`, CLI twin `tests/support/retrieval.rs`). */
export const retrievalCorpus = retrieval;
export type RetrievalScore = {
  semanticHit1: number;
  semanticHit3: number;
  keywordHit1: number;
  misses: string[];
};
const retrievalPaths = () => Object.keys(retrieval.documents).sort();

/**
 * The additive multi-chunk section of the shared corpus (CLI twin
 * `tests/support/retrieval.rs`): real multi-chunk documents with a frozen
 * per-chunk vector ranking per query.
 */
export const multiChunkCorpus = retrieval.multiChunk as {
  documents: Record<string, string>;
  /** Real write-time page metadata per document (displayTitle/title, headings). */
  metadata: Record<string, { displayTitle?: string; title?: string; headings: unknown }>;
  chunkRanking: Record<string, string[]>;
  queries: Array<{ query: string; accept: string[] }>;
  exactCode: Array<{ query: string; target: string }>;
  /** Format 2 lexical cases: stemming, Spanish, title/heading and path-only matches. */
  contextQueries: Array<{ query: string; target: string }>;
  expectedOrder: Record<string, string[]>;
  description: string;
};

/** The corpus pages a recorded per-chunk ranking covers (drift check in `scoreRetrievalMulti`). */
const multiChunkRankedPaths = (): ReadonlySet<string> => {
  const ranked = new Set<string>();
  for (const ranking of Object.values(multiChunkCorpus.chunkRanking))
    for (const key of ranking) ranked.add(key.slice(0, key.lastIndexOf("#")));
  return ranked;
};

const multiChunkPaths = () => Object.keys(multiChunkCorpus.documents).sort();

/**
 * The real chunker's 400-word windows with an 80-word step over whitespace
 * tokens (CLI `chunk_body`): the fixture documents are token-aligned to it,
 * so the replay embedder can map a stored chunk text back to its
 * `path#chunkIndex` ranking key without an index-format change.
 */
export function multiChunkWindows(text: string): string[] {
  const tokens = text.split(/\s+/).filter((token) => token.length > 0);
  const windows: string[] = [];
  for (let start = 0; ; start += CHUNK_WORDS - CHUNK_OVERLAP) {
    const end = Math.min(start + CHUNK_WORDS, tokens.length);
    windows.push(tokens.slice(start, end).join(" "));
    if (end === tokens.length) return windows;
  }
}

/**
 * Source byte spans of the same windows, derived from the production
 * tokenizer (`sourceTokens`, as `chunkBody` does): a window's span runs from
 * its first token's start byte to its last token's end byte. Never search
 * the source for the window text — windows are whitespace-normalized, so a
 * verbatim `indexOf` misses across newlines and yields bogus spans.
 */
export function multiChunkSpans(text: string): Array<{ startByte: number; endByte: number }> {
  const tokens = sourceTokens(text);
  if (tokens.length === 0) return [{ startByte: 0, endByte: 0 }];
  const spans: Array<{ startByte: number; endByte: number }> = [];
  for (let start = 0; ; start += CHUNK_WORDS - CHUNK_OVERLAP) {
    const end = Math.min(start + CHUNK_WORDS, tokens.length);
    spans.push({ startByte: tokens[start]!.startByte, endByte: tokens[end - 1]!.endByte });
    if (end === tokens.length) return spans;
  }
}

/** Maps `path#chunkIndex` to the one-hot weight the recorded rank gives it. */
function multiChunkWeights(): Record<string, Map<string, number>> {
  const pages = multiChunkPaths().length;
  const weights: Record<string, Map<string, number>> = {};
  for (const [query, ranking] of Object.entries(multiChunkCorpus.chunkRanking)) {
    const map = new Map<string, number>();
    ranking.forEach((key, rank) => {
      map.set(key, pages - rank);
    });
    weights[query] = map;
  }
  return weights;
}

/** One-hot chunk vector: with `replayMultiChunkQueryVector`, cosine order is the recorded order. */
export function replayMultiChunkChunkVector(key: string): number[] {
  const at = key.indexOf("#");
  if (at < 0) throw new Error(`not a chunk key: ${key}`);
  const keyPath = key.slice(0, at);
  const keyIndex = Number(key.slice(at + 1));
  // A chunk no recorded ranking covers (the analog guide's windows — its
  // queries are lexical context cases) still needs a unit vector: one-hot at
  // its own position, orthogonal to every recorded chunk's vector, so it can
  // never rank in the vector arm of a recorded query.
  return multiChunkPaths().flatMap((path) => {
    const chunks = multiChunkWindows(multiChunkCorpus.documents[path]!).length;
    return Array.from({ length: chunks }, (_, chunkIndex) =>
      path === keyPath && chunkIndex === keyIndex ? 1 : 0,
    );
  });
}

/** Query vector weighted by the recorded per-chunk rank (see `replayMultiChunkChunkVector`). */
export function replayMultiChunkQueryVector(query: string): number[] {
  const weights = multiChunkWeights();
  const ranking = weights[query];
  if (!ranking) throw new Error(`no recorded multi-chunk ranking: ${query}`);
  return multiChunkPaths().flatMap((path) => {
    const chunks = multiChunkWindows(multiChunkCorpus.documents[path]!).length;
    return Array.from(
      { length: chunks },
      (_, chunkIndex) => ranking.get(`${path}#${chunkIndex}`) ?? 0,
    );
  });
}

/** Multi-chunk counters; `orderMismatches` is empty only for a green lane. */
export type MultiChunkScore = {
  /** Guide queries with an accepted guide page inside the top 3. */
  guideTop3: number;
  /** Exact code queries ranking their code page first (hybrid AND lexical). */
  exactHit1: number;
  /** Format 2 context queries (stemming/Spanish/title/path) ranking their page first. */
  contextHit1: number;
  /** Guide queries with at most one hit per page in the default top 10. */
  uniquePages: number;
  /** Human-readable order diffs against `expectedOrder`. */
  orderMismatches: string[];
};

export type MultiChunkVectors = {
  dimensions: number;
  /** Quantization of the vector file the hybrid case fuses (default binary_int8_rescore). */
  quantization?: IndexQuantization;
  chunk: (path: string, text: string) => Promise<number[]>;
  query: (query: string) => Promise<number[]>;
};

/**
 * Builds the multi-chunk corpus through the real writer and runs every
 * query through the real hybrid read task and fusion. Same counters and
 * order checks as the Rust lane; red until the page-level ranking lands.
 */
export async function scoreRetrievalMulti(
  indexDir: string,
  vectors: MultiChunkVectors | null,
): Promise<MultiChunkScore> {
  const paths = multiChunkPaths();
  const texts = multiChunkCorpus.documents;
  const windows = new Map(paths.map((path) => [path, multiChunkWindows(texts[path]!)]));
  // The frozen per-chunk vector ranking covers the replayed corpus pages (the
  // analog guide contributes windows but no recorded ranking keys — its
  // queries are lexical context cases, never embedded).
  const ranked = multiChunkRankedPaths();
  const replayed = paths
    .filter((path) => ranked.has(path))
    .reduce((n, path) => n + windows.get(path)!.length, 0);
  if (replayed !== Object.values(multiChunkCorpus.chunkRanking)[0]!.length)
    throw new Error(`chunker drift: replayed ${replayed} windows`);
  const stored: number[][] = [];
  if (vectors)
    for (const path of paths)
      for (const text of windows.get(path)!) stored.push(await vectors.chunk(path, text));
  const built = await buildTestIndex({
    indexDir,
    documents: paths.map((path) => ({
      path,
      chunks: windows.get(path)!,
      // Real write-time page metadata from the fixture, so the writer derives
      // the format 2 structural context (title + path tokens + section
      // breadcrumb) exactly as a real build does.
      metadata: {
        type: null,
        title: multiChunkCorpus.metadata[path]?.title ?? null,
        titleFolded: null,
        tags: [],
        timestamp: "2026-01-01T00:00:00Z",
        ...(multiChunkCorpus.metadata[path] ?? {}),
      },
      // Real source spans from the production tokenizer (see multiChunkSpans):
      // the corpus documents are the chunker's input, so a window's byte
      // span is its first-to-last token range in the source. Loud on drift
      // instead of writing the bogus spans a text search would produce.
      spans: multiChunkSpans(texts[path]!).map((span, chunkIndex, all) => {
        const total = Buffer.byteLength(texts[path]!);
        const prior = all[chunkIndex - 1];
        if (
          span.startByte < 0 ||
          span.endByte > total ||
          span.startByte >= span.endByte ||
          (prior !== undefined && span.startByte <= prior.startByte)
        )
          throw new Error(`invalid span ${JSON.stringify(span)} in ${path} chunk ${chunkIndex}`);
        return span;
      }),
    })),
    ...(vectors
      ? {
          dimensions: vectors.dimensions,
          ...(vectors.quantization ? { quantization: vectors.quantization } : {}),
          vectorFor: (id: number) => stored[id - 1]!,
        }
      : { lexical: true }),
  });
  const handle = openIndexReadOnly(indexDir, built.expected);
  const score: MultiChunkScore = {
    guideTop3: 0,
    exactHit1: 0,
    contextHit1: 0,
    uniquePages: 0,
    orderMismatches: [],
  };
  try {
    // Page kinds come from the same body-ratio fallback the writer stores (kindOfBody over the
    // fixture source), so the harness exercises the production metadata path.
    const kindByPath = new Map(
      paths.map((path) => [path, kindOfBody(texts[path]!) as "guide" | "code" | null]),
    );
    const textsByPath = new Map(paths.map((path) => [path, windows.get(path)!.join("\n")]));
    const fused = async (query: string, vector: number[] | null) => {
      const arms = readHybridTask(
        handle,
        {
          pathPrefix: null,
          documentId: null,
          filters: null,
          text: query,
          vector,
          exactPath: null,
          kindFilter: null,
          guideReserved: 0,
        },
        NO_STOP,
      );
      // The production page-level pipeline: fuse by page, then suppress near-duplicates, on the
      // full bounded candidate list. Identifier queries skip suppression (exact-code counter-test
      // lanes call the same fusion with identifier = true through their query text).
      const identifier = isIdentifierQuery(query);
      const pageFused = fusePageReciprocalRanks(
        vector ? [arms.vector, arms.fts] : [arms.fts],
        kindByPath,
        identifier,
      );
      return suppressNearDuplicates(pageFused, textsByPath, kindByPath, identifier);
    };
    const note = (label: string, order: string[]) =>
      score.orderMismatches.push(`${label}: ${order.slice(0, 6).join(" | ")}`);
    const uniqueInTop10 = (order: string[]) => {
      const collapsed = order.slice(0, 10).filter((p, at, list) => list[at - 1] !== p);
      return new Set(collapsed).size === collapsed.length;
    };
    for (const { query, accept } of multiChunkCorpus.queries) {
      const order = (await fused(query, vectors ? await vectors.query(query) : null)).map(
        (h) => h.path,
      );
      const expected = multiChunkCorpus.expectedOrder[query];
      if (expected && JSON.stringify(order) !== JSON.stringify(expected))
        note(`${query} (hybrid)`, order);
      if (order.slice(0, 3).some((path) => accept.includes(path))) score.guideTop3 += 1;
      if (uniqueInTop10(order)) score.uniquePages += 1;
    }
    for (const { query, target } of multiChunkCorpus.exactCode) {
      const lanes: Array<[string, number[] | null]> = vectors
        ? [
            ["hybrid", await vectors.query(query)],
            ["lexical", null],
          ]
        : [["lexical", null]];
      for (const [lane, vector] of lanes) {
        const order = (await fused(query, vector)).map((h) => h.path);
        if (order[0] !== target) note(`${query} (${lane}) first != ${target}`, order);
        else score.exactHit1 += 1;
        if (!uniqueInTop10(order)) note(`${query} (${lane}) duplicate page in top 10`, order);
      }
    }
    // Format 2 lexical cases (stemming, Spanish, title/heading and path-only
    // matches): the vector arm cannot rank a query it never embedded, so
    // these run in the lexical lane (their single FTS arm is the fusion) in
    // both lanes' harnesses.
    for (const { query, target } of multiChunkCorpus.contextQueries) {
      const order = (await fused(query, null)).map((h) => h.path);
      if (order[0] !== target) note(`${query} (context) first != ${target}`, order);
      else score.contextHit1 += 1;
      if (!uniqueInTop10(order)) note(`${query} (context) duplicate page in top 10`, order);
    }
  } finally {
    closeIndexHandle(handle);
  }
  return score;
}

/** One-hot document vector: with `replayQueryVector`, cosine order is the recorded order. */
export function replayDocumentVector(path: string): number[] {
  const paths = retrievalPaths();
  return paths.map((p) => (p === path ? 1 : 0));
}

/** Query vector weighted by the recorded Gemma vector rank (distinct after int8). */
export function replayQueryVector(query: string): number[] {
  const paths = retrievalPaths();
  const ranking = (retrieval.vectorRanking as Record<string, string[]>)[query];
  if (!ranking || ranking.length !== paths.length) throw new Error(`no recorded ranking: ${query}`);
  return paths.map((p) => paths.length - ranking.indexOf(p));
}

/**
 * Builds the corpus through the real writer (one chunk per note) and runs every query through
 * the real hybrid read task and fusion, scoring hit@1/hit@3. `vectors` null ⇒ a lexical-only file.
 */
export async function scoreRetrieval(
  indexDir: string,
  vectors: {
    dimensions: number;
    document: (path: string, text: string) => Promise<number[]>;
    query: (text: string) => Promise<number[]>;
  } | null,
): Promise<RetrievalScore> {
  const paths = retrievalPaths();
  const texts = retrieval.documents as Record<string, string>;
  const stored: number[][] = [];
  if (vectors) for (const path of paths) stored.push(await vectors.document(path, texts[path]!));
  const built = await buildTestIndex({
    indexDir,
    documents: paths.map((path) => ({
      path,
      chunks: [texts[path]!],
      spans: [{ startByte: 0, endByte: Buffer.byteLength(texts[path]!) }],
    })),
    ...(vectors
      ? { dimensions: vectors.dimensions, vectorFor: (id: number) => stored[id - 1]! }
      : { lexical: true }),
  });
  const handle = openIndexReadOnly(indexDir, built.expected);
  const score: RetrievalScore = { semanticHit1: 0, semanticHit3: 0, keywordHit1: 0, misses: [] };
  try {
    const sets = [
      ...retrieval.semantic.map((q) => ({ ...q, semantic: true })),
      ...retrieval.keyword.map((q) => ({ ...q, semantic: false })),
    ];
    for (const { query, target, semantic } of sets) {
      const vector = vectors ? await vectors.query(query) : null;
      const arms = readHybridTask(
        handle,
        {
          pathPrefix: null,
          documentId: null,
          filters: null,
          text: query,
          vector,
          exactPath: null,
          kindFilter: null,
          guideReserved: 0,
        },
        NO_STOP,
      );
      const got = fuseReciprocalRanks(vector ? [arms.vector, arms.fts] : [arms.fts])
        .slice(0, 10)
        .map((hit) => hit.path);
      const hit1 = got[0] === target;
      if (semantic) {
        score.semanticHit1 += Number(hit1);
        score.semanticHit3 += Number(got.slice(0, 3).includes(target));
      } else score.keywordHit1 += Number(hit1);
      if (!hit1) score.misses.push(`${query} -> ${JSON.stringify(got.slice(0, 3))}`);
    }
  } finally {
    closeIndexHandle(handle);
  }
  return score;
}

/**
 * Builds a real legacy format 1 index file (`meta.format = 1`, no `chunks.context` column,
 * unweighted one-column FTS5): the exact `legacyFormat1` fixture DDL through `loadSqlite`,
 * because the production writer only renders the current format. Chunk texts and hashes go
 * through the same `chunkTextHash` the writer hashes with, so a format 2 rebuild of the same
 * documents can prove its `chunk_hash` rows and stored vector bytes byte-identical. The result
 * mirrors the tail of `buildTestIndex` and opens through the normal readers, which branch it by
 * stored format.
 */
export function buildLegacyFormat1Index(options: {
  indexDir: string;
  kbId?: string;
  generationId?: string;
  commitSha?: string;
  fingerprint?: string;
  documents: Array<{
    path: string;
    state: "INDEXED" | "EMPTY" | "SKIPPED_REDACTED" | "SKIPPED_ERROR";
    chunks: Array<{ text: string; span: { startByte: number; endByte: number } }>;
    metadata: Record<string, unknown>;
    source: Record<string, unknown>;
  }>;
  quantization: IndexQuantization;
  dimensions: number;
  vectorFor: (id: number, dims: number) => number[];
  /** Explicit sentinel int8_scale override (for vector-reuse tests). */
  int8Scale?: number;
  /** Explicit raw stored vector bytes override (for byte-for-byte sentinel vector-reuse tests). */
  storedVectorFor?: (id: number, dims: number) => { int8: Buffer; bits: Buffer | null };
}): { path: string; int8Scale: number | null; expected: ExpectedIndexMeta } {
  const kbId = options.kbId ?? TEST_KB_ID;
  const generationId = options.generationId ?? TEST_GENERATION_ID;
  const commitSha = options.commitSha ?? TEST_COMMIT;
  const fingerprint = options.fingerprint ?? TEST_FINGERPRINT;
  const { quantization, dimensions } = options;
  const path = generationFilePath(options.indexDir, kbId, generationId);
  mkdirSync(dirname(path), { recursive: true });
  // An empty final file first (`wx`): the builder writes the final name directly (never a real
  // attempt's temp), so callers open it through the normal read path.
  closeSync(openSync(path, "wx", 0o600));
  const Database = loadSqlite();
  const db = new Database(path, { fileMustExist: true });
  try {
    loadVec(db);
    for (const pragma of indexPragmas()) db.exec(pragma);
    for (const sql of renderLegacyFormat1Ddl("hybrid")) db.exec(sql);
    // Vector tables are format-independent (same DDL in both formats, `{dims}` substituted).
    for (const sql of renderIndexDdl(quantization, dimensions))
      if (/chunk_vec|chunk_bits|chunk_int8/.test(sql)) db.exec(sql);
    const insertDocument = db.prepare("INSERT INTO documents VALUES(?,?,?,?,?,?,?,?,?)");
    const insertChunk = db.prepare("INSERT INTO chunks VALUES(?,?,?,?,?,?,?,?,?)");
    const insertFts = db.prepare("INSERT INTO chunk_fts(rowid, text) VALUES(?,?)");
    const insertHash = db.prepare("INSERT INTO chunk_hash(id, h) VALUES(?,?)");
    let chunkCount = 0;
    let documentCount = 0;
    for (const document of options.documents) {
      insertDocument.run(
        document.path,
        "b".repeat(40),
        `sha256:${"c".repeat(64)}`,
        null,
        document.state,
        document.chunks.length,
        JSON.stringify(document.source),
        JSON.stringify(document.metadata),
        JSON.stringify([]),
      );
      for (const [chunkIndex, chunk] of document.chunks.entries()) {
        const id = chunkCount + 1;
        insertChunk.run(
          id,
          document.path,
          chunkIndex,
          chunkIndex,
          chunkIndex + 1,
          chunk.span.startByte,
          chunk.span.endByte,
          chunk.text,
          chunk.text.slice(0, 40),
        );
        insertFts.run(id, chunk.text);
        insertHash.run(id, chunkTextHash(chunk.text));
        chunkCount += 1;
      }
      documentCount += 1;
    }
    const scale =
      options.int8Scale ??
      (chunkCount > 0
        ? int8Scale(
            calibrationIds(chunkCount).map((id) =>
              unitVector(options.vectorFor(id, dimensions), dimensions),
            ),
          )
        : null);
    if (quantization === "int8") {
      const insertVector = db.prepare(
        "INSERT INTO chunk_vec(rowid, slice, embedding) VALUES(?,?,vec_int8(?))",
      );
      for (let id = 1; id <= chunkCount; id++) {
        const bytes = options.storedVectorFor
          ? options.storedVectorFor(id, dimensions).int8
          : int8Bytes(
              quantizeInt8(unitVector(options.vectorFor(id, dimensions), dimensions), scale!),
            );
        insertVector.run(BigInt(id), BigInt(sliceOf(id)), bytes);
      }
    } else {
      const insertBits = db.prepare(
        "INSERT INTO chunk_bits(id, b) VALUES(?, vec_quantize_binary(vec_f32(?)))",
      );
      const insertRawBits = db.prepare("INSERT INTO chunk_bits(id, b) VALUES(?,?)");
      const insertInt8 = db.prepare("INSERT INTO chunk_int8(id, e) VALUES(?,?)");
      for (let id = 1; id <= chunkCount; id++) {
        if (options.storedVectorFor) {
          const stored = options.storedVectorFor(id, dimensions);
          if (!stored.bits) throw new Error("binary_int8_rescore storedVectorFor requires bits");
          insertRawBits.run(id, stored.bits);
          insertInt8.run(id, stored.int8);
        } else {
          const unit = unitVector(options.vectorFor(id, dimensions), dimensions);
          insertBits.run(id, float32Bytes(pad8(unit)));
          insertInt8.run(id, int8Bytes(quantizeInt8(unit, scale!)));
        }
      }
    }
    db.prepare(
      "INSERT INTO meta(format,generation_id,kb_id,commit_sha,fingerprint,dimensions,quantization,int8_scale,document_count,chunk_count,vec_version,host_snapshot) VALUES(1,?,?,?,?,?,?,?,?,?,?,?)",
    ).run(
      generationId,
      kbId,
      commitSha,
      fingerprint,
      dimensions,
      quantization,
      scale ?? EMPTY_INDEX_INT8_SCALE,
      documentCount,
      chunkCount,
      loadVec(db),
      "{}",
    );
    if (db.pragma("journal_mode", { simple: true }) !== "delete")
      throw new Error("journal mode is not delete");
    db.close();
    return {
      path,
      int8Scale: scale,
      expected: {
        generationId,
        kbId,
        commitSha,
        fingerprint,
        dimensions,
        chunkCount,
        documentCount,
      },
    };
  } catch (error) {
    db.close();
    try {
      unlinkSync(path);
    } catch {
      /* nothing to clean */
    }
    throw error;
  }
}
