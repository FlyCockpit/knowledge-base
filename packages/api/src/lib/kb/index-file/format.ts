/**
 * Shared SQLite index file format (server writer/reader; the CLI reads the same
 * fixture). Pure: no SQLite, no filesystem access beyond path construction.
 */
import { createHash } from "node:crypto";
import { join } from "node:path";
import { citationSnippet, type SourceSpan } from "../chunk";
import spec from "../fixtures/index-format.json" with { type: "json" };
import cases from "../fixtures/index-quantization-cases.json" with { type: "json" };
import stopwords from "../fixtures/stopwords.json" with { type: "json" };
import { KB_INDEX_RESCORE } from "../limits";
import { redactForEmbed } from "../redact-for-embed";
import { containsKnownCredentialPatterns } from "../sensitive-text";
import type { Scalar, StructuredRow } from "../structured";

/** The single format written by every writer; readers accept `READABLE_INDEX_FORMATS`. */
export const INDEX_FORMAT = spec.format;
/** The single format every reader accepts. */
export const READABLE_INDEX_FORMATS: readonly number[] = spec.readableFormats;
/**
 * A build inherits the active file's int8 scale and copies its stored vectors only when at
 * least this fraction of its chunks has an unchanged twin (same text hash) there.
 */
export const VECTOR_REUSE_MIN_FRACTION = spec.vectorReuse.minReusedFraction;

/** `chunk_hash.h`: SHA-256 of the chunk's stored text (the embedder input), CLI `chunk_hash`. */
export function chunkTextHash(text: string): Buffer {
  return createHash("sha256").update(text, "utf8").digest();
}
/**
 * bm25 weight of the `context` column relative to the body `text` column (format 2 only; format 1
 * files have no context column and rank with plain `bm25(chunk_fts)`). Consumed by the TS reader
 * and the Rust CLI from this one fixture value (`fts_context_weight`), so the two arms cannot drift.
 */
export const FTS_CONTEXT_WEIGHT = spec.ftsContextWeight;
export const VEC_VERSION = spec.vecVersion;
/** vec0 partition / hamming slice size: `slice = (id - 1) >> 16`. */
export const SLICE_ROWS = spec.sliceRows;
export const FTS_SLICE_ROWS = spec.ftsSliceRows;
const MAX_INDEX_DIMENSIONS = 2000;
/** Per-slice KNN depth for vec0 arms (merged, then cut to the arm budget). */
export const VEC0_SLICE_K = 128;
/** Calibration sample size target: stride = max(1, ceil(chunkCount / 4096)). */
const INT8_CALIBRATION_TARGET = 4096;
const INT8_CALIBRATION_QUANTILE = 0.999;
const UNIT_TOLERANCE = 1e-4;

export const INDEX_QUANTIZATIONS = ["int8", "binary_int8_rescore"] as const;
export type IndexQuantization = (typeof INDEX_QUANTIZATIONS)[number];

/** Generation and KB ids (cuid2-shaped). Only these ever become path components. */
const INDEX_ID = /^[a-z0-9]{24,32}$/;

function assertDimensions(dims: number): void {
  if (!Number.isSafeInteger(dims) || dims < 1 || dims > MAX_INDEX_DIMENSIONS)
    throw new Error("Invalid index dimensions");
}

export function isIndexQuantization(value: unknown): value is IndexQuantization {
  return (INDEX_QUANTIZATIONS as readonly unknown[]).includes(value);
}

export function bitDimensions(dims: number): number {
  assertDimensions(dims);
  return Math.ceil(dims / 8) * 8;
}

/** Every writer pragma, in order (page_size before the first table; never WAL). */
export function indexPragmas(): readonly string[] {
  return spec.pragmas;
}

/** DDL of one file, `{dims}`/`{bitDims}` substituted only from a validated integer. */
export function renderIndexDdl(quantization: IndexQuantization, dims: number): string[] {
  assertDimensions(dims);
  if (!isIndexQuantization(quantization)) throw new Error("Invalid index quantization");
  const bits = String(bitDimensions(dims));
  return [...spec.statements, ...spec.vectorStatements[quantization]].map((sql) =>
    sql.replaceAll("{dims}", String(dims)).replaceAll("{bitDims}", bits),
  );
}

/**
 * DDL of a lexical-only (FTS5) file: the shared documents/chunks/FTS tables, no vector
 * tables, and a `meta` whose profile columns (fingerprint, dimensions, quantization, int8
 * scale) must be null. Readers tell the two kinds apart by the expected generation row.
 */
export function renderLexicalIndexDdl(): string[] {
  return spec.statements.map((sql) =>
    sql.startsWith("CREATE TABLE meta(") ? spec.lexicalMetaStatement : sql,
  );
}

/**
 * The exact format 1 DDL, kept only so tests can build a real format 1 file and prove the
 * readers still branch it (and that a rebuild upgrades it). Never written by any writer.
 * `meta` picks the stored meta row's profile: `"hybrid"` (fingerprint/dimensions/quantization
 * set, the fixture's own `CHECK(format=1)` meta statement) or `"lexical"` (profile columns
 * null, the fixture's lexical meta statement).
 */
export function renderLegacyFormat1Ddl(meta: "hybrid" | "lexical" = "lexical"): string[] {
  const legacy = spec.legacyFormat1 as {
    statements: string[];
    lexicalMetaStatement: string;
  };
  const lexicalMeta = legacy.lexicalMetaStatement;
  return legacy.statements.map((sql) =>
    sql.startsWith("CREATE TABLE meta(") ? (meta === "lexical" ? lexicalMeta : sql) : sql,
  );
}

function assertId(id: string): void {
  if (!INDEX_ID.test(id)) throw new Error("Invalid index id");
}

function kbIndexDir(indexDir: string, kbId: string): string {
  assertId(kbId);
  return join(indexDir, kbId);
}

export function generationFilePath(indexDir: string, kbId: string, generationId: string): string {
  assertId(generationId);
  return join(kbIndexDir(indexDir, kbId), `${generationId}.sqlite`);
}

/** `<gen>.a<attempt>.tmp`: every byte of an attempt is written under this name until publish. */
export function attemptTempPath(
  indexDir: string,
  kbId: string,
  generationId: string,
  attempt: number,
): string {
  assertId(generationId);
  if (!Number.isSafeInteger(attempt) || attempt < 1) throw new Error("Invalid index attempt");
  return join(kbIndexDir(indexDir, kbId), `${generationId}.a${attempt}.tmp`);
}

/** Global rescore candidate count for `n` eligible chunks (binary_int8_rescore). */
export function rescoreK(n: number): number {
  return Math.min(
    KB_INDEX_RESCORE.maxCandidates,
    Math.max(KB_INDEX_RESCORE.minCandidates, Math.ceil(n / KB_INDEX_RESCORE.chunksPerCandidate)),
  );
}

export function sliceOf(id: number): number {
  return (id - 1) >> 16;
}

/** Inclusive `[first, last]` chunk-id bounds of each slice of `sliceRows` ids. */
export function sliceBounds(chunkCount: number, sliceRows: number): Array<[number, number]> {
  const out: Array<[number, number]> = [];
  for (let first = 1; first <= chunkCount; first += sliceRows)
    out.push([first, Math.min(chunkCount, first + sliceRows - 1)]);
  return out;
}

/**
 * Quantizer input `u = f32(v / ‖v‖₂)`: the norm is computed in f64 and every component is
 * rounded to f32 (the bytes passed to `vec_f32`). Refuses wrong length, non-finite values and a
 * result whose f64 norm is not 1 within 1e-4.
 */
export function unitVector(raw: ArrayLike<number>, dims: number): Float32Array {
  assertDimensions(dims);
  if (raw.length !== dims) throw new Error("Vector has the wrong dimensions");
  let sum = 0;
  for (let i = 0; i < dims; i++) {
    const value = raw[i]!;
    if (!Number.isFinite(value)) throw new Error("Vector is not finite");
    sum += value * value;
  }
  const norm = Math.sqrt(sum);
  if (!Number.isFinite(norm) || norm <= 0) throw new Error("Vector has no direction");
  const unit = new Float32Array(dims);
  let check = 0;
  for (let i = 0; i < dims; i++) {
    unit[i] = raw[i]! / norm;
    check += unit[i]! * unit[i]!;
  }
  if (!unit.every(Number.isFinite) || Math.abs(Math.sqrt(check) - 1) > UNIT_TOLERANCE)
    throw new Error("Vector is not unit length");
  return unit;
}

/** Calibration sample ids: `r` with `(r - 1) % stride == 0`, ascending. */
export function calibrationIds(chunkCount: number): number[] {
  if (!Number.isSafeInteger(chunkCount) || chunkCount < 0) throw new Error("Invalid chunk count");
  const stride = Math.max(1, Math.ceil(chunkCount / INT8_CALIBRATION_TARGET));
  const ids: number[] = [];
  for (let id = 1; id <= chunkCount; id += stride) ids.push(id);
  return ids;
}

/**
 * `meta.int8_scale` of an int8 / binary_int8_rescore file with zero chunks (nothing to sample;
 * the column must still be > 0). Carried by the shared quantization fixture for the CLI.
 */
export const EMPTY_INDEX_INT8_SCALE = cases.emptyIndexInt8Scale;

/**
 * `values[floor(0.999 * (n - 1))]` of every sampled |u_i|, ascending. A very sparse sample (e.g.
 * one chunk with two non-zero components out of 1,024) has a 0 quantile; the scale then falls back
 * to the sample maximum `values[n - 1]`, which is > 0 for any validated unit vector.
 */
export function int8Scale(samples: readonly Float32Array[]): number {
  const values: number[] = [];
  for (const unit of samples) for (const value of unit) values.push(Math.abs(value));
  if (values.length === 0) throw new Error("No int8 calibration sample");
  values.sort((a, b) => a - b);
  let scale = values[Math.floor(INT8_CALIBRATION_QUANTILE * (values.length - 1))]!;
  if (scale === 0) scale = values[values.length - 1]!;
  if (!Number.isFinite(scale) || scale <= 0) throw new Error("Invalid int8 scale");
  return scale;
}

function roundHalfAwayFromZero(x: number): number {
  return Math.sign(x) * Math.round(Math.abs(x));
}

/** `clamp(roundHalfAwayFromZero(u_i * 127 / scale), -127, 127)`. */
export function quantizeInt8(unit: Float32Array, scale: number): Int8Array {
  if (!Number.isFinite(scale) || scale <= 0) throw new Error("Invalid int8 scale");
  const out = new Int8Array(unit.length);
  for (let i = 0; i < unit.length; i++) {
    const q = roundHalfAwayFromZero((unit[i]! * 127) / scale);
    out[i] = Math.max(-127, Math.min(127, q));
  }
  return out;
}

/** Appends `ceil(dims / 8) * 8 - dims` zeros (zero pad bits; hamming unchanged). */
export function pad8(unit: Float32Array): Float32Array {
  const padded = new Float32Array(bitDimensions(unit.length));
  padded.set(unit);
  return padded;
}

/** Bytes `vec_quantize_binary(vec_f32(pad8(u)))` stores: bit i = u_i > 0, LSB first. */
export function binaryBits(unit: Float32Array): Uint8Array {
  const padded = pad8(unit);
  const out = new Uint8Array(padded.length / 8);
  for (let i = 0; i < padded.length; i++) if (padded[i]! > 0) out[i >> 3]! |= 1 << (i & 7);
  return out;
}

export function float32Bytes(values: Float32Array): Buffer {
  return Buffer.from(values.buffer, values.byteOffset, values.byteLength);
}

export function int8Bytes(values: Int8Array): Buffer {
  return Buffer.from(values.buffer, values.byteOffset, values.byteLength);
}

/** FTS5 string literal: double quotes inside are doubled. */
function ftsString(text: string): string {
  return `"${text.replaceAll('"', '""')}"`;
}

const ALNUM_RUN = /[\p{Alphabetic}\p{N}]+/gu;
const UNICODE_WS_TRIM = /^\p{White_Space}+|\p{White_Space}+$/gu;
const UNICODE_WS_SPLIT = /\p{White_Space}+/u;
const STOPWORDS: ReadonlySet<string> = new Set([...stopwords["en-US"], ...stopwords["es-MX"]]);
const isStopword = (run: string) => STOPWORDS.has(run.toLowerCase());

/** Trims Unicode `White_Space` (matching Rust `str::trim()`). */
function trimUnicodeWhitespace(value: string): string {
  return value.replace(UNICODE_WS_TRIM, "");
}

/**
 * Whether `raw` is an exact identifier-style query, decided BEFORE any FTS parsing: a
 * snake_case run (`retry_checkout_payment`), an inner-camelCase run (`retryCheckoutPayment`),
 * a `::`-qualified path, a `token()` call shape, or a filename/path with a known extension.
 * Ordinary prose is never an identifier query: capitalized acronyms (AI, JSON, Next.js),
 * file types without code semantics (.docx), hyphenated words (e-mail), a hyphen inside an
 * unknown run (checkout-retry without an extension), and quoted phrases all return false.
 */
export function isIdentifierQuery(raw: string): boolean {
  const query = trimUnicodeWhitespace(raw);
  if (query.length === 0 || [...query].length > 1024) return false;
  if (query.includes("::")) return true;
  // `token(...)` call shape: an identifier character immediately followed by `(...)` (no space,
  // so prose parentheticals like `the API (beta)` or `lookup ()` are never treated as calls).
  if (/[A-Za-z0-9_$]\([^()]*\)/.test(query)) return true;
  const wordRun = /[A-Za-z0-9_$]+/gu;
  for (const match of query.matchAll(wordRun)) {
    const run = match[0];
    // Inner camelCase: a lowercase letter or digit directly followed by an uppercase letter, or a
    // digit boundary inside a word (`err4xx`). A leading run of capitals followed by lowercase
    // (AI, JSON) is an acronym, not an identifier.
    if (/[a-z0-9][A-Z]/.test(run) || /[a-zA-Z][0-9]/.test(run)) return true;
    if (run.includes("_") && run.length > 1) return true;
  }
  // A filename/path with a known (code or document) extension: `README.md`, `checkout-retry.ts`,
  // `nested/dir/file.rs`. The extension must actually end the last token (not `note.docx prose`).
  const last = query.split(UNICODE_WS_SPLIT).at(-1)!;
  return /(^|[/\\])[\w.@-]+\.(ts|tsx|js|jsx|mjs|cjs|rs|py|rb|go|java|kt|swift|c|h|cpp|hpp|cs|php|sh|bash|zsh|sql|md|markdown|json|ya?ml|toml|html|css|scss|vue|svelte)$/i.test(
    last,
  );
}

/**
 * The exact document path a query names (basename or full path with a known extension), or null.
 * Decided on the raw text BEFORE `ftsUnits` tokenization so `checkout-retry.ts` is one lookup,
 * never three AND-ed terms (CLI twin `exact_path_query` in `kb-local/src/search.rs`).
 */
export function exactPathQuery(text: string): string | null {
  if (!isIdentifierQuery(text)) return null;
  const trimmed = trimUnicodeWhitespace(text);
  if (trimmed.length === 0 || [...trimmed].length > 256) return null;
  const candidate = trimmed.split(UNICODE_WS_SPLIT).at(-1)!;
  return /(^|[/\\])[\w.@-]+\.[A-Za-z0-9]+$/.test(candidate) ? candidate : null;
}

/**
 * The lexical arm's query units (shared corpus `fixtures/fts-query.json`, CLI
 * `fts_units`), each an FTS5 MATCH expression:
 * - text between a pair of ASCII double quotes (curly quotes count as straight ones) is one
 *   exact phrase of its alphanumeric runs, stopwords included; an unpaired quote is ignored;
 * - elsewhere each whitespace-separated word is one unit: a single alphanumeric run is one
 *   term, a punctuated word (`e-mail`, `3.14`) requires all of its runs (AND);
 * - unquoted runs that are stopwords (`fixtures/stopwords.json`, every locale) are
 *   dropped, and a word left with no run is dropped; if that leaves no unit at all, the
 *   units are kept with their stopwords (`to be or not to be` still matches);
 * - units are de-duplicated case-insensitively (first occurrence kept); every unit of the
 *   query (at most 1024 scalars) takes part, so recall and the coverage floor see the whole query.
 * Alphanumeric = Rust `char::is_alphanumeric` (Alphabetic or Numeric), whitespace = White_Space.
 * Every term is a quoted FTS5 string, so operators and syntax in the query are plain words.
 */
export function ftsUnits(text: string): string[] {
  const parse = (dropStopwords: boolean) => {
    const units: string[] = [];
    const parts = text.replace(/[\u201c\u201d]/gu, '"').split('"');
    parts.forEach((part, at) => {
      // An odd segment is quoted unless it is the tail after an unpaired quote.
      if (at % 2 === 1 && at < parts.length - 1) {
        const runs = part.match(ALNUM_RUN) ?? [];
        if (runs.length > 0) units.push(ftsString(runs.join(" ")));
        return;
      }
      for (const word of part.split(UNICODE_WS_SPLIT)) {
        let runs: string[] = word.match(ALNUM_RUN) ?? [];
        if (dropStopwords) runs = runs.filter((run) => !isStopword(run));
        if (runs.length === 1) units.push(ftsString(runs[0]!));
        else if (runs.length > 1) units.push(`(${runs.map(ftsString).join(" AND ")})`);
      }
    });
    const seen = new Set<string>();
    return units.filter((unit) => {
      const key = unit.toLowerCase();
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  };
  const units = parse(true);
  return units.length > 0 ? units : parse(false);
}

/** Any-unit FTS5 MATCH text of `units`; no unit ⇒ `""` (matches nothing). */
export function ftsMatch(units: readonly string[]): string {
  return units.length === 0 ? '""' : units.join(" OR ");
}

/**
 * The stored `chunks.context` of one chunk (format 2; CLI twin `chunk_context_text` in
 * `kb-local/src/index.rs`): the document's display title (or plain title), its path split at
 * every non-alphanumeric run and inside camelCase/digit boundaries, and the chunk's section
 * breadcrumb (`sectionBreadcrumb`, at most 3 levels), joined with single spaces. Empty when the
 * document contributes nothing (never a bare separator), so a chunk of a title-less document
 * without headings stores `''`. Every input is already redacted at write time; nothing is hashed
 * into `chunk_hash`, so a format-2 rebuild reuses 100% of the stored vectors.
 */
export function chunkContextText(
  path: string,
  metadata: { displayTitle?: unknown; title?: unknown },
  breadcrumb: readonly string[],
): string {
  const parts: string[] = [];
  const title =
    typeof metadata.displayTitle === "string" && metadata.displayTitle.trim().length > 0
      ? metadata.displayTitle
      : typeof metadata.title === "string" && metadata.title.trim().length > 0
        ? metadata.title
        : null;
  if (title !== null) parts.push(title.trim());
  for (const token of splitPathTokens(path)) parts.push(token);
  for (const heading of breadcrumb) if (heading.trim().length > 0) parts.push(heading.trim());
  return parts.join(" ");
}

const PATH_BOUNDARY =
  /(?<=[\p{Lowercase}\p{N}])(?=\p{Uppercase})|(?<=\p{Alphabetic})(?=\p{N})|(?<=\p{N})(?=\p{Alphabetic})/u;

/**
 * Path tokens: every non-alphanumeric run splits, then camelCase/digit boundaries split using
 * Unicode Derived Core Properties matching Rust's `char::is_lowercase`/`is_uppercase`/`is_alphabetic`
 * and `char::is_numeric` (CLI twin `path_tokens`). When a run splits into multiple pieces, the
 * original unsplit run is emitted first alongside its split sub-tokens so identifier queries like
 * `retryCheckoutPayment2` match directly while split queries like `checkout payment` also match;
 * plain single-piece words are emitted once.
 */
export function splitPathTokens(path: string): string[] {
  const out: string[] = [];
  for (const run of path.match(ALNUM_RUN) ?? []) {
    const pieces = run.split(PATH_BOUNDARY).filter((piece) => piece.length > 0);
    if (pieces.length > 1) out.push(run);
    for (const piece of pieces) out.push(piece);
  }
  return out;
}
/** FTS5 MATCH text of a query: any of its units. */
export function ftsQuery(text: string): string {
  return ftsMatch(ftsUnits(text));
}

/**
 * Section breadcrumb of a chunk (CLI twin `citation::section_of`): the stored body headings whose
 * byte offset is <= the chunk's start (the last one at each distinct level, deepest first, at most
 * 3 levels), from the document's redacted metadata. A heading inside a fenced code block is never
 * stored, and the values are already redacted at write time. Legacy documents without headings get
 * an empty list. `reader.ts`'s citation projection and the writer's `chunkContextText` share it.
 */
export function sectionBreadcrumb(headings: unknown, startByte: number): string[] {
  if (!Array.isArray(headings)) return [];
  const atOrBefore = headings.filter(
    (heading): heading is { b?: unknown; t?: unknown } =>
      typeof heading === "object" &&
      heading !== null &&
      typeof (heading as { b?: unknown }).b === "number" &&
      (heading as { b: number }).b <= startByte &&
      typeof (heading as { t?: unknown }).t === "string" &&
      (heading as { t: string }).t.length > 0,
  );
  const trail: Array<{ level: number; title: string }> = [];
  for (const heading of atOrBefore) {
    const level: number =
      typeof (heading as { l?: unknown }).l === "number" ? (heading as { l: number }).l : 1;
    const title: string = (heading as { t: string }).t;
    const last = trail.at(-1);
    if (last && last.level === level) trail[trail.length - 1] = { level, title };
    else if (last && last.level > level) {
      while (trail.length > 0 && trail.at(-1)!.level >= level) trail.pop();
      trail.push({ level, title });
    } else trail.push({ level, title });
  }
  return trail.slice(-3).map((entry) => entry.title);
}

/**
 * (CLI `coverage_floor`): the fewest distinct units a lexical candidate must match. A
 * lexical-only search keeps every any-unit match; in a hybrid search the lexical arm keeps only
 * chunks matching a strict majority of the units, so a chunk sharing one incidental word with the
 * query cannot outrank the vector arm's best hit in the fusion.
 */
export function lexicalCoverageFloor(units: number, hybrid: boolean): number {
  return hybrid ? Math.floor(units / 2) + 1 : 1;
}

/** One stored structured row: its parser row plus the redacted citation snippet. */
export type IndexedRow = {
  rowIndex: number;
  values: Record<string, Scalar>;
  span: SourceSpan;
  snippet: string;
};

/**
 * TS twin of the CLI `kb-local/src/index.rs` rows projection: a row whose keys or string
 * values carry a known credential pattern, or whose source slice cannot be embedded safely,
 * is never stored.
 */
export function indexedRowsForDocument(body: string, rows: readonly StructuredRow[]): IndexedRow[] {
  const bytes = Buffer.from(body, "utf8");
  const out: IndexedRow[] = [];
  for (const row of rows) {
    if (
      Object.entries(row.values).some(
        ([key, value]) =>
          containsKnownCredentialPatterns(key) ||
          (typeof value === "string" && containsKnownCredentialPatterns(value)),
      )
    )
      continue;
    const text = redactForEmbed(
      bytes.subarray(row.span.startByte, row.span.endByte).toString("utf8"),
    );
    if (text === null) continue;
    out.push({
      rowIndex: row.rowIndex,
      values: row.values,
      span: row.span,
      snippet: citationSnippet(text),
    });
  }
  return out;
}

/** Conservative on-disk bytes of one plain-table BLOB row (B-tree page fit at 4 KiB). */
export function rowBytes(payloadBytes: number): number {
  return Math.ceil(payloadBytes * 1.4) + 32;
}

/** Conservative on-disk vector bytes per chunk for a quantization (measured ×1.01–1.34). */
export function vectorBytesPerChunk(quantization: IndexQuantization, dims: number): number {
  assertDimensions(dims);
  switch (quantization) {
    case "int8":
      return Math.ceil(dims * 1.1) + 64;
    case "binary_int8_rescore":
      return rowBytes(bitDimensions(dims) / 8) + rowBytes(dims);
  }
}

/**
 * Conservative on-disk bytes per chunk: vectors, the chunk row (text + snippet + span) and its
 * FTS5 postings (bounded by a small multiple of the text).
 */
export function perChunkBytes(
  quantization: IndexQuantization,
  dims: number,
  textBytes: number,
): number {
  return vectorBytesPerChunk(quantization, dims) + textBytes * 4 + 512;
}
