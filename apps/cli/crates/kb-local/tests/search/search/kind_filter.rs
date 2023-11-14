//! The `kind` filter through the plain and the structured search (TS twins:
//! `search.ts` kindFilter plumbing, `structured-search.test.ts` kind cases).
//! Both lanes must exclude documents of the other kind from every hit, with
//! the fallback kinds of the shared fixture corpus (front matter beats body).
use super::*;

/// One guide (declared), one code page (declared), one code page by body
/// fallback (a fenced block over prose) and one guide by body fallback.
const DOCUMENTS: &[(&str, &str)] = &[
    (
        "setup.md",
        "---\nkind: guide\ntitle: Setup guide\n---\nFollow these steps to install the tool.\nRun the installer and restart the shell.\n",
    ),
    (
        "internals.md",
        "---\nkind: code\ntitle: Internals\n---\nexport function install() {\n  return 1;\n}\n",
    ),
    (
        "scripts.md",
        "Build scripts install note.\n\n```sh\ncd /tmp && ./deploy.sh --force\n```\n\n```sh\nrm -rf /tmp/build\n```\n",
    ),
    (
        "manual.md",
        "The user manual explains every panel of the app.\nInstall it first, nothing here is fenced at all.\n",
    ),
];

fn paths(out: &kb_client::types::SearchOutput) -> Vec<String> {
    out.results.iter().map(|h| h.path.to_string()).collect()
}

#[tokio::test]
async fn plain_search_kind_filter_excludes_the_other_kind() {
    let f = Fixture::new(2);
    publish(
        &f,
        DOCUMENTS
            .iter()
            .map(|(p, s)| (*p, Some(s.to_string())))
            .collect(),
        "kind-filter-publish-001",
    );
    ready(&f).await;
    // A word every document carries, so the lexical arm never empties a kind.
    let query = "install";
    let search = async |kind: Option<&str>| {
        let mut extra = json!({"query": query, "limit": 10});
        if let Some(kind) = kind {
            extra["kind"] = json!(kind);
        }
        f.store
            .search_generation(
                &f.store.owner(),
                input(&f, extra),
                &SearchControl::default(),
                async |_, _| Ok(vec![1., 1.]),
                &mut |_| Ok(()),
            )
            .await
            .expect("search")
    };
    let kinds_of = |paths: &[String]| {
        paths
            .iter()
            .map(|p| {
                let base = p.strip_suffix(".md").unwrap_or(p);
                match base {
                    // The fixture's empty index.md is not a code page (no
                    // fenced bytes) and carries no title; it never leaks.
                    "index" => "guide",
                    "setup" | "manual" => "guide",
                    "internals" | "scripts" => "code",
                    other => panic!("unexpected path {other}"),
                }
            })
            .collect::<Vec<_>>()
    };
    // Unfiltered: every kind is eligible (order asserted as a multiset: the
    // exact interleaving of the kinds is the ranking's business, not this
    // filter test's).
    let mut all = kinds_of(&paths(&search(None).await));
    all.sort();
    assert_eq!(all, vec!["code", "code", "guide", "guide", "guide"]);
    for (kind, allowed) in [("guide", vec!["guide"]), ("code", vec!["code"])] {
        let out = search(Some(kind)).await;
        assert!(
            !out.results.is_empty(),
            "{kind}: the filter must not empty the result"
        );
        for got in kinds_of(&paths(&out)) {
            assert!(
                allowed.contains(&got),
                "{kind}: hit of kind {got} leaked: {:?}",
                out.results
                    .iter()
                    .map(|h| h.path.as_str())
                    .collect::<Vec<_>>()
            );
        }
        // Lexical lane: the same rule holds when the profile cannot embed.
        let lexical = f
            .store
            .search_generation(
                &f.store.owner(),
                input(&f, json!({"query": query, "limit": 10, "kind": kind})),
                &SearchControl::default(),
                async |_, _| Err(kb_local::StoreError::EmbeddingFailed),
                &mut |_| Ok(()),
            )
            .await
            .expect("lexical search");
        assert!(!lexical.results.is_empty(), "{kind}: lexical hits expected");
        for got in kinds_of(&paths(&lexical)) {
            assert!(
                allowed.contains(&got),
                "{kind}: lexical hit of kind {got} leaked"
            );
        }
    }
}

/// The exact-path injection mirrors TS `readHybridTask` on the plain lane too:
/// an active kind filter keeps the injection off (fusion order stands), and an
/// exact chunk starved out of both arms' candidate pools is still admitted —
/// Rust used to require arm membership (`ids.contains_key`), silently dropping
/// precisely the hit the deterministic lookup exists for.
#[tokio::test]
async fn exact_filename_injection_gates_on_kind_filter_and_admits_starved_chunks() {
    let f = Fixture::new(2);
    // The exact code page carries none of the query's words, so no arm can
    // rank it on its own; the guide is the fusion's only hit.
    publish(
        &f,
        vec![
            ("index.md", Some(String::new())),
            (
                "setup.md",
                Some(
                    "---\nkind: guide\ntitle: Setup guide\n---\nFollow the setup steps and install the tool.\n"
                        .to_string(),
                ),
            ),
            (
                "lonely.ts.md",
                Some(
                    "---\nkind: code\ntitle: Lonely module\n---\nthe isolated module holds no query words at all.\n"
                        .to_string(),
                ),
            ),
        ],
        "exact-starve-publish-001",
    );
    ready(&f).await;
    let lead = |out: &SearchOutput| -> (String, u64, f64) {
        out.results
            .first()
            .map(|h| (h.path.to_string(), h.chunk_index, h.score))
            .expect("hits")
    };
    // Unfiltered: the exact page's first chunk leads the reply. The corpus has
    // a single other page and the injected chunk is unmatched, so the exact hit
    // carries no extra reciprocal rank over it (one arm's maximum, 0.5) — the
    // deterministic injection decides the ORDER, never a score bonus.
    let open = f
        .store
        .search_generation(
            &f.store.owner(),
            input(&f, json!({"query": "alpha lonely.ts", "limit": 10})),
            &SearchControl::default(),
            async |_, _| Ok(vec![1., 1.]),
            &mut |_| Ok(()),
        )
        .await
        .expect("unfiltered exact search");
    assert_eq!(
        lead(&open),
        ("lonely.ts.md".to_string(), 0, 0.5),
        "the starved exact chunk is injected first: {:?}",
        open.results
            .iter()
            .map(|h| (h.path.as_str(), h.chunk_index, h.score))
            .collect::<Vec<_>>()
    );
    // Lexical lane (deterministic starvation): the embedder fails, only the
    // FTS5 arm runs and the exact page matches none of its words, so no arm
    // ranks it — the injected first chunk must still lead the reply.
    let lexical = f
        .store
        .search_generation(
            &f.store.owner(),
            input(&f, json!({"query": "alpha lonely.ts", "limit": 10})),
            &SearchControl::default(),
            async |_, _| Err(kb_local::StoreError::EmbeddingFailed),
            &mut |_| Ok(()),
        )
        .await
        .expect("lexical exact search");
    assert_eq!(
        lead(&lexical),
        ("lonely.ts.md".to_string(), 0, 1.),
        "the lexical lane injects the unmatched exact chunk first: {:?}",
        lexical
            .results
            .iter()
            .map(|h| (h.path.as_str(), h.chunk_index, h.score))
            .collect::<Vec<_>>()
    );
    // kind=guide: the filter is active, the injection is off, and the exact
    // code page must not ride ahead of the filtered results at all.
    let filtered = f
        .store
        .search_generation(
            &f.store.owner(),
            input(
                &f,
                json!({"query": "alpha lonely.ts", "kind": "guide", "limit": 10}),
            ),
            &SearchControl::default(),
            async |_, _| Ok(vec![1., 1.]),
            &mut |_| Ok(()),
        )
        .await
        .expect("kind=guide exact search");
    assert!(
        filtered
            .results
            .iter()
            .all(|h| h.path.as_str() != "lonely.ts.md"),
        "kind=guide must exclude the exact code page: {:?}",
        filtered
            .results
            .iter()
            .map(|h| h.path.as_str())
            .collect::<Vec<_>>()
    );
    assert!(
        filtered.results.iter().all(|h| h.score < 1.),
        "no injected 1.0 hit under an active filter: {:?}",
        filtered
            .results
            .iter()
            .map(|h| (h.path.as_str(), h.score))
            .collect::<Vec<_>>()
    );
    // kind=code on the same query: the exact page belongs to the filter, but
    // the injection stays gated (any active filter gates it, TS
    // `input.kindFilter == null`) — the page is returned only through the
    // fusion, never jumped to score 1 ahead of the filtered order.
    let code = f
        .store
        .search_generation(
            &f.store.owner(),
            input(
                &f,
                json!({"query": "alpha lonely.ts", "kind": "code", "limit": 10}),
            ),
            &SearchControl::default(),
            async |_, _| Ok(vec![1., 1.]),
            &mut |_| Ok(()),
        )
        .await
        .expect("kind=code exact search");
    assert!(
        code.results.iter().all(|h| h.score < 1.),
        "kind=code keeps the fusion scores (no injected 1.0 hit): {:?}",
        code.results
            .iter()
            .map(|h| (h.path.as_str(), h.score))
            .collect::<Vec<_>>()
    );
}

#[tokio::test]
async fn structured_search_kind_filter_excludes_the_other_kind() {
    let f = Fixture::new(2);
    publish(
        &f,
        DOCUMENTS
            .iter()
            .map(|(p, s)| (*p, Some(s.to_string())))
            .collect(),
        "kind-filter-structured-001",
    );
    ready(&f).await;
    // A word every document carries, so the lexical arm never empties a kind.
    let query = "install";
    let page = async |kind: Option<&str>| {
        let mut extra = json!({"query": query, "limit": 10});
        if let Some(kind) = kind {
            extra["kind"] = json!(kind);
        }
        f.store
            .structured_search_generation(
                &f.store.owner(),
                structured(&f, extra),
                &SearchControl::default(),
                async |_, _| Ok(vec![1., 1.]),
                &mut |_| Ok(()),
            )
            .await
            .expect("structured search")
    };
    let kinds_of = |paths: &[String]| {
        paths
            .iter()
            .map(|p| match p.strip_suffix(".md").unwrap_or(p) {
                "index" => "guide",
                "setup" | "manual" => "guide",
                "internals" | "scripts" => "code",
                other => panic!("unexpected path {other}"),
            })
            .collect::<Vec<_>>()
    };
    // A word every document carries, so the lexical arm never empties a kind.
    let query = "install";
    for (kind, allowed) in [("guide", vec!["guide"]), ("code", vec!["code"])] {
        let out = page(Some(kind)).await;
        assert!(!out.items.is_empty(), "{kind}: filtered page is empty");
        for got in kinds_of(
            &out.items
                .iter()
                .map(|h| h.path.to_string())
                .collect::<Vec<_>>(),
        ) {
            assert!(allowed.contains(&got), "{kind}: hit of kind {got} leaked");
        }
        // The lexical fallback of the same filtered lane keeps the filter.
        let lexical = f
            .store
            .structured_search_generation(
                &f.store.owner(),
                structured(&f, json!({"query": query, "limit": 10, "kind": kind})),
                &SearchControl::default(),
                async |_, _| Err(kb_local::StoreError::EmbeddingFailed),
                &mut |_| Ok(()),
            )
            .await
            .expect("lexical structured search");
        assert!(!lexical.items.is_empty(), "{kind}: lexical items expected");
        for got in kinds_of(
            &lexical
                .items
                .iter()
                .map(|h| h.path.to_string())
                .collect::<Vec<_>>(),
        ) {
            assert!(
                allowed.contains(&got),
                "{kind}: lexical hit of kind {got} leaked"
            );
        }
    }
}
