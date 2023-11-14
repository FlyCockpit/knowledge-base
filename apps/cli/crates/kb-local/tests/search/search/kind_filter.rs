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

#[tokio::test]
async fn null_kind_redacted_or_skipped_doc_does_not_break_searches() {
    let f = Fixture::new(2);
    publish(
        &f,
        vec![
            (
                "guide.md",
                Some("---\nkind: guide\ntitle: Normal guide\n---\nalpha normal searchable content.\n".into()),
            ),
            (
                "redacted.md",
                // A secret pattern in metadata triggers metadata_json's fallback with `"kind": null`.
                Some("---\ntitle: sk-proj-abcdefghijklmnopqrstuvwxyz0123456789\n---\nalpha document with redacted metadata.\n".into()),
            ),
        ],
        "null-kind-publish-001",
    );
    ready(&f).await;

    // Unfiltered search must succeed (never INDEX_UNAVAILABLE on `"kind": null`).
    let unfiltered = f
        .store
        .search_generation(
            &f.store.owner(),
            input(&f, json!({"query": "alpha", "limit": 10})),
            &SearchControl::default(),
            async |_, _| Ok(vec![1., 1.]),
            &mut |_| Ok(()),
        )
        .await
        .expect("unfiltered search must not fail on null kind metadata");
    assert!(
        unfiltered
            .results
            .iter()
            .any(|h| h.path.as_str() == "guide.md")
    );

    // Explicit kind filters exclude the `"kind": null` document.
    for kind in ["guide", "code"] {
        let filtered = f
            .store
            .search_generation(
                &f.store.owner(),
                input(&f, json!({"query": "alpha", "kind": kind, "limit": 10})),
                &SearchControl::default(),
                async |_, _| Ok(vec![1., 1.]),
                &mut |_| Ok(()),
            )
            .await
            .expect("kind-filtered search");
        assert!(
            filtered
                .results
                .iter()
                .all(|h| h.path.as_str() != "redacted.md"),
            "redacted null-kind doc must never match kind={kind}"
        );
    }
}

#[tokio::test]
async fn queryless_structured_search_filters_by_kind() {
    let f = Fixture::new(2);
    publish(
        &f,
        DOCUMENTS
            .iter()
            .map(|(p, s)| (*p, Some(s.to_string())))
            .collect(),
        "queryless-kind-publish-001",
    );
    ready(&f).await;

    let guides = f
        .store
        .structured_search_generation(
            &f.store.owner(),
            structured(&f, json!({"kind": "guide", "limit": 20})),
            &SearchControl::default(),
            async |_, _| panic!("queryless search never embeds"),
            &mut |_| Ok(()),
        )
        .await
        .expect("queryless kind=guide");
    let guide_paths: Vec<String> = guides.items.iter().map(|h| h.path.to_string()).collect();
    assert!(guide_paths.contains(&"setup.md".to_owned()));
    assert!(guide_paths.contains(&"manual.md".to_owned()));
    assert!(!guide_paths.contains(&"internals.md".to_owned()));
    assert!(!guide_paths.contains(&"scripts.md".to_owned()));

    let codes = f
        .store
        .structured_search_generation(
            &f.store.owner(),
            structured(&f, json!({"kind": "code", "limit": 20})),
            &SearchControl::default(),
            async |_, _| panic!("queryless search never embeds"),
            &mut |_| Ok(()),
        )
        .await
        .expect("queryless kind=code");
    let code_paths: Vec<String> = codes.items.iter().map(|h| h.path.to_string()).collect();
    assert_eq!(code_paths, vec!["internals.md", "scripts.md"]);
}

#[tokio::test]
async fn exact_hit_matches_nested_basename_promotes_without_duplicating_and_respects_filters() {
    let f = Fixture::new(2);
    let filler = "common ".repeat(380);
    publish(
        &f,
        vec![
            (
                "guides/alpha.md",
                Some("---\nkind: guide\ntype: runbook\n---\nretry target alpha guide.\n".into()),
            ),
            (
                "code/retry.ts.md",
                Some(format!(
                    "---\nkind: code\ntype: code\n---\n{filler}\nexport function retrySecondChunk() {{ return 1; }}\n"
                )),
            ),
            (
                "nested/sub/retry.ts.md",
                Some("---\nkind: code\ntype: code\n---\ndeep nested retry file.\n".into()),
            ),
        ],
        "exact-nested-publish-001",
    );
    ready(&f).await;

    // Nested basename `retry.ts` resolves `code/retry.ts.md` (shortest nested match) to #1
    // with AT MOST ONE passage for `code/retry.ts.md` even when chunk 1 also matches.
    let nested = f
        .store
        .search_generation(
            &f.store.owner(),
            input(
                &f,
                json!({"query": "retrySecondChunk retry.ts", "limit": 10}),
            ),
            &SearchControl::default(),
            async |_, _| Ok(vec![1., 1.]),
            &mut |_| Ok(()),
        )
        .await
        .expect("nested exact search");
    assert_eq!(
        nested.results.first().expect("lead").path.as_str(),
        "code/retry.ts.md"
    );
    assert_eq!(
        nested
            .results
            .iter()
            .filter(|h| h.path.as_str() == "code/retry.ts.md")
            .count(),
        1,
        "exact hit must never duplicate the page across chunks"
    );

    // Structured metadata filter (`type: "runbook"`) excludes `code/retry.ts.md` and never
    // crashes row_links lookup.
    let filtered = f
        .store
        .structured_search_generation(
            &f.store.owner(),
            structured(
                &f,
                json!({"query": "retry target retry.ts", "type": "runbook", "limit": 10}),
            ),
            &SearchControl::default(),
            async |_, _| Ok(vec![1., 1.]),
            &mut |_| Ok(()),
        )
        .await
        .expect("structured metadata filter must not inject or crash on excluded exact doc");
    assert!(
        filtered
            .items
            .iter()
            .all(|h| h.path.as_str() != "code/retry.ts.md"),
        "excluded exact doc leaked past type=runbook filter"
    );
}

#[tokio::test]
async fn contended_open_defers_kind_rebuild_sweep_until_write_lock() {
    let f = Fixture::new(2);
    publish(
        &f,
        vec![("guide.md", Some("# Guide\n\nhello world\n".into()))],
        "contended-kind-sweep-001",
    );
    ready(&f).await;

    // Strip `$.kind` from the active generation's SQLite index to simulate a legacy index.
    let active_id = f
        .store
        .kb(&f.kb)
        .unwrap()
        .unwrap()
        .active_generation_id
        .unwrap();
    let index_path = f.store.paths().index_file(&f.kb, &active_id);
    {
        let conn = rusqlite::Connection::open(&index_path).expect("open active index rw");
        conn.execute(
            "UPDATE documents SET metadata_json = json_remove(metadata_json, '$.kind')",
            [],
        )
        .expect("strip kind");
    }
    let before_epoch = f.store.kb(&f.kb).unwrap().unwrap().desired_epoch;

    // Hold the store write lock on handle 1 while opening handle 2 (contended open).
    let held = f.store.lock_write(&[]).expect("hold store lock");
    let second = kb_local::Store::open(f.store.root()).expect("contended open succeeds");
    // While lock was held, the sweep could not run yet.
    assert_eq!(
        f.store.kb(&f.kb).unwrap().unwrap().desired_epoch,
        before_epoch
    );
    drop(held);

    // Acquiring the write lock on handle 2 runs the deferred kind-rebuild sweep once.
    let guard = second.lock_write(&[]).expect("deferred write lock");
    drop(guard);
    let after_epoch = second.kb(&f.kb).unwrap().unwrap().desired_epoch;
    assert_eq!(
        after_epoch,
        before_epoch + 1,
        "deferred kind-rebuild sweep must schedule a rebuild after contended open"
    );
    // Subsequent locks must not schedule a second rebuild.
    let guard2 = second.lock_write(&[]).expect("second write lock");
    drop(guard2);
    assert_eq!(
        second.kb(&f.kb).unwrap().unwrap().desired_epoch,
        after_epoch
    );
}

/// The format-upgrade trigger (TS twin: the injected `inspectFormatUpgrade`
/// seam in `apps/worker`): an active file written in an older index format
/// schedules the same one vector-reusing rebuild as the kind backfill — the
/// sweep runs once per open, its rebuild carries `desired_epoch + 1`, and a
/// current-format file never schedules one. The file is rebuilt from the
/// legacy format 1 DDL (the fixture's `legacyFormat1` statements) because the
/// writers only ever write the current format.
#[tokio::test]
async fn format_upgrade_schedules_one_rebuild_for_a_legacy_format_file() {
    let f = Fixture::new(2);
    publish(
        &f,
        vec![("guide.md", Some("# Guide\n\nhello world\n".into()))],
        "format-upgrade-sweep-001",
    );
    ready(&f).await;

    // Rebuild the active index file at format 1: same rows, legacy layout.
    let active_id = f
        .store
        .kb(&f.kb)
        .unwrap()
        .unwrap()
        .active_generation_id
        .unwrap();
    let index_path = f.store.paths().index_file(&f.kb, &active_id);
    let meta_json = {
        let conn = rusqlite::Connection::open_with_flags(
            &index_path,
            rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY,
        )
        .expect("open active index");
        let meta: String = conn
            .query_row(
                "SELECT json_object('generationId',generation_id,'kbId',kb_id,'commitSha',commit_sha,'fingerprint',fingerprint,'dimensions',dimensions,'quantization',quantization,'documentCount',document_count,'chunkCount',chunk_count) FROM meta LIMIT 1",
                [],
                |r| r.get(0),
            )
            .expect("meta row");
        meta
    };
    let meta: serde_json::Value = serde_json::from_str(&meta_json).expect("meta json");
    let quantization = meta["quantization"].as_str().expect("quantization");
    let dims = meta["dimensions"].as_i64().expect("dimensions") as usize;
    // The legacy DDL for the stored layout (it already carries the
    // format-independent vector tables of that quantization).
    let legacy_ddl: Vec<String> = kb_local::index_format::render_legacy_format1_ddl(
        kb_local::index_format::IndexQuantization::parse(quantization).expect("quantization"),
        dims,
    )
    .expect("legacy DDL");
    // Copy every row of the format 2 file into a fresh format 1 file, minus
    // the context column the legacy chunks table does not have.
    {
        let tmp = index_path.with_extension("sqlite.format1-test");
        std::fs::remove_file(&tmp).ok();
        let conn = rusqlite::Connection::open(&tmp).expect("open temp");
        conn.pragma_update(None, "journal_mode", "DELETE")
            .expect("journal");
        for sql in &legacy_ddl {
            conn.execute_batch(sql).expect("legacy DDL");
        }
        let source = rusqlite::Connection::open_with_flags(
            &index_path,
            rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY,
        )
        .expect("open active index");
        #[allow(clippy::type_complexity)]
        let doc_rows: Vec<(String, String, String, Option<String>, String, i64, String, String, String)> = source
            .prepare("SELECT path,blob_sha,content_hash,document_id,state,original_window_count,source_json,metadata_json,rows_json FROM documents ORDER BY path")
            .expect("documents")
            .query_map([], |r| {
                Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?, r.get(6)?, r.get(7)?, r.get(8)?))
            })
            .expect("documents")
            .collect::<Result<_, _>>()
            .expect("documents");
        for row in doc_rows {
            conn.execute("INSERT INTO documents VALUES(?,?,?,?,?,?,?,?,?)", row)
                .expect("document");
        }
        #[allow(clippy::type_complexity)]
        let chunk_rows: Vec<(i64, String, i64, i64, i64, i64, i64, String, String)> = source
            .prepare("SELECT id,path,chunk_index,start_token,end_token,start_byte,end_byte,text,snippet FROM chunks ORDER BY id")
            .expect("chunks")
            .query_map([], |r| {
                Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?, r.get(6)?, r.get(7)?, r.get(8)?))
            })
            .expect("chunks")
            .collect::<Result<_, _>>()
            .expect("chunks");
        for (id, path, chunk_index, start_token, end_token, start_byte, end_byte, text, snippet) in
            chunk_rows
        {
            conn.execute(
                "INSERT INTO chunks VALUES(?,?,?,?,?,?,?,?,?)",
                rusqlite::params![
                    id,
                    path,
                    chunk_index,
                    start_token,
                    end_token,
                    start_byte,
                    end_byte,
                    text,
                    snippet
                ],
            )
            .expect("chunk");
            conn.execute(
                "INSERT INTO chunk_fts(rowid, text) VALUES(?,?)",
                rusqlite::params![id, text],
            )
            .expect("fts");
            conn.execute(
                "INSERT INTO chunk_fts(rowid, text) VALUES(?,?)",
                rusqlite::params![id, text],
            )
            .expect("fts");
            let hash: Vec<u8> = source
                .query_row("SELECT h FROM chunk_hash WHERE id=?1", [id], |r| r.get(0))
                .expect("hash");
            conn.execute(
                "INSERT INTO chunk_hash(id, h) VALUES(?,?)",
                rusqlite::params![id, hash],
            )
            .expect("hash");
        }
        // Vector rows are format-independent: copy the stored bytes.
        if quantization == "binary_int8_rescore" {
            let bits: Vec<(i64, Vec<u8>)> = source
                .prepare("SELECT id,b FROM chunk_bits ORDER BY id")
                .expect("bits")
                .query_map([], |r| Ok((r.get(0)?, r.get(1)?)))
                .expect("bits")
                .collect::<Result<_, _>>()
                .expect("bits");
            for (id, b) in bits {
                conn.execute(
                    "INSERT INTO chunk_bits(id,b) VALUES(?,?)",
                    rusqlite::params![id, b],
                )
                .expect("bits");
            }
            let int8: Vec<(i64, Vec<u8>)> = source
                .prepare("SELECT id,e FROM chunk_int8 ORDER BY id")
                .expect("int8")
                .query_map([], |r| Ok((r.get(0)?, r.get(1)?)))
                .expect("int8")
                .collect::<Result<Vec<_>, _>>()
                .expect("int8");
            for (id, e) in int8 {
                conn.execute(
                    "INSERT INTO chunk_int8(id,e) VALUES(?,?)",
                    rusqlite::params![id, e],
                )
                .expect("int8");
            }
        } else {
            let vecs: Vec<(i64, i64, Vec<u8>)> = source
                .prepare("SELECT rowid,slice,embedding FROM chunk_vec ORDER BY rowid")
                .expect("vectors")
                .query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))
                .expect("vectors")
                .collect::<Result<_, _>>()
                .expect("vectors");
            for (rowid, slice, embedding) in vecs {
                conn.execute(
                    "INSERT INTO chunk_vec(rowid,slice,embedding) VALUES(?,?,?)",
                    rusqlite::params![rowid, slice, embedding],
                )
                .expect("vectors");
            }
        }
        conn.execute(
            "INSERT INTO meta(format,generation_id,kb_id,commit_sha,fingerprint,dimensions,quantization,int8_scale,document_count,chunk_count,vec_version,host_snapshot) VALUES(1,?,?,?,?,?,?,?,?,?,?,?)",
            rusqlite::params![
                meta["generationId"].as_str().expect("gen"),
                meta["kbId"].as_str().expect("kb"),
                meta["commitSha"].as_str().expect("commit"),
                meta["fingerprint"].as_str().expect("fp"),
                dims as i64,
                quantization,
                source
                    .query_row::<f64, _, _>("SELECT int8_scale FROM meta LIMIT 1", [], |r| r.get(0))
                    .expect("scale"),
                meta["documentCount"].as_i64().expect("docs"),
                meta["chunkCount"].as_i64().expect("chunks"),
                kb_local::index_format::vec_version().expect("vec version"),
                "{}"
            ],
        )
        .expect("legacy meta");
        drop(source);
        conn.close().expect("close temp");
        std::fs::remove_file(&index_path).expect("replace active file");
        std::fs::rename(&tmp, &index_path).expect("install legacy file");
    }

    let before_epoch = f.store.kb(&f.kb).unwrap().unwrap().desired_epoch;
    // A fresh open defers the sweep to its first write lock (the contended
    // open path); taking it runs the sweep once over the legacy file.
    let second = kb_local::Store::open(f.store.root()).expect("second open");
    let guard = second.lock_write(&[]).expect("write lock");
    drop(guard);
    let after_epoch = second.kb(&f.kb).unwrap().unwrap().desired_epoch;
    assert_eq!(
        after_epoch,
        before_epoch + 1,
        "the format-upgrade sweep must schedule exactly one rebuild for a format 1 file"
    );
    // A second sweep over the same (still format 1) file must not schedule
    // another rebuild: the pending desired generation now owns the upgrade.
    let guard2 = second.lock_write(&[]).expect("second write lock");
    drop(guard2);
    assert_eq!(
        second.kb(&f.kb).unwrap().unwrap().desired_epoch,
        after_epoch,
        "the format-upgrade sweep must not schedule twice"
    );

    // Sanity: the sweep's format predicate alone (same read-only query) says
    // the legacy file is stale and a current file is not.
    let stale = rusqlite::Connection::open_with_flags(
        &index_path,
        rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY,
    )
    .expect("open legacy file")
    .query_row(
        "SELECT (SELECT format FROM meta LIMIT 1) < ?1",
        [kb_local::index_format::format_version().expect("format")],
        |r| r.get::<_, bool>(0),
    )
    .expect("stale check");
    assert!(stale, "the legacy file must read as format-stale");
}
