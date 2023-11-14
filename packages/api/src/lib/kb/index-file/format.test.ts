import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import normalization from "../../../../../test-utils/src/kb/embedding-normalization.json" with {
  type: "json",
};
import ftsCorpus from "../fixtures/fts-query.json" with { type: "json" };
import cases from "../fixtures/index-quantization-cases.json" with { type: "json" };
import {
  attemptTempPath,
  binaryBits,
  bitDimensions,
  calibrationIds,
  chunkContextText,
  chunkTextHash,
  exactPathQuery,
  FTS_CONTEXT_WEIGHT,
  float32Bytes,
  ftsMatch,
  ftsUnits,
  generationFilePath,
  INDEX_FORMAT,
  INDEX_QUANTIZATIONS,
  indexedRowsForDocument,
  indexPragmas,
  int8Scale,
  isIdentifierQuery,
  pad8,
  perChunkBytes,
  quantizeInt8,
  READABLE_INDEX_FORMATS,
  renderIndexDdl,
  renderLegacyFormat1Ddl,
  renderLexicalIndexDdl,
  rescoreK,
  rowBytes,
  sectionBreadcrumb,
  sliceBounds,
  sliceOf,
  splitPathTokens,
  unitVector,
  VECTOR_REUSE_MIN_FRACTION,
  vectorBytesPerChunk,
} from "./format";
import { ftsArm, NO_STOP } from "./reader";
import { loadSqlite, loadVec } from "./sqlite";
import { buildTestIndex, testVector } from "./testing";

const dirs: string[] = [];
const tempDir = () => {
  const dir = mkdtempSync(join(tmpdir(), "kb-index-format-"));
  dirs.push(dir);
  return dir;
};
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const hex = (bytes: Uint8Array) =>
  Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("hex");

describe("index format DDL", () => {
  it("renders one schema per quantization from validated integers only", () => {
    expect(indexPragmas()).toEqual([
      "PRAGMA page_size=4096",
      "PRAGMA journal_mode=DELETE",
      "PRAGMA synchronous=OFF",
    ]);
    expect(renderIndexDdl("int8", 12).at(-1)).toContain(
      "embedding int8[12] distance_metric=cosine",
    );
    const binary = renderIndexDdl("binary_int8_rescore", 12);
    expect(binary.slice(-2)).toEqual([
      "CREATE TABLE chunk_bits(id INTEGER PRIMARY KEY, b BLOB NOT NULL) STRICT",
      "CREATE TABLE chunk_int8(id INTEGER PRIMARY KEY, e BLOB NOT NULL) STRICT",
    ]);
    for (const quantization of INDEX_QUANTIZATIONS)
      for (const sql of renderIndexDdl(quantization, 7)) expect(sql).not.toMatch(/\{\w+\}/);
    for (const dims of [0, 2001, 1.5, Number.NaN])
      expect(() => renderIndexDdl("int8", dims)).toThrow();
    expect(() => renderIndexDdl("float16" as never, 8)).toThrow();
    expect(() => renderIndexDdl("float32" as never, 8)).toThrow();
  });

  it("executes on a fresh database and creates every table", () => {
    const Database = loadSqlite();
    for (const quantization of INDEX_QUANTIZATIONS) {
      const db = new Database(":memory:");
      loadVec(db);
      for (const sql of renderIndexDdl(quantization, 12)) db.exec(sql);
      const names = (
        db.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all() as {
          name: string;
        }[]
      ).map((row) => row.name);
      expect(names).toEqual(expect.arrayContaining(["chunk_fts", "chunks", "documents", "meta"]));
      expect(names).toEqual(
        expect.arrayContaining(
          quantization === "binary_int8_rescore" ? ["chunk_bits", "chunk_int8"] : ["chunk_vec"],
        ),
      );
      db.close();
    }
  });

  it("builds paths only from validated ids", () => {
    const kb = "a".repeat(24);
    const gen = "b".repeat(32);
    expect(generationFilePath("/d/index", kb, gen)).toBe(`/d/index/${kb}/${gen}.sqlite`);
    expect(attemptTempPath("/d/index", kb, gen, 3)).toBe(`/d/index/${kb}/${gen}.a3.tmp`);
    for (const bad of ["../x", "A".repeat(24), "a".repeat(23), "a".repeat(33)]) {
      expect(() => generationFilePath("/d", bad, gen)).toThrow();
      expect(() => generationFilePath("/d", kb, bad)).toThrow();
    }
    expect(() => attemptTempPath("/d", kb, gen, 0)).toThrow();
  });
});

describe("slices and the rescore K rule", () => {
  it("K(n) = min(2000, max(200, ceil(n/200)))", () => {
    expect(
      [0, 1, 40_000, 40_001, 80_000, 200_000, 399_800, 399_801, 400_000, 400_001, 4_000_000].map(
        rescoreK,
      ),
    ).toEqual([200, 200, 200, 201, 400, 1000, 1999, 2000, 2000, 2000, 2000]);
  });

  it("slice = (id-1) >> 16 and bounds cover 1..n", () => {
    expect([1, 65_536, 65_537, 131_073].map(sliceOf)).toEqual([0, 0, 1, 2]);
    expect(sliceBounds(0, 65_536)).toEqual([]);
    expect(sliceBounds(65_537, 65_536)).toEqual([
      [1, 65_536],
      [65_537, 65_537],
    ]);
  });
});

describe("quantization", () => {
  it("normalizes to f32 unit vectors and refuses invalid input", () => {
    expect([...unitVector([3, -4], 2)]).toEqual([Math.fround(0.6), Math.fround(-0.8)]);
    expect(() => unitVector([1, 2], 3)).toThrow();
    expect(() => unitVector([0, 0], 2)).toThrow();
    expect(() => unitVector([1, Number.NaN], 2)).toThrow();
    expect(() => unitVector([1, Number.POSITIVE_INFINITY], 2)).toThrow();
  });

  it("normalizes recorded real built-in model output to the bytes the CLI also produces", () => {
    // Raw pooled vectors (norms ~100-1200) from the real Qwen and Gemma runtimes; the CLI's
    // index_format::unit_vector asserts the same bytes (server/CLI normalization parity).
    const models = Object.entries(normalization.models);
    expect(models.map(([id]) => id).sort()).toEqual([
      "embeddinggemma-2-q8_0",
      "qwen3-embedding-0.6b-q8_0",
    ]);
    for (const [, rows] of models)
      for (const row of rows) {
        expect(Math.hypot(...row.raw)).toBeGreaterThan(10);
        const unit = unitVector(row.raw, row.raw.length);
        expect(Buffer.from(unit.buffer, unit.byteOffset, unit.byteLength).toString("hex")).toBe(
          row.unitF32Hex,
        );
      }
  });

  it("samples calibration ids deterministically", () => {
    expect(calibrationIds(0)).toEqual([]);
    expect(calibrationIds(5)).toEqual([1, 2, 3, 4, 5]);
    expect(calibrationIds(4096)).toHaveLength(4096);
    const stride2 = calibrationIds(4097);
    expect(stride2.slice(0, 3)).toEqual([1, 3, 5]);
    expect(stride2).toHaveLength(2049);
    expect(calibrationIds(1_000_000)).toEqual(calibrationIds(1_000_000));
    expect(calibrationIds(1_000_000)[1]).toBe(1 + Math.ceil(1_000_000 / 4096));
  });

  it("computes the 0.999 quantile scale deterministically and refuses a zero scale", () => {
    const units = [1, 2, 3, 4, 5].map((id) => unitVector(testVector(id, 64), 64));
    expect(int8Scale(units)).toBe(int8Scale([...units].reverse()));
    expect(() => int8Scale([])).toThrow();
    expect(() => int8Scale([new Float32Array(4)])).toThrow();
  });

  it("falls back to the sample maximum when the 0.999 quantile is 0 (very sparse vectors)", () => {
    const raw = Array.from({ length: 1024 }, (_, i) => (i === 0 ? 3 : i === 1000 ? -4 : 0));
    const unit = unitVector(raw, 1024);
    expect(int8Scale([unit])).toBe(Math.fround(0.8));
    expect(cases.cases.map((testCase) => testCase.name)).toContain(
      "dims1024-sparse-quantile-zero-max-fallback",
    );
  });

  it("rounds half away from zero and clamps to ±127", () => {
    // scale 127 makes q = u exactly, so the halves are exact.
    const unit = new Float32Array([0.5, -0.5, 1.5, 2.5, -2.5, 200, -200]);
    expect([...quantizeInt8(unit, 127)]).toEqual([1, -1, 2, 3, -3, 127, -127]);
    expect(() => quantizeInt8(unit, 0)).toThrow();
  });

  it("pads bits with zeros to a multiple of 8 (dims=12 → bit[16])", () => {
    expect(bitDimensions(12)).toBe(16);
    expect(bitDimensions(1024)).toBe(1024);
    const unit = unitVector([1, -1, 1, -1, 1, -1, 1, -1, 1, 1, 1, 1], 12);
    expect(pad8(unit)).toHaveLength(16);
    expect(hex(binaryBits(unit))).toBe("550f");
  });

  it("matches sqlite-vec vec_quantize_binary for every fixture vector", () => {
    const db = new (loadSqlite())(":memory:");
    loadVec(db);
    const quantize = db.prepare("SELECT vec_quantize_binary(vec_f32(?)) AS b");
    for (const testCase of cases.cases)
      for (const raw of testCase.vectors) {
        const unit = unitVector(raw, testCase.dims);
        const sql = (quantize.get(float32Bytes(pad8(unit))) as { b: Buffer }).b;
        expect(hex(sql)).toBe(hex(binaryBits(unit)));
      }
    db.close();
  });

  it("reproduces the shared TS/Rust quantization cases", () => {
    expect(cases.cases.map((testCase) => testCase.dims)).toContain(12);
    for (const testCase of cases.cases) {
      const units = testCase.vectors.map((raw) => unitVector(raw, testCase.dims));
      expect(units.map((unit) => hex(new Uint8Array(unit.buffer)))).toEqual(testCase.unitF32LeHex);
      const scale = int8Scale(units);
      expect(scale).toBe(testCase.int8Scale);
      expect(units.map((unit) => [...quantizeInt8(unit, scale)])).toEqual(testCase.int8);
      expect(units.map((unit) => hex(binaryBits(unit)))).toEqual(testCase.bitsHex);
    }
  });
});

describe("format 2 chunk hashes", () => {
  it("hashes the stored chunk text exactly as the shared cases (CLI twin)", () => {
    for (const { text, sha256Hex } of cases.chunkHashCases)
      expect(chunkTextHash(text).toString("hex")).toBe(sha256Hex);
    expect(INDEX_FORMAT).toBe(2);
    expect(READABLE_INDEX_FORMATS).toEqual([1, 2]);
    expect(VECTOR_REUSE_MIN_FRACTION).toBe(0.5);
    expect(FTS_CONTEXT_WEIGHT).toBe(2.5);
    expect(
      renderIndexDdl("int8", 4).some((sql) => sql.startsWith("CREATE TABLE chunk_hash(")),
    ).toBe(true);
    // Format 2's FTS5 table carries the weighted structural context column under the porter
    // tokenizer; the exact format 1 DDL stays under `legacyFormat1` for upgrade tests only.
    expect(renderIndexDdl("int8", 4).find((sql) => sql.includes("USING fts5"))).toContain(
      "tokenize='porter unicode61 remove_diacritics 2'",
    );
    expect(renderIndexDdl("int8", 4).find((sql) => sql.includes("USING fts5"))).toContain(
      "fts5(text, context, content='chunks'",
    );
    const legacy = renderLegacyFormat1Ddl();
    expect(legacy.find((sql) => sql.includes("USING fts5"))).toBe(
      "CREATE VIRTUAL TABLE chunk_fts USING fts5(text, content='chunks', content_rowid='id', tokenize='unicode61 remove_diacritics 2')",
    );
    expect(legacy.some((sql) => sql.includes("CHECK(format=1)"))).toBe(true);
    expect(legacy.every((sql) => !sql.includes("context"))).toBe(true);
    expect(renderLexicalIndexDdl().some((sql) => sql.includes("CHECK(format=2)"))).toBe(true);
    expect(renderLegacyFormat1Ddl().some((sql) => sql.includes("CHECK(format=1)"))).toBe(true);
  });
});

describe("sectionBreadcrumb / chunkContextText", () => {
  it("keeps the last heading per level, deepest last, at most 3 levels", () => {
    const headings = [
      { b: 0, l: 1, t: "Install" },
      { b: 10, l: 2, t: "Linux" },
      { b: 20, l: 3, t: "Toolchains" },
      { b: 30, l: 3, t: "Rustup" },
      { b: 40, l: 1, t: "Deploy" },
    ];
    expect(sectionBreadcrumb(headings, 5)).toEqual(["Install"]);
    expect(sectionBreadcrumb(headings, 25)).toEqual(["Install", "Linux", "Toolchains"]);
    expect(sectionBreadcrumb(headings, 35)).toEqual(["Install", "Linux", "Rustup"]);
    expect(sectionBreadcrumb(headings, 50)).toEqual(["Deploy"]);
    // A heading inside a fenced code block is never stored; a legacy document has none at all.
    expect(sectionBreadcrumb([], 0)).toEqual([]);
    expect(sectionBreadcrumb(null, 0)).toEqual([]);
    expect(sectionBreadcrumb(undefined, 0)).toEqual([]);
  });

  it("splits paths at separators and camel/digit boundaries", () => {
    expect(splitPathTokens("guides/ordered-edits.md")).toEqual([
      "guides",
      "ordered",
      "edits",
      "md",
    ]);
    expect(splitPathTokens("src/retryCheckoutPayment.rs")).toEqual([
      "src",
      "retry",
      "Checkout",
      "Payment",
      "rs",
    ]);
    expect(splitPathTokens("err4xx-handler.ts")).toEqual(["err", "4", "xx", "handler", "ts"]);
    expect(splitPathTokens("guide.es-MX.md")).toEqual(["guide", "es", "MX", "md"]);
    expect(splitPathTokens("")).toEqual([]);
    expect(splitPathTokens("---")).toEqual([]);
  });

  it("builds the stored context from title, path tokens and breadcrumb; empty when nothing contributes", () => {
    expect(
      chunkContextText(
        "guides/ordered-edits.md",
        { displayTitle: "Ordered edits", title: "ignored when a display title exists" },
        ["Editing", "Reorder"],
      ),
    ).toBe("Ordered edits guides ordered edits md Editing Reorder");
    expect(chunkContextText("note.md", { title: "Furnace care" }, [])).toBe("Furnace care note md");
    // No title and no headings: the context is the empty string, never a bare separator.
    expect(chunkContextText("a/b.md", {}, [])).toBe("a b md");
    expect(chunkContextText("", {}, [])).toBe("");
  });
});

describe("ftsUnits / ftsArm", () => {
  it("matches the shared corpus: units, exact phrases, AND inside punctuated words, stopwords", () => {
    for (const { query, units } of ftsCorpus.queries) expect(ftsUnits(query), query).toEqual(units);
    expect(ftsMatch([])).toBe('""');
  });

  it("ranks by units matched then weighted bm25 over text + context, with the hybrid majority floor, exactly as the shared corpus (CLI twin)", () => {
    const Database = loadSqlite();
    const db = new Database(":memory:");
    try {
      const fts = renderIndexDdl("int8", 1).find((sql) => sql.includes("USING fts5"))!;
      db.exec(
        "CREATE TABLE chunks(id INTEGER PRIMARY KEY, path TEXT NOT NULL, chunk_index INTEGER NOT NULL, text TEXT NOT NULL)",
      );
      db.exec(fts);
      const insert = db.prepare("INSERT INTO chunks VALUES(?,?,0,?)");
      const paths = Object.keys(ftsCorpus.ranking.documents).sort();
      // The context each document stores (chunkContextText): title, split path tokens, breadcrumb.
      const contextOf = (path: string): string => {
        const doc = ftsCorpus.ranking.documents[path as keyof typeof ftsCorpus.ranking.documents];
        const parts = [doc.title, ...splitPathTokens(path)];
        let trail: Array<{ l: number; t: string }> = [];
        for (const heading of doc.headings) {
          const level = typeof heading.l === "number" ? heading.l : 1;
          const last = trail.at(-1);
          if (last && last.l === level) trail[trail.length - 1] = { l: level, t: heading.t };
          else if (last && last.l > level) {
            while (trail.length > 0 && trail.at(-1)!.l >= level) trail.pop();
            trail.push({ l: level, t: heading.t });
          } else trail.push({ l: level, t: heading.t });
        }
        parts.push(...trail.slice(-3).map((entry) => entry.t));
        return parts.filter((part) => part.trim().length > 0).join(" ");
      };
      const insertFts = db.prepare("INSERT INTO chunk_fts(rowid, text, context) VALUES(?,?,?)");
      paths.forEach((path, at) => {
        const doc = ftsCorpus.ranking.documents[path as keyof typeof ftsCorpus.ranking.documents];
        insert.run(at + 1, path, doc.text);
        insertFts.run(at + 1, doc.text, contextOf(path));
      });
      const meta = { chunkCount: paths.length, format: 2 } as unknown as Parameters<
        typeof ftsArm
      >[1];
      const unfiltered = { filtered: false, rowFiltered: false, chunks: paths.length };
      for (const { query, expected, hybrid } of ftsCorpus.ranking.cases) {
        expect(
          ftsArm(db, meta, query, unfiltered, NO_STOP).map((hit) => hit.path),
          query,
        ).toEqual(expected);
        expect(
          ftsArm(db, meta, query, unfiltered, NO_STOP, 80, 2, true).map((hit) => hit.path),
          `${query} (hybrid, sliced)`,
        ).toEqual(hybrid);
      }
    } finally {
      db.close();
    }
  });
});

describe("indexedRowsForDocument", () => {
  it("keeps safe rows with a citation snippet and drops credential-bearing rows", () => {
    const body = "| k | v |\n|---|---|\n| a | 1 |\n| b | sk-proj-abcdefghijklmnopqrstuvwxyz |\n";
    const span = (start: number, end: number) => ({
      startToken: 0,
      endToken: 1,
      startByte: start,
      endByte: end,
    });
    const first = body.indexOf("| a");
    const second = body.indexOf("| b");
    const rows = indexedRowsForDocument(body, [
      { rowIndex: 0, values: { k: "a", v: 1 }, span: span(first, first + 9) },
      { rowIndex: 1, values: { k: "b", v: "x" }, span: span(second, body.length - 1) },
      {
        rowIndex: 2,
        values: { "sk-proj-abcdefghijklmnopqrstuvwxyz": 1 },
        span: span(first, first + 9),
      },
    ]);
    expect(rows).toEqual([
      { rowIndex: 0, values: { k: "a", v: 1 }, span: span(first, first + 9), snippet: "a 1" },
    ]);
  });
});

describe("byte estimates", () => {
  it("rowBytes covers the measured plain-table rows (128 B → 141.8, 1024 B → 1368.8)", () => {
    expect(rowBytes(128)).toBeGreaterThanOrEqual(142);
    expect(rowBytes(1024)).toBeGreaterThanOrEqual(1369);
    expect(vectorBytesPerChunk("int8", 1024)).toBeGreaterThanOrEqual(1052);
  });

  it.each(INDEX_QUANTIZATIONS)("perChunkBytes bounds a real %s file", async (quantization) => {
    const dims = 64;
    const text = "lorem ipsum dolor sit amet consectetur adipiscing elit sed do";
    const documents = Array.from({ length: 40 }, (_, d) => ({
      path: `d/${String(d).padStart(3, "0")}.md`,
      chunks: Array.from({ length: 50 }, (_, c) => `${text} ${d} ${c}`),
    }));
    const built = await buildTestIndex({
      indexDir: tempDir(),
      documents,
      quantization,
      dimensions: dims,
    });
    const chunks = built.expected.chunkCount;
    const estimate = chunks * perChunkBytes(quantization, dims, Buffer.byteLength(`${text} 00 00`));
    expect(statSync(built.path).size).toBeLessThanOrEqual(estimate + 64 * 4096);
  });
});

describe("isIdentifierQuery", () => {
  it("accepts snake_case, inner camelCase, ::, calls and filenames with known extensions", () => {
    expect(isIdentifierQuery("retry_checkout_payment")).toBe(true);
    expect(isIdentifierQuery("retryCheckoutPayment")).toBe(true);
    expect(isIdentifierQuery("err4xx")).toBe(true);
    expect(isIdentifierQuery("v2Api")).toBe(true);
    expect(isIdentifierQuery("std::vec::Vec")).toBe(true);
    expect(isIdentifierQuery("token(id)")).toBe(true);
    expect(isIdentifierQuery("lookup()")).toBe(true);
    expect(isIdentifierQuery("fn_call()")).toBe(true);
    expect(isIdentifierQuery("$foo(1)")).toBe(true);
    expect(isIdentifierQuery("checkout-retry.ts")).toBe(true);
    expect(isIdentifierQuery("src/lib/reader.rs")).toBe(true);
    expect(isIdentifierQuery("how do I fix retry_checkout_payment")).toBe(true);
  });

  it("rejects ordinary prose, acronyms, .docx, e-mail, spaced parens and hyphenated words", () => {
    expect(isIdentifierQuery("how often should I water tomato plants")).toBe(false);
    expect(isIdentifierQuery("what is AI")).toBe(false);
    expect(isIdentifierQuery("export a JSON file")).toBe(false);
    expect(isIdentifierQuery("Next.js app router guide")).toBe(false);
    expect(isIdentifierQuery("send an e-mail to support")).toBe(false);
    expect(isIdentifierQuery("my-note-without-extension")).toBe(false);
    expect(isIdentifierQuery('a quoted "phrase of words" here')).toBe(false);
    expect(isIdentifierQuery("upload the .docx report")).toBe(false);
    expect(isIdentifierQuery("lookup ()")).toBe(false);
    expect(isIdentifierQuery("the API (beta)")).toBe(false);
    expect(isIdentifierQuery("foo!bar.ts")).toBe(false);
    expect(isIdentifierQuery("")).toBe(false);
  });

  it("matches Rust Unicode White_Space rules for \\u0085 (whitespace) and \\uFEFF (not whitespace)", () => {
    expect(isIdentifierQuery("file.rs\uFEFF")).toBe(false);
    expect(exactPathQuery("file.rs\uFEFF")).toBeNull();
    expect(isIdentifierQuery("open\uFEFFfile.rs")).toBe(false);
    expect(exactPathQuery("open\uFEFFfile.rs")).toBeNull();

    expect(isIdentifierQuery("file.rs\u0085")).toBe(true);
    expect(exactPathQuery("file.rs\u0085")).toBe("file.rs");
    expect(isIdentifierQuery("open\u0085file.rs")).toBe(true);
    expect(exactPathQuery("open\u0085file.rs")).toBe("file.rs");
  });
});
