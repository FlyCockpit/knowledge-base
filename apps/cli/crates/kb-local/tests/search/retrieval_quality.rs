//! The shared retrieval-quality corpus through the real build and
//! search pipeline (TS twin `index-file/retrieval-quality.test.ts`; the real
//! Gemma lane is `qwen_model::gemma_retrieval_quality`).
#[path = "../support/retrieval.rs"]
mod retrieval;
#[path = "../support/search_fixture.rs"]
mod search_support;
use kb_client::types::SearchMode;
use kb_local::index_format::IndexQuantization;
use search_support::Fixture;

fn assert_lane(score: &retrieval::Score, c: &serde_json::Value, lane: &str) {
    let (h1, h3, k1) = retrieval::thresholds(c, lane);
    assert!(
        score.semantic_hit1 >= h1 && score.semantic_hit3 >= h3 && score.keyword_hit1 >= k1,
        "{lane}: {score}"
    );
}

#[tokio::test]
async fn hybrid_replay_of_the_recorded_vector_ranking_keeps_semantic_hits_first() {
    let c = retrieval::retrieval_corpus();
    let f = Fixture::new(retrieval::paths(&c).len());
    retrieval::publish_corpus(&f, &c);
    retrieval::build_hybrid(&f, async |_, texts| {
        Ok(texts
            .iter()
            .map(|t| retrieval::replay_document(&c, t))
            .collect())
    })
    .await;
    let score = retrieval::score(
        &f,
        &c,
        async |_, q| Ok(retrieval::replay_query(&c, q)),
        SearchMode::Hybrid,
    )
    .await;
    assert_lane(&score, &c, "replay");
}

#[tokio::test]
async fn lexical_only_keyword_queries_rank_their_note_first() {
    let c = retrieval::retrieval_corpus();
    let f = Fixture::new(2);
    retrieval::publish_corpus(&f, &c);
    retrieval::build_lexical_only(&f).await;
    let score = retrieval::score(
        &f,
        &c,
        async |_, _| -> Result<Vec<f64>, kb_local::StoreError> {
            panic!("a lexical generation never embeds the query")
        },
        SearchMode::Lexical,
    )
    .await;
    assert_lane(&score, &c, "lexical");
}

// Multi-chunk corpus (`multiChunk` fixture section; TS twin
// `index-file/retrieval-quality.test.ts` "multi-chunk corpus"). Both lanes are
// RED on today's chunk-level RRF: it splits a page across chunks, lets chunks
// of the long code/locale pages crowd the top 10, and returns more than one
// hit per page. They go green with the page-level ranking (subtasks 2-4).
async fn multi_chunk_lane(f: &Fixture, mc: &retrieval::MultiChunk) -> retrieval::MultiChunkScore {
    let job = f.set("retrieval-profile-0001");
    f.settle_companion(&job.generation_id).await;
    let a = f
        .store
        .claim_generation(&job.generation_id, std::time::Duration::from_secs(600))
        .expect("claim");
    let b = f
        .store
        .build_generation(
            a,
            async |_, texts| {
                texts
                    .iter()
                    .map(|t| mc.replay_chunk_text(t))
                    .collect::<Result<Vec<_>, _>>()
            },
            &mut |_| Ok(()),
        )
        .await
        .expect("build");
    assert!(f.store.activate_built(b).expect("activate"));
    // The context queries never entered the frozen vector ranking (the analog
    // guide's queries are lexical cases); their embed returns a zero vector,
    // which the search degrades to the lexical arm only — exactly the lane
    // that can rank a query the vector arm never embedded.
    let ranked: std::collections::BTreeSet<&str> =
        mc.chunk_ranking.iter().map(|(q, _)| q.as_str()).collect();
    mc.score(f, async |_, q| {
        if ranked.contains(q) {
            Ok(mc.multi_chunk_query(q))
        } else {
            Ok(vec![0.; mc.chunk_count()])
        }
    })
    .await
}

#[tokio::test]
async fn multi_chunk_hybrid_keeps_an_accepted_guide_in_the_top_3_with_one_hit_per_page() {
    // Both quantizations of the shared vector file must reproduce the recorded
    // order: one-hot replay vectors are unit vectors, so int8 rounding must
    // not reorder them (the TS twin asserts both lanes over one built index).
    for q in [
        IndexQuantization::Int8,
        IndexQuantization::BinaryInt8Rescore,
    ] {
        let c = retrieval::retrieval_corpus();
        let mc = retrieval::MultiChunk::new(&c);
        let f = Fixture::new(mc.chunk_count());
        f.store.set_index_quantization_for_tests(q);
        retrieval::publish_multi_chunk(&f, &mc);
        let score = multi_chunk_lane(&f, &mc).await;
        score.assert_green(&mc, true, q.as_str());
    }
}

#[tokio::test]
async fn multi_chunk_lexical_ranks_exact_code_pages_first() {
    let c = retrieval::retrieval_corpus();
    let mc = retrieval::MultiChunk::new(&c);
    let f = Fixture::new(2);
    retrieval::publish_multi_chunk(&f, &mc);
    retrieval::build_lexical_only(&f).await;
    let score = mc.score_lexical(&f).await;
    score.assert_green(&mc, false, "lexical");
}
