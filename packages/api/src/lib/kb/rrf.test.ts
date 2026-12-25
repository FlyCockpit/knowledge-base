import { describe, expect, it } from "vitest";
import {
  CODE_PAGE_MULTIPLIER,
  comparePaths,
  type FusedChunk,
  fusePageReciprocalRanks,
  fuseReciprocalRanks,
  isPageLevelSearch,
  normalizedRrfScore,
  RRF_K,
  suppressNearDuplicates,
} from "./rrf";

const k = (path: string, chunkIndex = 0) => ({ path, chunkIndex });

describe("reciprocal rank fusion", () => {
  it("returns nothing for empty arms", () => {
    expect(fuseReciprocalRanks([[], []])).toEqual([]);
  });
  it("weights the first rank exactly 1/61 and sums both arms for the same chunk", () => {
    expect(RRF_K).toBe(60);
    const fused = fuseReciprocalRanks([
      [k("a.md"), k("b.md")],
      [k("b.md"), k("c.md")],
    ]);
    expect(fused).toEqual([
      { path: "b.md", chunkIndex: 0, score: 1 / 62 + 1 / 61 },
      { path: "a.md", chunkIndex: 0, score: 1 / 61 },
      { path: "c.md", chunkIndex: 0, score: 1 / 62 },
    ]);
  });
  it("deduplicates one chunk inside an arm without advancing its rank", () => {
    const fused = fuseReciprocalRanks([[k("a.md"), k("a.md"), k("b.md")]]);
    expect(fused).toEqual([
      { path: "a.md", chunkIndex: 0, score: 1 / 61 },
      { path: "b.md", chunkIndex: 0, score: 1 / 62 },
    ]);
  });
  it("breaks equal scores by bytewise path then chunk index, independent of arm order", () => {
    const one = fuseReciprocalRanks([[k("z.md", 1)], [k("é.md", 0)], [k("z.md", 0)]]);
    const two = fuseReciprocalRanks([[k("z.md", 0)], [k("z.md", 1)], [k("é.md", 0)]]);
    expect(one).toEqual(two);
    expect(one.map((h) => `${h.path}#${h.chunkIndex}`)).toEqual(["z.md#0", "z.md#1", "é.md#0"]);
    // Supplementary-plane path sorts after BMP in UTF-8 but before U+FFFD in UTF-16.
    expect(comparePaths("\u{1F600}.md", "�.md")).toBeGreaterThan(0);
  });
  it("keeps chunks of one path distinct", () => {
    expect(fuseReciprocalRanks([[k("a.md", 0), k("a.md", 1)]])).toHaveLength(2);
  });
});

describe("golden search fixture", () => {
  it("encodes a ranking that the fusion function reproduces exactly", async () => {
    const golden = (await import("./fixtures/search.json")).default;
    for (const { expected } of golden.queries) {
      const arm = (key: "vectorRank" | "ftsRank") =>
        expected
          .filter((row) => row[key] !== null)
          .sort((a, b) => Number(a[key]) - Number(b[key]))
          .map(({ path, chunkIndex }) => ({ path, chunkIndex }));
      const fused = fuseReciprocalRanks([arm("vectorRank"), arm("ftsRank")]);
      expect(fused.map(({ path }) => path)).toEqual(expected.map(({ path }) => path));
    }
  });
  it("normalizes the fused sum by its maximum for the arms that ran", () => {
    expect(normalizedRrfScore(1 / 61, 1)).toBe(1);
    expect(normalizedRrfScore(1 / 61, 2)).toBe(0.5);
    expect(normalizedRrfScore(1 / 61 + 1 / 61, 2)).toBe(1);
    const fused = fuseReciprocalRanks([
      [k("a.md"), k("b.md")],
      [k("b.md"), k("c.md")],
    ]).map((hit) => normalizedRrfScore(hit.score, 2));
    expect(fused).toEqual([...fused].sort((a, b) => b - a));
    expect(fused.every((score) => score > 0 && score <= 1)).toBe(true);
  });
});

describe("page-level fusion", () => {
  it("collapses each arm to its pages, re-ranks 1..n and fuses by page", () => {
    // The guide's chunks 0/1 split across the vector arm; the code page floods it.
    const fused = fusePageReciprocalRanks(
      [
        [k("code/a.ts.md"), k("guide/b.md", 0), k("guide/b.md", 1), k("code/a.ts.md", 1)],
        [k("guide/b.md", 0), k("code/a.ts.md")],
      ],
      new Map([
        ["code/a.ts.md", "code" as const],
        ["guide/b.md", "guide" as const],
      ]),
      false,
    );
    // Page ranks in arm 1 (vector): code 1, guide 2. Arm 2 (fts): guide 1, code 2.
    // Guide 1/61 + 1/62; code (1/61 + 1/62) * 0.85 — the guide wins cleanly.
    expect(fused[0]).toEqual({ path: "guide/b.md", chunkIndex: 0, score: 1 / 61 + 1 / 62 });
    expect(fused[1]!.path).toBe("code/a.ts.md");
    expect(fused[1]!.chunkIndex).toBe(0);
  });

  it("reranks distinct pages 1..n per arm instead of retaining chunk ranks", () => {
    // [a#0, a#1, b#0] must give page b page-rank 2 (1/62), NOT chunk-rank 3 (1/63).
    const fused = fusePageReciprocalRanks(
      [[k("a.md", 0), k("a.md", 1), k("b.md", 0)]],
      new Map(),
      false,
    );
    expect(fused).toEqual([
      { path: "a.md", chunkIndex: 0, score: 1 / 61 },
      { path: "b.md", chunkIndex: 0, score: 1 / 62 },
    ]);
  });

  it("multiplies a code page by the gentle penalty and never boosts a guide above 1", () => {
    const arms = [[k("c.ts.md")]] as const;
    const kinds = new Map([["c.ts.md", "code" as const]]);
    const fused = fusePageReciprocalRanks(arms, kinds, false);
    expect(fused[0]!.score).toBeCloseTo((1 / 61) * CODE_PAGE_MULTIPLIER, 15);
    // Identifier queries neutralize the multiplier.
    expect(fusePageReciprocalRanks(arms, kinds, true)[0]!.score).toBe(1 / 61);
    // A page without stored kind (legacy metadata) is never penalized.
    expect(fusePageReciprocalRanks(arms, new Map(), false)[0]!.score).toBe(1 / 61);
    const normalized = normalizedRrfScore(fused[0]!.score, 1);
    expect(normalized).toBeGreaterThan(0);
    expect(normalized).toBeLessThanOrEqual(1);
  });

  it("returns the page's best single-arm chunk, ties preferring the vector arm then chunkIndex", () => {
    const fused = fusePageReciprocalRanks(
      [[k("p.md", 3), k("p.md", 1)], [k("p.md", 2)]],
      new Map(),
      false,
    );
    // Vector arm rank 1 was chunk 3; the fts arm rank 1 was chunk 2. Best single-arm rank is a
    // tie (both rank 1): the vector arm wins, so chunk 3 is the representative.
    expect(fused).toEqual([{ path: "p.md", chunkIndex: 3, score: 1 / 61 + 1 / 61 }]);
    const sameArm = fusePageReciprocalRanks([[k("p.md", 3), k("p.md", 1)]], new Map(), false);
    // Inside one arm the better (earlier) rank wins; an equal-rank duplicate cannot exist, so
    // the smaller chunkIndex of the best rank is chunk 3 (its rank-1 position).
    expect(sameArm).toEqual([{ path: "p.md", chunkIndex: 3, score: 1 / 61 }]);
  });

  it("keeps chunk-level fusion available for documentId, exact-file and row-filtered searches", () => {
    expect(isPageLevelSearch({ documentId: null, pathPrefix: null, rowFiltered: false })).toBe(
      true,
    );
    expect(isPageLevelSearch({ documentId: "d1", pathPrefix: null, rowFiltered: false })).toBe(
      false,
    );
    expect(isPageLevelSearch({ documentId: null, pathPrefix: "code/", rowFiltered: false })).toBe(
      false,
    );
    expect(isPageLevelSearch({ documentId: null, pathPrefix: null, rowFiltered: true })).toBe(
      false,
    );
  });
});

describe("near-duplicate suppression", () => {
  const hits = (order: string[]): FusedChunk[] =>
    order.map((path, at) => ({ path, chunkIndex: 0, score: 1 / (61 + at) }));

  it("drops a later page whose 5-word shingles overlap a kept page at least 0.6 of the smaller set", () => {
    const kept = hits(["a.md", "b.md"]);
    const texts = new Map([
      [
        "a.md",
        "replace the furnace filter every ninety days because the blower struggles in winter",
      ],
      [
        "b.md",
        "replace the furnace filter every ninety days because the blower struggles in summer",
      ],
    ]);
    const out = suppressNearDuplicates(kept, texts, new Map(), false);
    expect(out.map((hit) => hit.path)).toEqual(["a.md"]);
    // Order independence of the direction: the same pair reversed also collapses to one.
    const reversed = suppressNearDuplicates(hits(["b.md", "a.md"]), texts, new Map(), false);
    expect(reversed.map((hit) => hit.path)).toEqual(["b.md"]);
  });

  it("keeps pages below the overlap threshold and skips suppression for identifier queries", () => {
    const kept = hits(["a.md", "b.md"]);
    const texts = new Map([
      ["a.md", "water tomato plants deeply in the morning sun"],
      ["b.md", "totally unrelated prose about mountain biking trails today"],
    ]);
    expect(suppressNearDuplicates(kept, texts, new Map(), false)).toHaveLength(2);
    // Two near-identical pages are kept verbatim when the query is an identifier.
    const near = new Map([
      ["a.md", "retry the checkout payment with the same card token"],
      ["b.md", "retry the checkout payment with the same card token now"],
    ]);
    expect(suppressNearDuplicates(kept, near, new Map(), true)).toHaveLength(2);
  });

  it("never lets a code page suppress a guide page", () => {
    const kept = hits(["code.md", "guide.md"]);
    const texts = new Map([
      ["code.md", "export function retryCheckoutPayment with the same idempotency key"],
      ["guide.md", "export function retryCheckoutPayment with the same idempotency key"],
    ]);
    const kinds = new Map([
      ["code.md", "code" as const],
      ["guide.md", "guide" as const],
    ]);
    expect(suppressNearDuplicates(kept, texts, kinds, false).map((hit) => hit.path)).toEqual([
      "code.md",
      "guide.md",
    ]);
  });

  it("emits only true 5-word shingles (never 1..4-word suffixes that cause false duplicates)", () => {
    const kept = hits(["a.md", "b.md"]);
    // Only the last 3 words overlap: true 5-word shingle overlap is 0.0, never 3/5 = 0.6.
    const texts = new Map([
      ["a.md", "alpha beta shared final words"],
      ["b.md", "gamma delta shared final words"],
    ]);
    expect(suppressNearDuplicates(kept, texts, new Map(), false).map((hit) => hit.path)).toEqual([
      "a.md",
      "b.md",
    ]);
  });

  it("splits underscores identically to Rust alphanumeric tokenization", () => {
    const kept = hits(["a.md", "b.md"]);
    const texts = new Map([
      ["a.md", "foo_bar baz qux quux corge"],
      ["b.md", "foo bar baz qux quux corge"],
    ]);
    expect(suppressNearDuplicates(kept, texts, new Map(), false).map((hit) => hit.path)).toEqual([
      "a.md",
    ]);
  });
});
