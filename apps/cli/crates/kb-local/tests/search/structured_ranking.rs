//! The structured hybrid lane's ranking policy: the reserved guide arms run
//! here exactly as on the plain lane (TS runs both through `readHybridTask`),
//! and an exact filename query injects the code page first. Row-filtered
//! pages keep their chunk-level rows and still accept reserved guide
//! candidates (TS collects the reserved ids from the retained chunks).
#[path = "../support/search_fixture.rs"]
mod support;
use serde_json::json;
use support::*;

/// One guide (short prose) and one long code page; the code page has many
/// more chunks, so at chunk level its chunks would crowd the candidate pool.
const GUIDE: &str = "alpha alpha retry the checkout flow to recover a stuck payment.\n";
/// A symbol only the guide carries, so the reserved arm can rank it alone.
const GUIDE_ONLY: &str = "retrypaymenttoken";
const CODE: &str =
    "---\ntitle: retry internals\nkind: code\n---\nalpha retry internals ts module header\n";

fn code_body() -> String {
    // Many distinct code lines: the page chunks into several chunks, none of
    // which matches the guide-only symbol.
    (0..24)
        .map(|i| format!("alpha line {i} does internal work {i}\n"))
        .collect()
}

async fn setup() -> Fixture {
    let f = Fixture::new(2);
    let mut code = code_body();
    code.push_str("fn unused_placeholder() {}\n");
    publish(
        &f,
        vec![
            (
                "retry-guide.md",
                Some(format!(
                    "---\ntitle: retry guide\n---\n| n | note |\n|---|---|\n| 1 | alpha row |\n{GUIDE}{GUIDE_ONLY}"
                )),
            ),
            ("retry-internals.ts.md", Some(format!("{CODE}{code}"))),
        ],
        "structured-reserved-publish-001",
    );
    ready(&f).await;
    f
}

#[tokio::test]
async fn structured_row_filtered_lane_recovers_starved_guide_pages() {
    let f = setup().await;
    // Both pages carry table rows, so the row filter retains a chunk of each:
    // the general candidates come from the matched code chunks, and the
    // reserved guide arm can still admit the guide chunk (the guide ids are
    // collected only from the retained chunks, exactly as on the server).
    publish(
        &f,
        vec![(
            "retry-internals.ts.md",
            Some(format!(
                "{CODE}| n | note |\n|---|---|\n| 1 | alpha row |\n{}",
                code_body()
            )),
        )],
        "structured-reserved-rows-002",
    );
    let job = f.rebuild("structured-reserved-rebuild-002");
    assert!(
        f.store
            .activate_built(f.build(&job.generation_id).await)
            .expect("rebuild")
    );
    // The query's one general hit is the code chunk (the symbol lives only in
    // the guide's prose, which no row filter retains for the general arms);
    // the reserved arm must still surface the guide page. Before the fix this
    // lane hardcoded zero reserved slots.
    let out = f
        .filter(json!({
            "query": format!("{GUIDE_ONLY} alpha"),
            "structured": [{"column": "n", "equals": 1}],
            "limit": 5,
        }))
        .await
        .expect("row-filtered structured search");
    assert!(!out.items.is_empty(), "the filter matched rows");
    let paths: Vec<_> = out.items.iter().map(|h| h.path.as_str()).collect();
    assert!(
        paths.contains(&"retry-guide.md"),
        "the guide page must survive the row filter through the reserved arm: {paths:?}"
    );
    for hit in &out.items {
        if hit.path.as_str() == "retry-internals.ts.md" {
            assert!(
                hit.matched_row.is_some(),
                "code hits keep their matched row"
            );
        }
    }
}

#[tokio::test]
async fn structured_exact_filename_query_injects_the_code_page_first() {
    let f = setup().await;
    // An exact filename query (the filename must be the LAST token, TS
    // `exactPathQuery` takes `split(/\s+/).at(-1)`) must inject that page's
    // first chunk ahead of the fusion even though the guide outranks it
    // otherwise.
    let out = f
        .filter(json!({"query": "alpha retry-internals.ts", "limit": 5}))
        .await
        .expect("structured search");
    assert!(
        out.items
            .first()
            .is_some_and(|h| h.path.as_str() == "retry-internals.ts.md"),
        "the exact code page ranks first: {:?}",
        out.items
            .iter()
            .map(|h| h.path.as_str())
            .collect::<Vec<_>>()
    );
    // The kind filter turns the reserved arms off (kind=code) and the
    // injection is gated on any filter (TS `readHybridTask`).
    let filtered = f
        .filter(json!({"query": "alpha retry-internals.ts", "kind": "guide", "limit": 5}))
        .await
        .expect("kind-filtered structured search");
    assert!(
        filtered
            .items
            .iter()
            .all(|h| h.path.as_str() != "retry-internals.ts.md"),
        "kind=guide must exclude the code page even on an exact filename query: {:?}",
        filtered
            .items
            .iter()
            .map(|h| (h.path.as_str(), h.kind.map(|k| format!("{k:?}"))))
            .collect::<Vec<_>>()
    );
}

#[tokio::test]
async fn structured_kind_code_disables_the_reserved_guide_arms() {
    let f = setup().await;
    // kind=code: the reserved guide slots are off, so the guide page can only
    // appear through the general arms — its lone guide-only symbol ranks no
    // code chunk, and the page must not leak in via a reserved slot.
    let out = f
        .filter(json!({"query": GUIDE_ONLY, "kind": "code", "limit": 5}))
        .await
        .expect("kind=code structured search");
    assert!(
        out.items
            .iter()
            .all(|h| h.path.as_str() != "retry-guide.md"),
        "kind=code runs no reserved guide arm: {:?}",
        out.items
            .iter()
            .map(|h| h.path.as_str())
            .collect::<Vec<_>>()
    );
    // Unfiltered, the same query admits the guide through the reserved arm.
    let all = f
        .filter(json!({"query": GUIDE_ONLY, "limit": 5}))
        .await
        .expect("unfiltered structured search");
    assert!(
        all.items
            .iter()
            .any(|h| h.path.as_str() == "retry-guide.md"),
        "the reserved guide arm recovers the starved guide: {:?}",
        all.items
            .iter()
            .map(|h| h.path.as_str())
            .collect::<Vec<_>>()
    );
}

/// The exact-path injection mirrors TS `readHybridTask` exactly: it is gated on
/// every active filter (the kind filter here, row filters via `page_level`),
/// and it admits the exact chunk even when no arm ranked it — the starved
/// candidate case the deterministic lookup exists for (TS projects the missing
/// row; Rust used to require arm membership and silently dropped it).
#[tokio::test]
async fn structured_exact_injection_gates_on_kind_filter_and_admits_starved_chunks() {
    let f = setup().await;
    // (a) An exact filename query naming the GUIDE page with kind=guide: the
    // filter is active, so the injection is off and the fusion order stands —
    // the code page (whose chunks dominate the arms) is not jumped to #1, and
    // the guide's fusion rank is preserved. Before the kind gate the injected
    // exact hit reported score 1.0 ahead of everything.
    let guide = f
        .filter(json!({"query": "alpha retry-guide.md", "kind": "guide", "limit": 5}))
        .await
        .expect("kind=guide exact-guide structured search");
    assert!(
        !guide.items.is_empty(),
        "the kind filter matched the guide page"
    );
    assert!(
        guide
            .items
            .iter()
            .all(|h| h.path.as_str() != "retry-internals.ts.md"),
        "kind=guide must exclude the exact code page: {:?}",
        guide
            .items
            .iter()
            .map(|h| h.path.as_str())
            .collect::<Vec<_>>()
    );
    let first = guide.items.first().expect("guide hit");
    assert_eq!(
        first.path.as_str(),
        "retry-guide.md",
        "the exact guide page leads its filtered results: {:?}",
        guide
            .items
            .iter()
            .map(|h| h.path.as_str())
            .collect::<Vec<_>>()
    );
    // A fused hit (rank 1 in both arms) normalizes to exactly 1.0; the injected
    // 1.0 only appears when neither arm ranked the page (rrf 0). The kind gate
    // is proven by the code page's absence above, not by the score being < 1.
    assert!(
        first.score > 0. && first.score <= 1.,
        "an active kind filter keeps the fused score in (0,1] (no injected hit): {}",
        first.score
    );
    // (b) The same exact-guide query UNFILTERED: the injection runs and the
    // exact page's first chunk leads. The guide is also matched lexically
    // (`alpha`), so its reply score is its fused value, not the injected 1.0 —
    // the injection decides the ORDER, never a score bonus.
    let plain = f
        .filter(json!({"query": "alpha retry-guide.md", "limit": 5}))
        .await
        .expect("unfiltered exact-guide structured search");
    let lead = plain.items.first().expect("an exact hit");
    assert_eq!(
        (lead.path.as_str(), lead.chunk_index),
        ("retry-guide.md", 0),
        "the exact page's first chunk leads: {:?}",
        plain
            .items
            .iter()
            .map(|h| (h.path.as_str(), h.chunk_index))
            .collect::<Vec<_>>()
    );
    assert!(
        lead.score > 0. && lead.score <= 1.,
        "the lead hit keeps a fused score in (0,1]: {}",
        lead.score
    );
    // (c) Starvation on the LEXICAL lane (deterministic): the embedder fails,
    // so only the FTS5 arm runs; the exact page carries none of the query's
    // words, so no arm ranks it, and the injected first chunk must still lead
    // the reply (Rust used to drop it on the arms' projection map).
    publish(
        &f,
        vec![(
            "lonely.ts.md",
            Some("---\nkind: code\n---\nthe isolated page holds no query words at all.\n".into()),
        )],
        "structured-exact-starve-publish-003",
    );
    let job = f.rebuild("structured-exact-starve-rebuild-003");
    assert!(
        f.store
            .activate_built(f.build(&job.generation_id).await)
            .expect("rebuild")
    );
    let starved = f
        .store
        .structured_search_generation(
            &f.store.owner(),
            structured(&f, json!({"query": "alpha lonely.ts", "limit": 10})),
            &kb_local::search::SearchControl::default(),
            async |_, _| Err(kb_local::StoreError::EmbeddingFailed),
            &mut |_| Ok(()),
        )
        .await
        .expect("starved exact structured search");
    let hit = starved
        .items
        .iter()
        .find(|h| h.path.as_str() == "lonely.ts.md")
        .expect("the exact page must be returned");
    assert_eq!(
        hit.chunk_index, 0,
        "the exact page's first chunk is the injected one"
    );
    assert_eq!(
        starved.items.first().expect("lead").path.as_str(),
        "lonely.ts.md",
        "the injected exact chunk ranks ahead of the fusion: {:?}",
        starved
            .items
            .iter()
            .map(|h| (h.path.as_str(), h.chunk_index, h.score))
            .collect::<Vec<_>>()
    );
}
