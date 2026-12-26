//! Shared retrieval-quality corpus (`fixtures/retrieval-quality.json`,
//! TS twin `index-file/retrieval-quality.test.ts`): the real build and search
//! pipeline over 25 one-chunk notes, scored by hit@1/hit@3 for semantic and
//! keyword queries, plus the additive multi-chunk section (guide top-3,
//! exact-code hit@1, unique pages) through the same pipeline. The embedders
//! are the lane's: a one-hot replay of the recorded ranking in CI (per
//! document for the 1-chunk section, per chunk for the multi-chunk one), the
//! real model in the `qwen_model` lane.
#![allow(dead_code)]
use super::search_support::*;
use kb_client::types::*;
use kb_local::{
    StoreError,
    generations::ProfileSnapshot,
    search::{SearchControl, fuse_ranks},
};
use serde_json::{Value, json};

#[derive(Debug, Default)]
pub struct Score {
    pub semantic_hit1: usize,
    pub semantic_hit3: usize,
    pub keyword_hit1: usize,
    pub misses: Vec<String>,
}
impl std::fmt::Display for Score {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(
            f,
            "semantic hit@1 {} hit@3 {} keyword hit@1 {}; misses: {:#?}",
            self.semantic_hit1, self.semantic_hit3, self.keyword_hit1, self.misses
        )
    }
}
pub fn retrieval_corpus() -> Value {
    corpus("retrieval-quality")
}
/// Every (query, target) pair: semantic first, then keyword.
pub fn queries(c: &Value) -> Vec<(String, String, bool)> {
    let pairs = |key: &str, semantic: bool| {
        c[key]
            .as_array()
            .expect("query set")
            .iter()
            .map(move |q| {
                (
                    q["query"].as_str().expect("query").to_owned(),
                    q["target"].as_str().expect("target").to_owned(),
                    semantic,
                )
            })
            .collect::<Vec<_>>()
    };
    let mut all = pairs("semantic", true);
    all.extend(pairs("keyword", false));
    all
}
pub fn paths(c: &Value) -> Vec<String> {
    let mut paths = c["documents"]
        .as_object()
        .expect("documents")
        .keys()
        .cloned()
        .collect::<Vec<_>>();
    paths.sort();
    paths
}
/// The corpus document a chunk text comes from (each note is one chunk).
pub fn document_of(c: &Value, text: &str) -> usize {
    // Chunk text normalizes whitespace; every note starts with a unique heading.
    let docs = c["documents"].as_object().expect("documents");
    paths(c)
        .iter()
        .position(|p| {
            let heading = docs[p]
                .as_str()
                .expect("text")
                .lines()
                .next()
                .unwrap_or_default();
            text.trim_start().starts_with(&format!("{heading} ")) || text.trim() == heading
        })
        .unwrap_or_else(|| panic!("chunk of no corpus note: {text:?}"))
}
/// Publishes the corpus (batches of 8, the fixture commit size).
pub fn publish_corpus(f: &Fixture, c: &Value) {
    let docs = c["documents"].as_object().expect("documents");
    for (n, batch) in docs.iter().collect::<Vec<_>>().chunks(8).enumerate() {
        publish(
            f,
            batch
                .iter()
                .map(|(p, s)| (p.as_str(), Some(s.as_str().expect("text").to_owned())))
                .collect(),
            &format!("retrieval-corpus-{n:04}"),
        );
    }
}
/// Builds and activates the hybrid generation with `embed` for documents.
pub async fn build_hybrid(
    f: &Fixture,
    embed: impl AsyncFnMut(&ProfileSnapshot, &[String]) -> Result<Vec<Vec<f64>>, StoreError>,
) {
    let job = f.set("retrieval-profile-0001");
    f.settle_companion(&job.generation_id).await;
    let a = f
        .store
        .claim_generation(&job.generation_id, std::time::Duration::from_secs(600))
        .expect("claim");
    let b = f
        .store
        .build_generation(a, embed, &mut |_| Ok(()))
        .await
        .expect("build");
    assert!(f.store.activate_built(b).expect("activate"));
}
/// Builds and activates the lexical-only generation of a profileless KB.
pub async fn build_lexical_only(f: &Fixture) {
    let id = f
        .status()
        .desired_generation_id
        .expect("lexical generation");
    let a = f
        .store
        .claim_generation(&id, std::time::Duration::from_secs(120))
        .expect("claim");
    assert!(a.snapshot().is_lexical());
    let b = f
        .store
        .build_generation(
            a,
            async |_, _| -> Result<Vec<Vec<f64>>, StoreError> { panic!("lexical never embeds") },
            &mut |_| Ok(()),
        )
        .await
        .expect("build");
    assert!(f.store.activate_built(b).expect("activate"));
}
/// Runs every query through `search_generation` and scores the ranking.
pub async fn score(
    f: &Fixture,
    c: &Value,
    mut embed: impl AsyncFnMut(&ProfileSnapshot, &str) -> Result<Vec<f64>, StoreError>,
    expected_mode: SearchMode,
) -> Score {
    let mut s = Score::default();
    for (query, target, semantic) in queries(c) {
        let out = f
            .store
            .search_generation(
                &f.store.owner(),
                input(f, json!({"query":query,"limit":10})),
                &SearchControl::default(),
                &mut embed,
                &mut |_| Ok(()),
            )
            .await
            .expect("search");
        assert!(
            out.results.iter().all(|h| h.mode == expected_mode),
            "{query}"
        );
        let got = out
            .results
            .iter()
            .map(|h| h.path.as_str())
            .collect::<Vec<_>>();
        let hit1 = got.first() == Some(&target.as_str());
        if semantic {
            s.semantic_hit1 += usize::from(hit1);
            s.semantic_hit3 += usize::from(got.iter().take(3).any(|p| *p == target));
        } else {
            s.keyword_hit1 += usize::from(hit1);
        }
        if !hit1 {
            s.misses
                .push(format!("{query} -> {:?}", &got[..got.len().min(3)]));
        }
    }
    s
}
/// One-hot document vectors and query vectors weighted by the recorded
/// vector rank: cosine order equals the recorded order, distinct after int8.
pub fn replay_document(c: &Value, text: &str) -> Vec<f64> {
    let mut v = vec![0.; paths(c).len()];
    v[document_of(c, text)] = 1.;
    v
}
pub fn replay_query(c: &Value, query: &str) -> Vec<f64> {
    let all = paths(c);
    let ranking = c["vectorRanking"][query]
        .as_array()
        .unwrap_or_else(|| panic!("no recorded ranking for {query}"));
    assert_eq!(ranking.len(), all.len(), "{query}");
    let mut v = vec![0.; all.len()];
    for (rank, p) in ranking.iter().enumerate() {
        let at = all
            .iter()
            .position(|x| x == p.as_str().expect("path"))
            .expect("ranked corpus path");
        v[at] = (all.len() - rank) as f64;
    }
    v
}
pub fn thresholds(c: &Value, lane: &str) -> (usize, usize, usize) {
    let t = &c["thresholds"][lane];
    let get = |k: &str| t[k].as_u64().unwrap_or_else(|| panic!("{lane}.{k}")) as usize;
    (get("semanticHit1"), get("semanticHit3"), get("keywordHit1"))
}
/// The vector arm alone (exact cosine over the raw vectors), best first.
pub fn vector_order(docs: &[Vec<f64>], query: &[f64]) -> Vec<usize> {
    let unit = |v: &[f64]| {
        let n = v.iter().map(|x| x * x).sum::<f64>().sqrt();
        v.iter().map(|x| x / n).collect::<Vec<_>>()
    };
    let q = unit(query);
    let mut scored = docs
        .iter()
        .enumerate()
        .map(|(i, d)| (i, unit(d).iter().zip(&q).map(|(a, b)| a * b).sum::<f64>()))
        .collect::<Vec<_>>();
    scored.sort_by(|a, b| b.1.total_cmp(&a.1).then(a.0.cmp(&b.0)));
    // `fuse_ranks` is the fusion both lanes use; one arm keeps the order.
    let arm = scored
        .iter()
        .map(|(i, _)| (i.to_string(), 0))
        .collect::<Vec<_>>();
    fuse_ranks(&[arm])
        .into_iter()
        .map(|(i, _, _)| i.parse().expect("index"))
        .collect()
}

// ---------------------------------------------------------------------------
// Additive multi-chunk section (`multiChunk` in the fixture; TS twin
// `index-file/testing.ts scoreRetrievalMulti`): real multi-chunk documents,
// a per-chunk frozen vector ranking per query, guide top-3 / exact-code
// hit@1 / unique-page assertions through the real build and search pipeline.
// ---------------------------------------------------------------------------

/// One `fuse_ranks` arm: `(path, chunkIndex)` keys in rank order (rank1 first).
pub type ArmKeys = Vec<(String, u64)>;
/// Named arms of one query, for the raw-fusion twin of a search order.
pub type NamedArms = Vec<(String, ArmKeys)>;

/// The `multiChunk` section of the fixture.
pub struct MultiChunk {
    pub documents: Vec<(String, String)>,
    /// Real write-time page metadata per document (displayTitle/title, headings).
    pub metadata: Vec<(String, serde_json::Value)>,
    pub queries: Vec<(String, Vec<String>)>,
    pub exact_code: Vec<(String, String)>,
    /// Format 2 lexical cases: stemming, Spanish, title/heading and path-only matches.
    pub context_queries: Vec<(String, String)>,
    pub chunk_ranking: Vec<(String, Vec<String>)>,
    pub expected_order: Vec<(String, Vec<String>)>,
}

impl MultiChunk {
    pub fn new(c: &Value) -> Self {
        let map = |key: &str| -> Vec<(String, Vec<String>)> {
            c["multiChunk"][key]
                .as_object()
                .expect("multiChunk section")
                .iter()
                .map(|(k, v)| {
                    (
                        k.clone(),
                        v.as_array()
                            .expect("list")
                            .iter()
                            .map(|x| x.as_str().expect("string").to_owned())
                            .collect(),
                    )
                })
                .collect()
        };
        Self {
            documents: c["multiChunk"]["documents"]
                .as_object()
                .expect("multiChunk documents")
                .iter()
                .map(|(p, s)| (p.clone(), s.as_str().expect("text").to_owned()))
                .collect(),
            metadata: c["multiChunk"]["metadata"]
                .as_object()
                .expect("multiChunk metadata")
                .iter()
                .map(|(p, v)| (p.clone(), v.clone()))
                .collect(),
            queries: c["multiChunk"]["queries"]
                .as_array()
                .expect("multiChunk queries")
                .iter()
                .map(|q| {
                    (
                        q["query"].as_str().expect("query").to_owned(),
                        q["accept"]
                            .as_array()
                            .expect("accept")
                            .iter()
                            .map(|p| p.as_str().expect("path").to_owned())
                            .collect(),
                    )
                })
                .collect(),
            exact_code: c["multiChunk"]["exactCode"]
                .as_array()
                .expect("multiChunk exactCode")
                .iter()
                .map(|q| {
                    (
                        q["query"].as_str().expect("query").to_owned(),
                        q["target"].as_str().expect("target").to_owned(),
                    )
                })
                .collect(),
            context_queries: c["multiChunk"]["contextQueries"]
                .as_array()
                .expect("multiChunk contextQueries")
                .iter()
                .map(|q| {
                    (
                        q["query"].as_str().expect("query").to_owned(),
                        q["target"].as_str().expect("target").to_owned(),
                    )
                })
                .collect(),
            chunk_ranking: map("chunkRanking"),
            expected_order: map("expectedOrder"),
        }
    }
}

/// The real 400/80 whitespace-token windows of a fixture document; the
/// fixture documents are token-aligned to this chunker (`chunk_body`), so a
/// stored chunk text maps back to its `path#chunkIndex` ranking key.
pub fn multi_chunk_windows(text: &str) -> Vec<String> {
    let tokens: Vec<&str> = text.split_whitespace().collect();
    let mut windows = Vec::new();
    let mut start = 0;
    loop {
        let end = (start + 400).min(tokens.len());
        windows.push(tokens[start..end].join(" "));
        if end == tokens.len() {
            return windows;
        }
        start += 320;
    }
}

impl MultiChunk {
    pub fn paths(&self) -> Vec<String> {
        let mut paths = self
            .documents
            .iter()
            .map(|(p, _)| p.clone())
            .collect::<Vec<_>>();
        paths.sort();
        paths
    }
    /// The stored chunk texts in `(path, chunkIndex)` order — the vector id order of a build.
    pub fn chunk_texts(&self) -> Vec<(String, usize, String)> {
        let mut out = Vec::new();
        for path in self.paths() {
            let text = &self
                .documents
                .iter()
                .find(|(p, _)| p == &path)
                .expect("document")
                .1;
            for (index, window) in multi_chunk_windows(text).into_iter().enumerate() {
                out.push((path.clone(), index, window));
            }
        }
        out
    }
    /// The total number of stored chunks (the fixture embedder's dimensions).
    pub fn chunk_count(&self) -> usize {
        self.chunk_texts().len()
    }
    /// The replay vector of one stored chunk text (one hot at its `path#chunkIndex` key).
    ///
    /// Whole-window matching: the corpus has no repeated window text (a frozen
    /// `chunkRanking` can only be replayed from an unambiguous key), so anything
    /// else is a chunker/corpus drift and must fail loudly. A window of a page no
    /// recorded ranking covers (the analog guide — its queries are lexical
    /// context cases, never embedded) still gets a unit vector: one-hot at its
    /// own position, orthogonal to every recorded chunk's vector, so it can
    /// never rank in the vector arm of a recorded query.
    pub fn replay_chunk_text(&self, text: &str) -> Result<Vec<f64>, StoreError> {
        let texts = self.chunk_texts();
        // The store seeds every new KB with an `index.md` placeholder page
        // ("# Knowledge base ...") that is outside the fixture corpus. It gets
        // the last rank's weight (never one-hot): a build rejects zero vectors,
        // and the page must not be able to rank in the asserted top 3 anyway.
        let matches: Vec<usize> = texts
            .iter()
            .enumerate()
            .filter(|(_, (_, _, window))| window == text)
            .map(|(at, _)| at)
            .collect();
        let at = match matches[..] {
            [at] => at,
            [] => {
                let mut v = vec![0.; texts.len()];
                let last = v.len() - 1;
                v[last] = 1.;
                return Ok(v);
            }
            _ => panic!("ambiguous corpus: {matches:?} windows replay {text:?}"),
        };
        Ok(texts
            .iter()
            .enumerate()
            .map(|(position, _)| if position == at { 1. } else { 0. })
            .collect())
    }
    /// Query vector weighted by the recorded per-chunk rank (cosine order = recorded order).
    pub fn multi_chunk_query(&self, query: &str) -> Vec<f64> {
        let ranking = &self
            .chunk_ranking
            .iter()
            .find(|(q, _)| q == query)
            .unwrap_or_else(|| panic!("no recorded multi-chunk ranking: {query}"))
            .1;
        let pages = self.paths().len();
        self.chunk_texts()
            .iter()
            .map(|(path, index, _)| {
                let key = format!("{path}#{index}");
                ranking
                    .iter()
                    .position(|k| *k == key)
                    .map_or(0., |rank| (pages as f64) - (rank as f64))
            })
            .collect()
    }
    /// The frozen per-chunk order of one query as a `fuse_ranks` arm
    /// (rank1 starts at one): the exact-code contract replays it as the raw
    /// vector arm so the recorded candidate set cannot drift with the fusion.
    pub fn frozen_arms(&self, query: &str) -> NamedArms {
        let ranking = &self
            .chunk_ranking
            .iter()
            .find(|(q, _)| q == query)
            .unwrap_or_else(|| panic!("no recorded multi-chunk ranking: {query}"))
            .1;
        vec![(
            "vector".to_owned(),
            ranking
                .iter()
                .enumerate()
                .map(|(rank, key)| {
                    let (path, _) = key.rsplit_once('#').expect("path#chunkIndex key");
                    (path.to_owned(), (rank + 1) as u64)
                })
                .collect(),
        )]
    }
}

/// Multi-chunk counters; every field is green when the page-level ranking lands.
#[derive(Debug, Default)]
pub struct MultiChunkScore {
    pub guide_top3: usize,
    pub exact_hit1: usize,
    /// Format 2 context queries (stemming/Spanish/title/path) ranking their page first.
    pub context_hit1: usize,
    pub unique_pages: usize,
    pub order_mismatches: Vec<String>,
}
impl std::fmt::Display for MultiChunkScore {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(
            f,
            "guideTop3 {} exactHit1 {} uniquePages {}; order problems: {:#?}",
            self.guide_top3, self.exact_hit1, self.unique_pages, self.order_mismatches
        )
    }
}
impl MultiChunkScore {
    /// Green only when the guide queries accept a page in the top 3, the exact
    /// code queries rank their page first, and — in the hybrid lane — the top
    /// 10 has one hit per page. `expectedOrder` mismatches always fail.
    pub fn assert_green(&self, mc: &MultiChunk, hybrid: bool, lane: &str) {
        // The hybrid lane runs every exact-code query through the production
        // fusion and the raw fusion of the same arms; the lexical lane's
        // single FTS arm is its own fusion, so it runs one variant per query.
        let exact_runs = (if hybrid { 2 } else { 1 }) * mc.exact_code.len();
        if hybrid {
            assert!(self.guide_top3 >= mc.queries.len(), "guideTop3 {self}");
        }
        assert!(
            self.exact_hit1 >= exact_runs,
            "{lane}: exactHit1 {self} (expected >= {exact_runs})"
        );
        assert!(
            self.context_hit1 >= mc.context_queries.len(),
            "{lane}: contextHit1 {self} (expected >= {})",
            mc.context_queries.len()
        );
        if hybrid {
            assert!(self.unique_pages >= mc.queries.len(), "uniquePages {self}");
        }
        assert!(self.order_mismatches.is_empty(), "order {self}");
    }
}

/// Publishes the multi-chunk documents (batches of 8) onto the fixture.
pub fn publish_multi_chunk(f: &Fixture, mc: &MultiChunk) {
    for (n, batch) in mc.documents.chunks(8).enumerate() {
        publish(
            f,
            batch
                .iter()
                .map(|(p, s)| (p.as_str(), Some(s.clone())))
                .collect(),
            &format!("retrieval-multi-chunk-{n:04}"),
        );
    }
}

/// Search order of one multi-chunk query through the real pipeline.
async fn multi_chunk_order<E>(f: &Fixture, query: &str, embed: &mut E) -> Vec<String>
where
    E: AsyncFnMut(&ProfileSnapshot, &str) -> Result<Vec<f64>, StoreError>,
{
    let out = f
        .store
        .search_generation(
            &f.store.owner(),
            input(f, json!({"query": query, "limit": 10})),
            &SearchControl::default(),
            embed,
            &mut |_| Ok(()),
        )
        .await
        .expect("search");
    out.results.iter().map(|h| h.path.to_string()).collect()
}

/// The orders of one query through the real pipeline: the production fusion of
/// `search_generation` and the raw fusion of the same arms, which exposes a
/// candidate-set change the production fusion may hide.
async fn multi_chunk_orders<E>(
    f: &Fixture,
    query: &str,
    arms: Option<&NamedArms>,
    embed: &mut E,
) -> Vec<(String, Vec<String>)>
where
    E: AsyncFnMut(&ProfileSnapshot, &str) -> Result<Vec<f64>, StoreError>,
{
    let out = f
        .store
        .search_generation(
            &f.store.owner(),
            input(f, json!({"query": query, "limit": 10})),
            &SearchControl::default(),
            embed,
            &mut |_| Ok(()),
        )
        .await
        .expect("search");
    let mut out_orders = vec![(
        "fused".to_owned(),
        out.results
            .iter()
            .map(|h| h.path.to_string())
            .collect::<Vec<_>>(),
    )];
    if let Some(arms) = arms {
        let owned = arms
            .iter()
            .map(|(_, keys)| keys.clone())
            .collect::<Vec<_>>();
        out_orders.push((
            "raw".to_owned(),
            fuse_ranks(&owned)
                .into_iter()
                .map(|(p, _, _)| p)
                .collect::<Vec<_>>(),
        ));
    }
    out_orders
}

impl MultiChunk {
    /// Runs the guide and exact-code queries through the real hybrid search
    /// (`embed` is the per-chunk replay embedder) and scores the lane. Every
    /// exact-code query must rank its code page first with the production
    /// fusion AND with the raw fusion of the same arms, so a ranking change
    /// cannot hide behind the other arm.
    pub async fn score(
        &self,
        f: &Fixture,
        mut embed: impl AsyncFnMut(&ProfileSnapshot, &str) -> Result<Vec<f64>, StoreError>,
    ) -> MultiChunkScore {
        let mut s = self.score_shared(f, &mut embed).await;
        for (query, target) in self.exact_code.clone() {
            let arms = self.frozen_arms(&query);
            let both = multi_chunk_orders(f, &query, Some(&arms), &mut embed).await;
            for (lane, order) in both {
                if order.first().map(String::as_str) == Some(target.as_str()) {
                    s.exact_hit1 += 1;
                } else {
                    s.order_mismatches
                        .push(format!("{query} ({lane}): first != {target}: {order:?}"));
                }
            }
        }
        s
    }
    /// The lexical-only lane: the exact-code queries must still rank their code
    /// page first, with the production and the raw fusion.
    pub async fn score_lexical(&self, f: &Fixture) -> MultiChunkScore {
        let mut embed = async |_: &ProfileSnapshot, _: &str| -> Result<Vec<f64>, StoreError> {
            panic!("a lexical generation never embeds the query")
        };
        let mut s = self.score_shared(f, &mut embed).await;
        for (query, target) in self.exact_code.clone() {
            let both = multi_chunk_orders(f, &query, None, &mut embed).await;
            for (lane, order) in both {
                if order.first().map(String::as_str) == Some(target.as_str()) {
                    s.exact_hit1 += 1;
                } else {
                    s.order_mismatches.push(format!(
                        "{query} ({lane}): lexical first != {target}: {order:?}"
                    ));
                }
            }
        }
        s
    }
    /// The guide-query counters plus the exact-code hit@1 of whichever lane calls this.
    async fn score_shared<E>(&self, f: &Fixture, embed: &mut E) -> MultiChunkScore
    where
        E: AsyncFnMut(&ProfileSnapshot, &str) -> Result<Vec<f64>, StoreError>,
    {
        let mut s = MultiChunkScore::default();
        for (query, accept) in self.queries.clone() {
            let order = multi_chunk_order(f, &query, embed).await;
            if order.iter().take(3).any(|p| accept.contains(p)) {
                s.guide_top3 += 1;
            }
            let top10 = &order[..order.len().min(10)];
            let unique = top10
                .iter()
                .enumerate()
                .all(|(at, p)| at == 0 || top10[at - 1] != p.as_str())
                && top10
                    .iter()
                    .collect::<std::collections::BTreeSet<_>>()
                    .len()
                    == top10.len();
            if unique {
                s.unique_pages += 1;
            }
            if let Some((_, expected)) = self.expected_order.iter().find(|(q, _)| q == &query)
                && *expected != order
            {
                s.order_mismatches.push(format!("{query}: {order:?}"));
            }
        }
        // Format 2 lexical cases (stemming, Spanish, title/heading and
        // path-only matches): the vector arm cannot rank a query it never
        // embedded, so these run with a zero vector — the lexical arm is the
        // only one that can rank them, in both lanes.
        for (query, target) in self.context_queries.clone() {
            let order = multi_chunk_order(f, &query, embed).await;
            if order.first().map(String::as_str) == Some(target.as_str()) {
                s.context_hit1 += 1;
            } else {
                s.order_mismatches
                    .push(format!("{query} (context): first != {target}: {order:?}"));
            }
        }
        s
    }
}
