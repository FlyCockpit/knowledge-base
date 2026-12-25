/** Hybrid fusion: score = Σ 1/(RRF_K + rank1), rank1 starting at 1 (first weight 1/61). */
import type { PageKind } from "./structured";

export const RRF_K = 60;
export const HYBRID_CANDIDATES_PER_ARM = 80;
/** Guide-only candidates reserved per arm on top of the general pool (page-level ranking). */
export const GUIDE_CANDIDATES_PER_ARM = 40;
/**
 * Bumped whenever the fusion policy changes (page collapse, code multiplier). Structured-search
 * cursors bind it, so a deploy that changes ranking refuses stale cursors cleanly instead of
 * silently paging a different order.
 */
export const RANKING_POLICY_VERSION = 1;
/**
 * Gentle penalty for code pages: a code page's fused score is multiplied by this factor so a
 * guide page of equal arm agreement outranks it, never the reverse. Guides are never boosted,
 * the normalized score stays within (0, 1], and identifier queries disable the multiplier.
 */
export const CODE_PAGE_MULTIPLIER = 0.85;
/** Near-dupe suppression: shingle overlap (of the smaller set) at or above this is a duplicate. */
const NEAR_DUPLICATE_SHINGLE_OVERLAP = 0.6;

/**
 * The score a hit carries in replies, in (0, 1]: the fused RRF sum divided by its maximum
 * for the arms that ran (rank 1 in each), i.e. `rrf * 61 / arms`. 1 means ranked first by every
 * arm; a hybrid hit found by one arm alone scores at most 0.5. It orders exactly like the fused
 * sum and measures rank agreement, not calibrated relevance. Same float operations as the CLI.
 */
export function normalizedRrfScore(rrf: number, arms: 1 | 2): number {
  return (rrf * (RRF_K + 1)) / arms;
}

export type ChunkKey = { path: string; chunkIndex: number };
export type FusedChunk = ChunkKey & { score: number };

/** Bytewise UTF-8 order, independent of database collation and JS UTF-16 code units. */
export function comparePaths(a: string, b: string): number {
  return Buffer.compare(Buffer.from(a, "utf8"), Buffer.from(b, "utf8"));
}

function compareChunkKeys(a: ChunkKey, b: ChunkKey): number {
  return comparePaths(a.path, b.path) || a.chunkIndex - b.chunkIndex;
}

/**
 * Arms are already ordered best-first. A chunk appearing in several arms is one fused hit whose
 * score adds each arm's contribution in arm order; a duplicate inside one arm keeps its best rank.
 * Ties break by path then chunkIndex so the ranking is total and stable.
 */
export function fuseReciprocalRanks(arms: readonly (readonly ChunkKey[])[]): FusedChunk[] {
  const fused = new Map<string, FusedChunk>();
  for (const arm of arms) {
    const seen = new Set<string>();
    let rank = 0;
    for (const candidate of arm) {
      const key = `${candidate.chunkIndex}\0${candidate.path}`;
      if (seen.has(key)) continue;
      seen.add(key);
      rank += 1;
      const contribution = 1 / (RRF_K + rank);
      const prior = fused.get(key);
      if (prior) prior.score += contribution;
      else
        fused.set(key, {
          path: candidate.path,
          chunkIndex: candidate.chunkIndex,
          score: contribution,
        });
    }
  }
  return [...fused.values()].sort((a, b) => b.score - a.score || compareChunkKeys(a, b));
}

type PageState = {
  path: string;
  /** Best per-arm page rank (1-based over distinct pages in that arm) and its best chunk. */
  armRank: Array<{ rank: number; chunkIndex: number } | null>;
  /** The representative chunk: best single-arm page rank, ties vector arm, then smaller chunkIndex. */
  best: { arm: number; rank: number; chunkIndex: number } | null;
  /** First pass: max 1/(RRF_K + page rank) per arm, summed. */
  rrf: number;
};

type BestChunk = { arm: number; rank: number; chunkIndex: number };

function betterRepresentative(a: BestChunk | null, b: BestChunk): boolean {
  if (a === null) return true;
  if (b.rank !== a.rank) return b.rank < a.rank;
  if (b.arm !== a.arm) return b.arm < a.arm;
  return b.chunkIndex < a.chunkIndex;
}

/**
 * Page-level fusion (the ranking policy of the current `RANKING_POLICY_VERSION`): each arm's
 * chunk ranking is collapsed to distinct pages first (keeping each page's best chunk in that
 * arm) and assigned 1-based page ranks `1..n` per arm, then fused by page with Σ 1/(RRF_K + rank).
 * A code page's fused score is multiplied by `CODE_PAGE_MULTIPLIER` (identifier queries
 * neutralize it; legacy metadata without a kind is never penalized). The returned chunk of a
 * page is its best single-arm chunk — equal best page rank prefers the vector arm, then the
 * smaller chunkIndex — so the citation window is the passage an arm actually ranked, never a
 * fused synthetic.
 *
 * `arms` is `[vector, fts]` (or `[fts]` alone); `kindByPath` supplies page kinds. Ties after
 * the multiplier break by path bytes so the order is total and stable.
 */
export function fusePageReciprocalRanks(
  arms: readonly (readonly ChunkKey[])[],
  kindByPath: ReadonlyMap<string, PageKind | null>,
  identifierQuery: boolean,
): FusedChunk[] {
  const pages = new Map<string, PageState>();
  arms.forEach((arm, armAt) => {
    const seenPages = new Set<string>();
    let pageRank = 0;
    for (const candidate of arm) {
      if (seenPages.has(candidate.path)) continue;
      seenPages.add(candidate.path);
      pageRank += 1;
      let page = pages.get(candidate.path);
      if (!page) {
        page = { path: candidate.path, armRank: arms.map(() => null), best: null, rrf: 0 };
        pages.set(candidate.path, page);
      }
      page.armRank[armAt] = { rank: pageRank, chunkIndex: candidate.chunkIndex };
      if (
        betterRepresentative(page.best, {
          arm: armAt,
          rank: pageRank,
          chunkIndex: candidate.chunkIndex,
        })
      )
        page.best = { arm: armAt, rank: pageRank, chunkIndex: candidate.chunkIndex };
    }
  });
  for (const page of pages.values())
    for (const arm of page.armRank) if (arm) page.rrf += 1 / (RRF_K + arm.rank);
  return [...pages.values()]
    .map((page) => {
      const kind = kindByPath.get(page.path);
      const score =
        kind === "code" && !identifierQuery ? page.rrf * CODE_PAGE_MULTIPLIER : page.rrf;
      const best = page.best!;
      return { path: page.path, chunkIndex: best.chunkIndex, score };
    })
    .sort((a, b) => b.score - a.score || comparePaths(a.path, b.path));
}

/**
 * Five-word shingles of `text` (lowercase, every `[\p{Alphabetic}\p{N}]+` run — matching Rust
 * `char::is_alphanumeric()`, splitting on `_`), as one string set. When there are at least 5
 * words, only true 5-word windows are emitted (never shorter trailing suffixes); a text with
 * 1..4 words contributes a single shingle of all its words; an empty text produces an empty set.
 */
function shingleSet(text: string): Set<string> {
  const words = [...text.toLowerCase().matchAll(/[\p{Alphabetic}\p{N}]+/gu)].map((m) => m[0]);
  const set = new Set<string>();
  if (words.length === 0) return set;
  if (words.length < 5) {
    set.add(words.join(" "));
    return set;
  }
  for (let at = 0; at <= words.length - 5; at++) {
    set.add(words.slice(at, at + 5).join(" "));
  }
  return set;
}

/**
 * Deterministic near-duplicate suppression over the full fused list, before any cursor paging:
 * a hit whose 5-word shingles share >= 0.6 of the smaller set with an already-kept hit is
 * dropped, walking the list best-first. A code page never suppresses a guide page (the guide is
 * the more useful citation), and identifier/exact queries skip suppression entirely. `kinds`
 * supplies page kinds; a path with no entry is treated as neutral (it can be suppressed and can
 * suppress).
 */
export function suppressNearDuplicates(
  hits: readonly FusedChunk[],
  texts: ReadonlyMap<string, string>,
  kinds: ReadonlyMap<string, PageKind | null>,
  identifierQuery: boolean,
): FusedChunk[] {
  if (identifierQuery || hits.length < 2) return [...hits];
  const kept: FusedChunk[] = [];
  const keptShingles: Array<Set<string> | null> = [];
  for (const hit of hits) {
    const kind = kinds.get(hit.path);
    const shingles = texts.has(hit.path) ? shingleSet(texts.get(hit.path)!) : null;
    let duplicate = false;
    for (let at = 0; at < kept.length && !duplicate; at++) {
      const other = keptShingles[at];
      if (!other || other.size === 0 || shingles === null || shingles.size === 0) continue;
      // A code page never suppresses a guide page: the guide is the more useful citation.
      if (kind === "guide" && kinds.get(kept[at]!.path) === "code") continue;
      const [small, large] = other.size <= shingles.size ? [other, shingles] : [shingles, other];
      let shared = 0;
      for (const shingle of small) if (large.has(shingle)) shared++;
      if (shared / small.size >= NEAR_DUPLICATE_SHINGLE_OVERLAP) duplicate = true;
    }
    if (duplicate) continue;
    kept.push(hit);
    keptShingles.push(shingles);
  }
  return kept;
}

/**
 * Whether this query runs the page-level policy: page collapse, near-duplicate suppression and
 * the code multiplier are skipped for documentId, exact-file pathPrefix, row-filtered structured
 * and queryless searches (their single document/row results need no page semantics).
 */
export function isPageLevelSearch(input: {
  documentId: string | null;
  pathPrefix: string | null;
  rowFiltered: boolean;
}): boolean {
  return input.documentId === null && input.pathPrefix === null && !input.rowFiltered;
}
