import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  type MultiChunkScore,
  multiChunkCorpus,
  multiChunkSpans,
  multiChunkWindows,
  type RetrievalScore,
  replayDocumentVector,
  replayMultiChunkChunkVector,
  replayMultiChunkQueryVector,
  replayQueryVector,
  retrievalCorpus,
  scoreRetrieval,
  scoreRetrievalMulti,
} from "./testing";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const tempDir = () => {
  const dir = mkdtempSync(join(tmpdir(), "kb-retrieval-"));
  dirs.push(dir);
  return dir;
};

/**
 * The real chunker's window count (windows start at tokens 0, 320, 640, ...)
 * of one document; the fixture documents are token-aligned to it.
 */
const multiChunkWindowCount = (text: string): number => {
  const tokens = text.split(/\s+/).filter((token) => token.length > 0).length;
  let count = 0;
  for (let start = 0; ; start += 320) {
    count += 1;
    if (Math.min(start + 400, tokens) === tokens) return count;
  }
};

/** Total stored chunk count of the multi-chunk corpus (the vector dimensions). */
const multiChunkPathsChunkCount = (): number =>
  Object.values(multiChunkCorpus.documents).reduce((n, text) => n + multiChunkWindowCount(text), 0);

/**
 * The fixture's chunk text is whitespace-normalized, so the window a stored
 * text came from is recovered by matching the whole window text. Every window
 * text of the corpus is unique (see the fixture description), so the mapping
 * is total; ambiguity is a corpus bug and throws instead of replaying the
 * wrong frozen rank.
 */
const chunkIndexOf = (path: string, text: string): number => {
  const windows = multiChunkWindows(multiChunkCorpus.documents[path]!);
  const hits = windows.reduce<number[]>((at, window, index) => {
    if (window === text) at.push(index);
    return at;
  }, []);
  if (hits.length !== 1)
    throw new Error(`${hits.length} windows of ${path} match ${JSON.stringify(text.slice(0, 40))}`);
  return hits[0]!;
};
/** The quantizations the multi-chunk hybrid case asserts the recorded order under. */
const multiChunkQuantizations = ["int8", "binary_int8_rescore"] as const;
const describeLane = (quantization: string) =>
  quantization === "int8" ? "int8" : "binary int8 rescore";
const expectAtLeast = (score: RetrievalScore, lane: keyof typeof retrievalCorpus.thresholds) => {
  const t = retrievalCorpus.thresholds[lane];
  expect(
    {
      semanticHit1: score.semanticHit1 >= t.semanticHit1,
      semanticHit3: score.semanticHit3 >= t.semanticHit3,
      keywordHit1: score.keywordHit1 >= t.keywordHit1,
    },
    JSON.stringify(score, null, 2),
  ).toEqual({ semanticHit1: true, semanticHit3: true, keywordHit1: true });
};

// (CLI twin `tests/search/retrieval_quality.rs`; real-model lane in gemma-model.integration.test.ts).
describe("retrieval quality on the shared corpus", () => {
  it("hybrid: the recorded Gemma vector ranking fused with the real lexical arm keeps semantic hits first", async () => {
    const dimensions = Object.keys(retrievalCorpus.documents).length;
    const score = await scoreRetrieval(tempDir(), {
      dimensions,
      document: async (path) => replayDocumentVector(path),
      query: async (query) => replayQueryVector(query),
    });
    expectAtLeast(score, "replay");
  });

  it("lexical-only: keyword queries rank their note first", async () => {
    expectAtLeast(await scoreRetrieval(tempDir(), null), "lexical");
  });
});

// (CLI twin `tests/search/retrieval_quality.rs::multi_chunk_*`; red until the page-level
// ranking of subtasks 2-4 lands: today's chunk-level RRF splits a page across chunks and
// crowds the top 10 with chunks of long code/locale pages.)
describe("retrieval quality on the multi-chunk corpus", () => {
  // The hybrid lane needs every guide query accepted in the top 3, every exact
  // code query at rank 1 in BOTH lanes (hybrid + lexical), one hit per page in
  // the default top 10, and no order drift. The lexical-only lane cannot
  // count the hybrid-only counters.
  const expectGreen = (score: MultiChunkScore, hybrid: boolean) => {
    // Hybrid: every exact-code query fused and raw (this case's quantization).
    // Lexical: its single FTS arm is its own fusion, one variant per query.
    const exactRuns = (hybrid ? 2 : 1) * multiChunkCorpus.exactCode.length;
    const problems = [
      ...(hybrid && score.guideTop3 < multiChunkCorpus.queries.length
        ? [`guideTop3 ${score.guideTop3}/${multiChunkCorpus.queries.length}`]
        : []),
      ...(score.exactHit1 < exactRuns ? [`exactHit1 ${score.exactHit1}/${exactRuns}`] : []),
      ...(score.contextHit1 < multiChunkCorpus.contextQueries.length
        ? [`contextHit1 ${score.contextHit1}/${multiChunkCorpus.contextQueries.length}`]
        : []),
      ...(hybrid && score.uniquePages < multiChunkCorpus.queries.length
        ? [`uniquePages ${score.uniquePages}/${multiChunkCorpus.queries.length}`]
        : []),
      ...score.orderMismatches,
    ];
    expect(problems, JSON.stringify(score, null, 2)).toEqual([]);
  };

  it("multi-chunk spans are the production token ranges of each window", () => {
    for (const [path, text] of Object.entries(multiChunkCorpus.documents)) {
      const spans = multiChunkSpans(text);
      const windows = multiChunkWindows(text);
      expect(spans.length, path).toBe(windows.length);
      const bytes = Buffer.from(text, "utf8");
      spans.forEach((span, index) => {
        expect(span.startByte, `${path}#${index}`).toBeGreaterThanOrEqual(0);
        expect(span.endByte, `${path}#${index}`).toBeLessThanOrEqual(bytes.length);
        expect(span.endByte, `${path}#${index}`).toBeGreaterThan(span.startByte);
        if (index > 0)
          expect(span.startByte, `${path}#${index}`).toBeGreaterThan(spans[index - 1]!.startByte);
        const source = bytes.subarray(span.startByte, span.endByte).toString("utf8");
        expect(source.replace(/\p{White_Space}+/gu, " "), `${path}#${index}`).toBe(windows[index]);
      });
    }
  });

  for (const quantization of multiChunkQuantizations) {
    it(`hybrid (${describeLane(quantization)}): an accepted guide page is in the top 3, one hit per page, recorded page order`, async () => {
      const dimensions = multiChunkPathsChunkCount();
      const score = await scoreRetrievalMulti(tempDir(), {
        dimensions,
        quantization,
        chunk: async (path, text) =>
          replayMultiChunkChunkVector(`${path}#${chunkIndexOf(path, text)}`),
        query: async (query) => replayMultiChunkQueryVector(query),
      });
      expectGreen(score, true);
    });
  }

  it("lexical-only: exact filename/symbol/error queries rank the code page first", async () => {
    expectGreen(await scoreRetrievalMulti(tempDir(), null), false);
  });
});
