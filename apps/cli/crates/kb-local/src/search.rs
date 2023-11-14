//! Query permit -> store/KB fence -> SQLite pin; no inference under the fence.
//! Both arms and projection use the lease's immutable file. Final authorization
//! stages the response under the fence. Dropping any future releases its permit
//! and lease; synchronous SQLite has a cancellation/deadline progress handler.
use crate::{
    LocalPrincipal, Store, StoreError,
    bases::check_input,
    citation::{self, Context, IndexedRow},
    cursor::{self, Binding, Cursor},
    embedder::QueryEmbeddingControl,
    generation_build::GenerationReadLease,
    generations::{GenerationReadError, ProfileSnapshot},
    index::IndexEmbedder,
    index_format::{self, FileMeta, IndexQuantization},
    locks,
    structured::{StructuredDocument, StructuredFilters, match_structured_document},
};
use kb_client::tools::{KnowledgeSearch, StructuredSearch, Tool};
use kb_client::{CancellationToken, ErrorCode, types::*};
use rusqlite::{Connection, OptionalExtension, params};
use serde_json::json;
use std::{
    collections::{BTreeMap, BTreeSet},
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
    time::Duration,
};

use tokio::time::Instant;

pub const QUERY_DEADLINE: Duration = Duration::from_secs(60);
pub const CANDIDATES_PER_ARM: usize = 80;
/// Guide-only candidates reserved per arm on top of the general pool
/// (page-level ranking; TS twin `GUIDE_CANDIDATES_PER_ARM`).
pub const GUIDE_CANDIDATES_PER_ARM: usize = 40;
/// Gentle penalty for code pages (TS twin `CODE_PAGE_MULTIPLIER`): a code
/// page's fused score is multiplied by this, a guide's never boosted, and the
/// normalized score stays within (0, 1]. Identifier queries neutralize it.
pub const CODE_PAGE_MULTIPLIER: f64 = 0.85;
/// Bumped whenever the fusion policy changes (page collapse, code penalty);
/// TS twin `RANKING_POLICY_VERSION`.
pub const RANKING_POLICY_VERSION: u64 = 1;
pub const QUERIES_IN_FLIGHT: usize = 4;
/// Budget kept back from the query embedding so a failing or slow embedder
/// still leaves time to serve the lexical arm.
pub const LEXICAL_FALLBACK_RESERVE: Duration = Duration::from_secs(10);
#[derive(Clone, Debug)]
pub struct SearchControl {
    token: CancellationToken,
    cancelled: Arc<AtomicBool>,
    deadline: Instant,
}
impl Default for SearchControl {
    fn default() -> Self {
        Self::with_timeout(QUERY_DEADLINE)
    }
}
impl SearchControl {
    pub(crate) fn transport(c: &kb_client::mcp::stdio::CallControl) -> Self {
        Self {
            token: c.work_token(),
            cancelled: c.work_flag(),
            ..Self::default()
        }
    }
    pub fn with_timeout(timeout: Duration) -> Self {
        Self {
            token: CancellationToken::new(),
            cancelled: Arc::new(AtomicBool::new(false)),
            deadline: Instant::now() + timeout.min(QUERY_DEADLINE),
        }
    }
    pub fn cancel(&self) {
        self.cancelled.store(true, Ordering::Release);
        self.token.cancel();
    }
    /// The query embedding's share of the budget: it leaves
    /// [`LEXICAL_FALLBACK_RESERVE`] (at most a quarter of what is left) for
    /// the lexical fallback. Admission uses this whole share; the
    /// target call gets its own bound only after admission.
    fn embedding_remaining(&self) -> Duration {
        let remaining = self.remaining();
        remaining.saturating_sub(LEXICAL_FALLBACK_RESERVE.min(remaining / 4))
    }
    fn remaining(&self) -> Duration {
        self.deadline.saturating_duration_since(Instant::now())
    }
    pub(crate) fn git_scope(&self) -> crate::deadline::OperationDeadline {
        crate::deadline::OperationDeadline::bounded(
            std::time::Instant::now() + self.remaining(),
            self.cancelled.clone(),
        )
    }
    /// A fresh bound of `grace` (still cancellable) for the work that must
    /// run after the deadline to answer at all: a reply's final recheck.
    pub(crate) fn reply_scope(&self, grace: Duration) -> crate::deadline::OperationDeadline {
        crate::deadline::OperationDeadline::bounded(
            std::time::Instant::now() + grace,
            self.cancelled.clone(),
        )
    }
    /// The caller cancelled this search (or the call it belongs to).
    pub(crate) fn is_cancelled(&self) -> bool {
        self.token.is_cancelled()
    }
    /// The search's absolute deadline has passed.
    pub(crate) fn expired(&self) -> bool {
        Instant::now() >= self.deadline
    }
    pub(crate) fn check(&self) -> Result<(), StoreError> {
        if self.token.is_cancelled() {
            Err(StoreError::OperationAborted(ErrorCode::Cancelled))
        } else if Instant::now() >= self.deadline {
            Err(StoreError::DeadlineExceeded)
        } else {
            Ok(())
        }
    }
}
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SearchStage {
    BeforeAdmission,
    Pinned,
    BeforeDispatch,
    AfterEmbedding,
    /// Request-wide work, shared by both arms and citation/page selection.
    Eligible {
        documents: usize,
        decoded_rows: usize,
        chunks: usize,
        row_links: usize,
    },
    Vector,
    Fts,
    BeforeReturn,
}
type Ranked = (String, u64, f64);
/// One best rank per page per arm (page = path), rank1 starts at one.
/// TS twin `fusePageReciprocalRanks`: each arm's chunk ranking is collapsed to
/// distinct pages first (keeping each page's best chunk in that arm) and
/// assigned 1-based page ranks `1..n` per arm, then fused by page with
/// `1/(60+rank)`; a code page's fused score is multiplied by
/// [`CODE_PAGE_MULTIPLIER`] (never boosted for a guide, legacy metadata without
/// a kind never penalized, identifier queries neutralize it). The returned
/// chunk of a page is its best single-arm chunk — equal best page rank prefers
/// the vector arm (lower arm position), then the smaller chunk index — so the
/// citation window is the passage an arm ranked.
pub fn fuse_page_ranks(
    arms: &[Vec<(String, u64)>],
    kind_by_path: &BTreeMap<String, String>,
    identifier_query: bool,
) -> Vec<Ranked> {
    // Per-page best page rank in each arm, plus overall best representative chunk.
    let mut page_ranks: BTreeMap<String, Vec<Option<(usize, u64)>>> = BTreeMap::new();
    let mut best: BTreeMap<String, (usize, usize, u64)> = BTreeMap::new();
    for (arm_at, arm) in arms.iter().enumerate() {
        let mut seen_pages = BTreeSet::new();
        let mut page_rank = 0usize;
        for (path, index) in arm {
            if !seen_pages.insert(path.as_str()) {
                continue;
            }
            page_rank += 1;
            let entry = page_ranks.entry(path.clone()).or_default();
            if entry.len() < arms.len() {
                entry.resize(arms.len(), None);
            }
            entry[arm_at] = Some((page_rank, *index));
            let replace = match best.get(path) {
                None => true,
                Some((prior_arm, prior_rank, prior_index)) => {
                    page_rank < *prior_rank
                        || (page_rank == *prior_rank
                            && (arm_at < *prior_arm
                                || (arm_at == *prior_arm && *index < *prior_index)))
                }
            };
            if replace {
                best.insert(path.clone(), (arm_at, page_rank, *index));
            }
        }
    }
    let mut pages: Vec<(String, u64, f64)> = page_ranks
        .into_iter()
        .map(|(path, ranks)| {
            let mut rrf = 0f64;
            for (rank, _) in ranks.iter().flatten() {
                rrf += 1. / (60. + *rank as f64);
            }
            let kind = kind_by_path.get(&path).map(String::as_str);
            let score = if kind == Some("code") && !identifier_query {
                rrf * CODE_PAGE_MULTIPLIER
            } else {
                rrf
            };
            let index = best.get(&path).map(|(_, _, i)| *i).unwrap_or_default();
            (path, index, score)
        })
        .collect();
    pages.sort_by(|a, b| {
        b.2.total_cmp(&a.2)
            .then_with(|| a.0.as_bytes().cmp(b.0.as_bytes()))
    });
    pages
}
/// One best rank per chunk per arm, rank1 starts at one, UTF8 path/ordinal ties.
pub fn fuse_ranks(arms: &[Vec<(String, u64)>]) -> Vec<Ranked> {
    let mut scores = BTreeMap::new();
    for arm in arms {
        let mut seen = BTreeSet::new();
        let mut rank = 0;
        for key in arm {
            if seen.insert(key) {
                rank += 1;
                *scores.entry(key.clone()).or_insert(0.) += 1. / (60. + rank as f64);
            }
        }
    }
    let mut hits = scores
        .into_iter()
        .map(|((p, i), s)| (p, i, s))
        .collect::<Vec<_>>();
    hits.sort_by(|a, b| b.2.total_cmp(&a.2).then(a.0.cmp(&b.0)).then(a.1.cmp(&b.1)));
    hits
}
/// The reply score (TS twin `normalizedRrfScore`) in (0, 1], the fused RRF
/// sum over its maximum for the arms that ran (`rrf * 61 / arms`). Same
/// float operations on both sides; orders exactly like the fused sum.
pub fn normalized_score(rrf: f64, arms: f64) -> f64 {
    (rrf * 61.) / arms
}
/// The one effective execution mode of a search. It starts from the
/// pinned generation and only ever degrades to lexical — when the profile
/// stops being able to embed queries or the query embedding fails — and every
/// later check, the arms, the projection, the notices and the final return
/// read it from here.
#[derive(Clone, Copy, Debug)]
struct Mode {
    lexical: bool,
    /// Why the search is lexical-only (LEXICAL_ONLY notice detail).
    lexical_only: Option<LexicalOnlyReason>,
}
struct Pin {
    lease: GenerationReadLease,
    name: String,
    status: IndexStatus,
    mode: std::cell::Cell<Mode>,
    _permit: locks::CredentialFence,
}
impl Pin {
    fn lexical(&self) -> bool {
        self.mode.get().lexical
    }
    fn lexical_only(&self) -> Option<LexicalOnlyReason> {
        self.mode.get().lexical_only
    }
    fn degrade(&self, reason: LexicalOnlyReason) {
        if !self.lexical() {
            self.mode.set(Mode {
                lexical: true,
                lexical_only: Some(reason),
            });
        }
    }
}
// Only this connection's TEMP database is writable. Generation bytes stay
// immutable; closing the lease discards all request state, including on error.
fn prepare_eligible(
    conn: &Connection,
    filters: &StructuredFilters,
    prefix: Option<&str>,
    document_id: Option<&str>,
    kind_filter: Option<&str>,
    ctl: &SearchControl,
    observer: &mut dyn FnMut(SearchStage) -> Result<(), StoreError>,
) -> Result<Eligibility, StoreError> {
    ctl.check()?;
    conn.execute_batch("PRAGMA temp_store=MEMORY;
        CREATE TEMP TABLE eligible(id INTEGER PRIMARY KEY,path TEXT NOT NULL,chunk_index INTEGER NOT NULL);
        CREATE TEMP TABLE matched_rows(path TEXT NOT NULL,row_index INTEGER NOT NULL,raw TEXT,PRIMARY KEY(path,row_index)) WITHOUT ROWID;
        CREATE TEMP TABLE row_links(id INTEGER NOT NULL,row_index INTEGER NOT NULL,PRIMARY KEY(id,row_index)) WITHOUT ROWID;
        CREATE TEMP TABLE eligible_guide(id INTEGER PRIMARY KEY);")?;
    let needs_rows = filters.structured.as_ref().is_some_and(|c| !c.is_empty());
    // Structured metadata/row filters restrict the arms (their candidates are
    // the matched rows' chunks); path-prefix/document-id/kind filters too. A
    // plain search scans the file and collects only the page metadata the
    // fusion needs (TS twin: `filtered` = any input filter present).
    let filtered = !matches!(
        (
            filters.r#type.as_ref(),
            filters.title.as_ref(),
            filters.tags.as_deref(),
            filters.timestamp.as_ref(),
            needs_rows,
            prefix,
            document_id,
            kind_filter
        ),
        (None, None, None | Some([]), None, false, None, None, None)
    );
    let mut kind_by_path = BTreeMap::new();
    let mut page_kind_by_path = BTreeMap::new();
    let mut guide_ids: Vec<i64> = vec![];
    let mut metadata_filters = filters.clone();
    metadata_filters.structured = None;
    let mut documents = 0;
    let mut decoded_rows = 0;
    let mut chunks = 0;
    let mut row_links = 0;
    let mut eligible = 0u64;
    let mut docs = conn.prepare("SELECT path,metadata_json FROM documents WHERE (?1 IS NULL OR substr(path,1,length(?1))=?1) AND (?2 IS NULL OR document_id=?2) ORDER BY path")?;
    let mut chunk_query = conn.prepare("SELECT id,chunk_index,start_byte,end_byte FROM chunks WHERE path=?1 ORDER BY start_byte,end_byte")?;
    let mut add_chunk = conn.prepare("INSERT INTO eligible VALUES(?1,?2,?3)")?;
    let mut add_row = conn.prepare("INSERT INTO matched_rows VALUES(?1,?2,?3)")?;
    let mut add_link = conn.prepare("INSERT INTO row_links VALUES(?1,?2)")?;
    let mut docs = docs.query(params![prefix, document_id])?;
    while let Some(d) = docs.next()? {
        ctl.check()?;
        documents += 1;
        let path: String = d.get(0)?;
        let mut metadata: serde_json::Value = citation::decode(&d.get::<_, String>(1)?)?;
        // `kind` is stored resolved by the writer (structured
        // `extract_structured_document`); a legacy document without it stays
        // unknown and matches neither guide nor code.
        let document_kind = metadata
            .get("kind")
            .and_then(|k| k.as_str())
            .filter(|k| *k == "guide" || *k == "code")
            .map(String::from);
        metadata["rows"] = json!([]);
        if let Some(kind) = &document_kind {
            kind_by_path.insert(path.clone(), kind.clone());
        }
        page_kind_by_path.insert(path.clone(), document_kind.clone().unwrap_or_default());
        // A kind filter admits only documents whose metadata kind matches; a
        // legacy document without a stored kind matches neither.
        if kind_filter.is_some_and(|k| document_kind.as_deref() != Some(k)) {
            continue;
        }
        let doc = doc_from_metadata(&metadata)?;
        if match_structured_document(&doc, &metadata_filters)?.is_empty() {
            continue;
        }
        let indexed = if needs_rows {
            let raw: String = conn.query_row(
                "SELECT rows_json FROM documents WHERE path=?1",
                [&path],
                |r| r.get(0),
            )?;
            let indexed: Vec<IndexedRow> = citation::decode(&raw)?;
            decoded_rows += indexed.len();
            let mut doc = doc_from_metadata(&metadata)?;
            doc.rows = indexed.iter().map(|r| r.row.clone()).collect();
            let matched = match_structured_document(&doc, filters)?
                .into_iter()
                .flatten()
                .map(|r| r.row_index)
                .collect::<BTreeSet<_>>();
            indexed
                .into_iter()
                .filter(|r| matched.contains(&r.row.row_index))
                .collect::<Vec<_>>()
        } else {
            // Metadata-only queries never read or decode the document's rows.
            add_row.execute(params![path, -1, Option::<String>::None])?;
            vec![]
        };
        // Parser rows have disjoint, increasing source spans; filtering retains
        // their original (possibly sparse) ordinals. Resolve overlaps with two
        // binary searches, never scan all rows or copy their JSON per chunk.
        for r in &indexed {
            ctl.check()?;
            add_row.execute(params![
                path,
                r.row.row_index as i64,
                serde_json::to_string(r).map_err(|_| StoreError::IndexUnavailable)?
            ])?;
        }
        let mut source_chunks = chunk_query.query([&path])?;
        while let Some(c) = source_chunks.next()? {
            ctl.check()?;
            chunks += 1;
            let id: i64 = c.get(0)?;
            let start = u64::from(c.get::<_, u32>(2)?);
            let end = u64::from(c.get::<_, u32>(3)?);
            let first = indexed.partition_point(|r| r.row.span.end_byte <= start);
            let last = indexed.partition_point(|r| r.row.span.start_byte < end);
            if needs_rows && first == last {
                continue;
            }
            add_chunk.execute(params![id, path, c.get::<_, u32>(1)?])?;
            eligible += 1;
            // The reserved guide arm's membership rows (guide chunks only).
            if document_kind.as_deref() == Some("guide") {
                guide_ids.push(id);
            }
            if needs_rows {
                for r in &indexed[first..last] {
                    ctl.check()?;
                    add_link.execute(params![id, r.row.row_index as i64])?;
                    row_links += 1;
                }
            } else {
                add_link.execute(params![id, -1])?;
                row_links += 1;
            }
        }
    }
    ctl.check()?;
    observer(SearchStage::Eligible {
        documents,
        decoded_rows,
        chunks,
        row_links,
    })?;
    Ok(Eligibility {
        filtered,
        row_filtered: needs_rows,
        chunks: if filtered {
            i64::try_from(eligible).map_err(|_| StoreError::IndexUnavailable)?
        } else {
            -1
        },
        kind_by_path,
        guide_ids,
        page_kind_by_path,
    })
}

/// The eligibility state one search runs against (TS twin of the reader's
/// `Eligibility`): whether a temp-table membership test restricts the arms,
/// the known kinds per document, and the guide chunks' ids for the reserved
/// arm.
#[derive(Default)]
struct Eligibility {
    /// False: every chunk is eligible, no `temp.eligible` membership applies.
    filtered: bool,
    /// Structured row conditions restrict chunks to matched-row intersections.
    #[allow(dead_code)]
    row_filtered: bool,
    /// Eligible chunk count when filtered (-1 unfiltered; `rescoreK`'s pool is
    /// then the file's chunk count).
    chunks: i64,
    /// Path to kind of kind-known documents (fusion + suppression inputs).
    #[allow(dead_code)]
    kind_by_path: BTreeMap<String, String>,
    /// Ids of kind=guide chunks (the reserved guide arm's membership test).
    guide_ids: Vec<i64>,
    /// Path to kind for every document ("" = unknown/legacy).
    page_kind_by_path: BTreeMap<String, String>,
}

/// A document's metadata row as a `StructuredDocument` (rows excluded). A
/// redacted, skipped or legacy row may have `"kind": null` or omit
/// `kind`/`displayTitle`/`headings`: `kind` filtering already read the raw
/// metadata above, so normalizing null/absent fields here keeps the row
/// decodable without crashing unfiltered searches.
fn doc_from_metadata(metadata: &serde_json::Value) -> Result<StructuredDocument, StoreError> {
    let mut value = metadata.clone();
    if let Some(object) = value.as_object_mut() {
        if object.get("kind").is_none_or(serde_json::Value::is_null) {
            object.insert("kind".into(), json!("guide"));
        }
        if object.get("displayTitle").is_none() {
            object.insert("displayTitle".into(), serde_json::Value::Null);
        }
        if object
            .get("headings")
            .is_none_or(serde_json::Value::is_null)
        {
            object.insert("headings".into(), json!([]));
        }
    }
    serde_json::from_value(value).map_err(|_| StoreError::IndexUnavailable)
}
type ArmRow = (i64, String, u64);
/// Vector arm (TS twin `vectorArm` in `index-file/reader.ts`). int8: per-slice
/// vec0 KNN (`k = VEC0_SLICE_K`), merged by (distance, id) and cut to
/// [`CANDIDATES_PER_ARM`]. binary_int8_rescore: hamming to the global K(n)
/// candidates by (distance, id), then int8 cosine rescore. With
/// `guide_limit` > 0 a second, guide-only bounded run restricted to
/// `temp.eligible_guide` is prepended; both runs keep their own scan width
/// (the reserved run's `rescoreK` pool is the guide chunk count), so the
/// reserved slots never widen a scan.
fn vector_arm(
    conn: &Connection,
    meta: &FileMeta,
    unit: &[f32],
    eligible: &Eligibility,
    guide_limit: usize,
) -> Result<Vec<ArmRow>, StoreError> {
    let row = |r: &rusqlite::Row<'_>| {
        Ok((
            r.get::<_, i64>(0)?,
            r.get::<_, String>(1)?,
            u64::from(r.get::<_, u32>(2)?),
        ))
    };
    let int8 = || -> Result<Vec<u8>, StoreError> {
        Ok(index_format::i8_bytes(&index_format::quantize_int8(
            unit,
            meta.int8_scale.ok_or(StoreError::IndexUnavailable)?,
        )?))
    };
    // Membership test per run: the reserved run is always restricted to
    // `temp.eligible_guide`; the general run consults `temp.eligible` only
    // when an eligibility temp table exists (gating it on `filtered` on the
    // unfiltered lane would silently re-run the general query instead of
    // recovering starved guides).
    let run = |guide_only: bool, depth: i64| -> Result<Vec<ArmRow>, StoreError> {
        let table = if guide_only {
            "eligible_guide"
        } else {
            "eligible"
        };
        let restrict = guide_only || eligible.filtered;
        let pool = if guide_only {
            eligible.guide_ids.len() as u64
        } else if eligible.filtered {
            eligible.chunks.max(0) as u64
        } else {
            meta.chunk_count
        };
        let limit = depth;
        let rows = match meta.quantization.ok_or(StoreError::IndexUnavailable)? {
            IndexQuantization::BinaryInt8Rescore => {
                let k = index_format::rescore_k(pool);
                let membership = if restrict {
                    format!(" AND b.id IN (SELECT id FROM {table})")
                } else {
                    String::new()
                };
                let candidates = conn
                    .prepare(&format!(
                        "SELECT b.id FROM chunk_bits b WHERE 1=1{membership} ORDER BY vec_distance_hamming(vec_bit(b.b),vec_bit(?1)),b.id LIMIT ?2"
                    ))?
                    .query_map(
                        params![
                            index_format::binary_bits(unit),
                            i64::try_from(k).map_err(|_| StoreError::IndexUnavailable)?
                        ],
                        |r| r.get::<_, i64>(0),
                    )?
                    .collect::<Result<Vec<_>, _>>()?;
                if candidates.is_empty() {
                    return Ok(vec![]);
                }
                let ids =
                    serde_json::to_string(&candidates).map_err(|_| StoreError::IndexUnavailable)?;
                conn.prepare(
                    "SELECT i.id,c.path,c.chunk_index FROM chunk_int8 i JOIN chunks c ON c.id=i.id WHERE i.id IN (SELECT value FROM json_each(?1)) ORDER BY vec_distance_cosine(vec_int8(i.e),vec_int8(?2)),i.id LIMIT ?3",
                )?
                .query_map(params![ids, int8()?, limit], row)?
                .collect::<Result<Vec<_>, _>>()?
            }
            IndexQuantization::Int8 => {
                let value = int8()?;
                // Exactly the server's reader: per stored slice, vec0 KNN with
                // k = VEC0_SLICE_K, merged by (distance, id), cut to the run's
                // depth. vec0 permits no ORDER BY beyond its own distance
                // order.
                let membership = if restrict {
                    format!(" AND v.rowid IN (SELECT id FROM {table})")
                } else {
                    String::new()
                };
                let mut knn = conn.prepare(&format!(
                    "SELECT v.rowid,c.path,c.chunk_index,v.distance FROM chunk_vec v JOIN chunks c ON c.id=v.rowid WHERE v.embedding MATCH vec_int8(?1) AND v.k=?2 AND v.slice=?3{membership}"
                ))?;
                let mut hits = vec![];
                for slice in 0..index_format::slice_count(meta.chunk_count)? {
                    let slice = i64::try_from(slice).map_err(|_| StoreError::IndexUnavailable)?;
                    hits.extend(
                        knn.query_map(
                            params![value, index_format::VEC0_SLICE_K as i64, slice],
                            |r| Ok((row(r)?, r.get::<_, f64>(3)?)),
                        )?
                        .collect::<Result<Vec<_>, _>>()?,
                    );
                }
                hits.sort_by(|a, b| a.1.total_cmp(&b.1).then(a.0.0.cmp(&b.0.0)));
                hits.truncate(depth as usize);
                hits.into_iter().map(|(hit, _)| hit).collect()
            }
        };
        Ok(rows)
    };
    let hits = run(false, CANDIDATES_PER_ARM as i64)?;
    if guide_limit == 0 {
        return Ok(hits);
    }
    // Reserved guide-only run first (TS `withGuideEligible` prepends it).
    let mut reserved = if eligible.guide_ids.is_empty() {
        vec![]
    } else {
        conn.execute_batch("DELETE FROM eligible_guide WHERE id IS NOT NULL;")?;
        let mut insert = conn.prepare("INSERT INTO eligible_guide VALUES(?1)")?;
        for id in &eligible.guide_ids {
            insert.execute([id])?;
        }
        run(true, guide_limit as i64)?
    };
    reserved.extend(hits);
    Ok(reserved)
}
fn install(conn: &mut Connection, ctl: &SearchControl) -> Result<(), StoreError> {
    let stop = ctl.clone();
    conn.progress_handler(1000, Some(move || stop.check().is_err()))?;
    Ok(())
}
impl Store {
    fn query_pin(
        &self,
        p: &LocalPrincipal,
        kb: &KbId,
        requested: Option<&KbId>,
        ctl: &SearchControl,
    ) -> Result<Pin, GenerationReadError> {
        ctl.check()?;
        // A managed store has one human user. CONFIG/TEST credentials narrow
        // authority, never create new rate windows or cross-KB permit pools.
        let actor = self.owner.actor_key();
        let hash = kb_client::host::snapshot::content_hash(actor.as_bytes());
        let mut permit = None;
        for slot in 0..QUERIES_IN_FLIGHT {
            if let Some(held) = locks::try_named_model_lock(
                &self.paths,
                &format!("query-{}-{slot}.lock", &hash.as_str()[7..]),
            )? {
                permit = Some(held);
                break;
            }
        }
        let permit = permit.ok_or(StoreError::RateLimited(1))?;
        let _deadline = ctl.git_scope();
        let guard = self.lock_write(std::slice::from_ref(kb))?;
        ctl.check()?;
        self.authorize(p, kb, Permission::Read)?;
        let lease = self.lease_generation_locked(p, kb, requested, &guard)?;
        let record = self.kb(kb)?.ok_or(StoreError::NotFound)?;
        let head = Sha::parse(
            record
                .head_sha
                .as_deref()
                .ok_or(StoreError::IndexUnavailable)?,
        )
        .map_err(|_| StoreError::IndexUnavailable)?;
        let mut status = self.index_status(&record, &head)?;
        if requested.is_some()
            && requested != record.active_generation_id.as_ref()
            && matches!(status.freshness, Freshness::Current | Freshness::Stale)
        {
            status.freshness = Freshness::Stale;
        }
        // A hybrid generation whose profile can no longer embed queries
        // (built-in disabled, provider revoked or unready) still serves its
        // FTS5 arm, with the LEXICAL_ONLY notice saying why.
        let lexical_only = if lease.snapshot.is_lexical() {
            Some(self.lexical_only_reason(kb)?)
        } else if !self.generation_live(&lease.snapshot, false)? {
            Some(self.unusable_profile_reason(lease.snapshot.hybrid_profile()?)?)
        } else if self.builtin_removed(lease.snapshot.hybrid_profile()?)? {
            // The model file was removed (removed built-in).
            Some(LexicalOnlyReason::EmbeddingProfileUnavailable)
        } else {
            None
        };
        let lexical = if lexical_only.is_some() {
            true
        } else {
            !self.effective_available(lease.snapshot.hybrid_profile()?)?
        };
        status.indexed_commit_sha = Some(lease.snapshot.commit_sha.clone());
        status.rebuild_pending = lease
            .snapshot
            .builtin()
            .filter(|_| lexical_only.is_none())
            .map(|b| {
                let live = self.model_state()?;
                Ok::<_, StoreError>(if live.reloading {
                    Some(RebuildPendingReason::EmbeddingRuntimeReloading)
                } else if !live.same_identity(b) {
                    Some(RebuildPendingReason::EmbeddingModelChanged)
                } else if live.context_tokens != b.context_tokens {
                    Some(RebuildPendingReason::EmbeddingSettingsChanged)
                } else {
                    None
                })
            })
            .transpose()?
            .flatten();
        let now = i64::try_from(self.now_ms()).map_err(|_| StoreError::IndexUnavailable)?;
        let tx = self.conn.unchecked_transaction()?;
        tx.execute(
            "DELETE FROM query_charges WHERE created_ms<=?1",
            [now.saturating_sub(60_000)],
        )?;
        let count: i64 = tx.query_row(
            "SELECT count(*) FROM query_charges WHERE actor_key=?1 AND kb_id=?2",
            (&actor, kb.as_str()),
            |r| r.get(0),
        )?;
        if count >= crate::limits::LOCAL_QUERIES_PER_MINUTE_PER_KB {
            return Err(StoreError::RateLimited(60).into());
        }
        tx.execute(
            "INSERT INTO query_charges VALUES(?1,?2,?3,?4)",
            (
                crate::state::new_uuid_v4()?.as_str(),
                &actor,
                kb.as_str(),
                now,
            ),
        )?;
        tx.commit()?;
        Ok(Pin {
            lease,
            name: record.name,
            status,
            mode: std::cell::Cell::new(Mode {
                lexical,
                lexical_only,
            }),
            _permit: permit,
        })
    }
    /// Notice detail from the KB's CURRENT profile (server `lexicalNoticeFor`):
    /// a set, unrevoked profile whose desired (epoch-current) generation is a
    /// hybrid one reports `SEMANTIC_INDEX_FAILED` after failure, or
    /// `SEMANTIC_INDEX_BUILDING` while pending/building.
    fn lexical_only_reason(&self, kb: &KbId) -> Result<LexicalOnlyReason, StoreError> {
        let raw: Option<String> = self.conn.query_row(
            "SELECT profile_json FROM kbs WHERE id=?1",
            [kb.as_str()],
            |r| r.get(0),
        )?;
        let Some(raw) = raw else {
            return Ok(LexicalOnlyReason::NoEmbeddingProfile);
        };
        let pin: ProfileSnapshot =
            serde_json::from_str(&raw).map_err(|_| StoreError::IndexUnavailable)?;
        let revoked = pin.builtin.is_none()
            && self.conn.query_row(
                "SELECT EXISTS(SELECT 1 FROM providers WHERE id=?1 AND revoked<>0)",
                [pin.provider_id.as_str()],
                |r| r.get::<_, bool>(0),
            )?;
        if revoked {
            return Ok(LexicalOnlyReason::EmbeddingProfileRevoked);
        }
        let failed: bool = self.conn.query_row(
            "SELECT EXISTS(SELECT 1 FROM kbs k JOIN index_generations g ON g.kb_id=k.id AND g.epoch=k.desired_epoch WHERE k.id=?1 AND json_type(g.snapshot_json,'$.profile')='object' AND g.state='FAILED')",
            [kb.as_str()],
            |r| r.get(0),
        )?;
        if failed {
            return Ok(LexicalOnlyReason::SemanticIndexFailed);
        }
        let building: bool = self.conn.query_row(
            "SELECT EXISTS(SELECT 1 FROM kbs k JOIN index_generations g ON g.kb_id=k.id AND g.epoch=k.desired_epoch JOIN index_jobs j ON j.generation_id=g.id WHERE k.id=?1 AND json_type(g.snapshot_json,'$.profile')='object' AND g.state IN ('PENDING','BUILDING','INDEXING') AND j.state IN ('PENDING','RUNNING'))",
            [kb.as_str()],
            |r| r.get(0),
        )?;
        Ok(if building {
            LexicalOnlyReason::SemanticIndexBuilding
        } else {
            LexicalOnlyReason::EmbeddingProfileUnavailable
        })
    }
    /// Notice detail of a hybrid generation searched lexically because its
    /// pinned profile cannot embed queries now: a revoked provider says so,
    /// anything else (built-in disabled, provider unready) is "unavailable".
    fn unusable_profile_reason(
        &self,
        pin: &ProfileSnapshot,
    ) -> Result<LexicalOnlyReason, StoreError> {
        let revoked = pin.builtin.is_none()
            && self.conn.query_row(
                "SELECT EXISTS(SELECT 1 FROM providers WHERE id=?1 AND revoked<>0)",
                [pin.provider_id.as_str()],
                |r| r.get::<_, bool>(0),
            )?;
        Ok(if revoked {
            LexicalOnlyReason::EmbeddingProfileRevoked
        } else {
            LexicalOnlyReason::EmbeddingProfileUnavailable
        })
    }
    /// Why a keyword-pinned continuation is keyword-only: the generation
    /// itself, a profile that still cannot embed, or the pinned first page.
    fn pinned_lexical_reason(&self, pin: &Pin) -> Result<LexicalOnlyReason, StoreError> {
        if let Some(reason) = pin.lexical_only() {
            return Ok(reason);
        }
        let s = &pin.lease.snapshot;
        if !self.generation_live(s, false)? {
            return self.unusable_profile_reason(s.hybrid_profile()?);
        }
        Ok(LexicalOnlyReason::EmbeddingProfileUnavailable)
    }
    fn query_live(
        &self,
        p: &LocalPrincipal,
        pin: &Pin,
        ctl: &SearchControl,
    ) -> Result<(), GenerationReadError> {
        ctl.check()?;
        let _deadline = ctl.git_scope();
        let _guard = self.lock_write(std::slice::from_ref(&pin.lease.snapshot.kb_id))?;
        self.query_live_locked(p, pin, ctl)
    }
    fn query_live_locked(
        &self,
        p: &LocalPrincipal,
        pin: &Pin,
        ctl: &SearchControl,
    ) -> Result<(), GenerationReadError> {
        ctl.check()?;
        let s = &pin.lease.snapshot;
        self.authorize(p, &s.kb_id, Permission::Read)?;
        // Every lock acquisition can reconcile or recover an index. Preserve
        // that generation's repair even when its old connection still reads.
        self.generation_read_repaired(s)?;
        // Live read authority always stands. A profile that can no longer
        // embed queries (revoked, disabled, unready, reloading or another
        // model) degrades the search to the generation's FTS5 arm.
        if pin.lexical() {
            return Ok(());
        }
        // The same effective query availability the serve order uses.
        let profile = s.hybrid_profile()?;
        if !self.effective_available(profile)? {
            pin.degrade(if self.generation_live(s, false)? {
                // Enabled but reloading or serving another model.
                LexicalOnlyReason::EmbeddingProfileUnavailable
            } else {
                self.unusable_profile_reason(profile)?
            });
        }
        Ok(())
    }
    async fn query_vector(
        &self,
        p: &LocalPrincipal,
        pin: &Pin,
        text: &str,
        ctl: &SearchControl,
        embed: &mut impl AsyncFnMut(
            &ProfileSnapshot,
            &str,
            &QueryEmbeddingControl,
        ) -> Result<Vec<f64>, StoreError>,
        observer: &mut dyn FnMut(SearchStage) -> Result<(), StoreError>,
    ) -> Result<Option<Vec<f32>>, GenerationReadError> {
        observer(SearchStage::BeforeDispatch)?;
        self.query_live(p, pin, ctl)?;
        if pin.lexical() {
            return Ok(None);
        }
        let profile = pin.lease.snapshot.hybrid_profile()?;
        let dims = profile.dimensions;
        // A target whose last query embedding timed out is
        // not tried again until its cooldown ends (one half-open probe then).
        let target = format!(
            "{}|{}:{}:{}",
            self.store_uuid(),
            profile.provider_id,
            profile.revision,
            profile.builtin.as_ref().map_or("", |b| b.model_id.as_str())
        );
        let Some(ticket) = crate::breaker::admit(&target, self.now_ms()) else {
            pin.degrade(LexicalOnlyReason::EmbeddingProfileUnavailable);
            return Ok(None);
        };
        let call = QueryEmbeddingControl::new(
            Instant::now() + ctl.embedding_remaining(),
            ctl.token.clone(),
            ctl.cancelled.clone(),
        );
        // Admission is bounded only by the search's budget share. The adapter
        // enters the target-call boundary after credential/authority admission.
        let raw = call.run_admitted(embed(profile, text, &call)).await;
        // Same quantizer input as the build: u = f32(v / ‖v‖₂), the one
        // normalization of the raw query embedding; an invalid embedding is
        // the embedder failing.
        let unit = raw.and_then(|raw| {
            index_format::unit_vector(&raw, dims).map_err(|_| StoreError::EmbeddingFailed)
        });
        let unit = match unit {
            Ok(unit) => {
                ticket.succeed();
                unit
            }
            // Closed classification by purpose (`Purpose::degrades`): only the
            // embedder's own rejection of this query, while the search itself
            // is live, degrades to the lexical arm. Independent admission,
            // lock and storage failures keep their kind; the exhausted search
            // share has already been classified above without blaming the target.
            Err(e) if crate::model_catalog::Purpose::Query.degrades(&e) && ctl.check().is_ok() => {
                // Only a timeout opens the target's breaker: a failure is
                // fast, and a too-long query or an invalid vector says
                // nothing about the next query.
                if matches!(e, StoreError::EmbeddingTimeout) {
                    ticket.fail(self.now_ms());
                }
                pin.degrade(LexicalOnlyReason::EmbeddingProfileUnavailable);
                return Ok(None);
            }
            // A profile lost while the embedding ran is the other degradable
            // class; every other failure (authorization, lease, SQL) stands.
            Err(e) => {
                match self.query_live(p, pin, ctl) {
                    // An independent embedding/admission failure never
                    // inherits the index's retry, even if admission repaired it.
                    Err(GenerationReadError::Repaired(_)) => return Err(e.into()),
                    live => live?,
                }
                if pin.lexical() {
                    return Ok(None);
                }
                return Err(e.into());
            }
        };
        observer(SearchStage::AfterEmbedding)?;
        self.query_live(p, pin, ctl)?;
        Ok((!pin.lexical()).then_some(unit))
    }
    #[allow(clippy::too_many_arguments)]
    #[allow(clippy::type_complexity)]
    fn hybrid(
        &self,
        p: &LocalPrincipal,
        pin: &Pin,
        query: (&str, Option<Vec<f32>>),
        eligible: &Eligibility,
        guide_reserved: usize,
        exact_path: Option<&str>,
        page_level: bool,
        ctl: &SearchControl,
        observer: &mut dyn FnMut(SearchStage) -> Result<(), StoreError>,
    ) -> Result<Vec<(i64, Ranked)>, GenerationReadError> {
        let (text, vector) = query;
        let conn = pin.lease.connection();
        let mut vector_rows = None;
        if let Some(unit) = vector {
            observer(SearchStage::Vector)?;
            self.query_live(p, pin, ctl)?;
            if !pin.lexical() {
                vector_rows = Some(
                    vector_arm(conn, pin.lease.meta(), &unit, eligible, guide_reserved)
                        .map_err(GenerationReadError::ReadFailed)?,
                );
            }
        }
        observer(SearchStage::Fts)?;
        self.query_live(p, pin, ctl)?;
        // A profile lost after the vector arm ran: its ranks never serve.
        if pin.lexical() {
            vector_rows = None;
        }
        // The lexical arm of a hybrid ranking keeps majority matches only.
        let fts = fts_arm(
            conn,
            pin.lease.meta(),
            text,
            vector_rows.is_some(),
            eligible,
            guide_reserved,
        )
        .map_err(GenerationReadError::ReadFailed)?;
        let mut ids = BTreeMap::new();
        let mut arms = vec![];
        let mut arm = |rows: Vec<ArmRow>| {
            arms.push(
                rows.into_iter()
                    .map(|(id, path, index)| {
                        ids.insert((path.clone(), index), id);
                        (path, index)
                    })
                    .collect::<Vec<_>>(),
            );
        };
        if let Some(rows) = vector_rows {
            arm(rows);
        }
        arm(fts);
        let ran = arms.len() as f64;
        // Page-level policy (TS twin): fuse by page over the full bounded
        // candidate list, then suppress near-duplicate pages using each page's
        // selected representative chunk text. Identifier queries skip both the
        // penalty and the suppression. A documentId / pathPrefix / row-filtered
        // search keeps chunk fusion.
        let identifier = identifier_query(text);
        let kinds = if page_level {
            eligible.page_kind_by_path.clone()
        } else {
            BTreeMap::new()
        };
        let fused = if page_level {
            let fused_pages = fuse_page_ranks(&arms, &kinds, identifier);
            let texts = representative_chunk_texts(conn, &fused_pages, &ids)
                .map_err(GenerationReadError::ReadFailed)?;
            suppress_near_duplicates(fused_pages, &texts, &kinds, identifier)
        } else {
            fuse_ranks(&arms)
        };
        // Deterministic exact basename/path hit promoted to #1 (removing any
        // existing entry for that page so a page is reliably promoted and never
        // duplicated across chunks). Preserves the page's fused score when an
        // arm already ranked it (promotion decides order, never a score bonus),
        // and uses 0 (normalized to 1) only when neither arm ranked it. Gated on
        // `!eligible.filtered` so ANY active filter (kind, type, title, tags,
        // timestamp, pathPrefix, documentId, structured rows) prevents injecting
        // an excluded document.
        let fused: Vec<Ranked> = match exact_path {
            Some(path) if page_level && !eligible.filtered => {
                if let Some((hit_id, hit_path, hit_index)) =
                    exact_first_chunk(conn, path).map_err(GenerationReadError::ReadFailed)?
                {
                    ids.entry((hit_path.clone(), hit_index)).or_insert(hit_id);
                    let existing_rrf = fused
                        .iter()
                        .find(|(p, _, _)| p == &hit_path)
                        .map_or(0., |(_, _, rrf)| *rrf);
                    let mut ordered = Vec::with_capacity(fused.len() + 1);
                    ordered.push((hit_path.clone(), hit_index, existing_rrf));
                    ordered.extend(fused.into_iter().filter(|(p, _, _)| p != &hit_path));
                    ordered
                } else {
                    fused
                }
            }
            _ => fused,
        };
        fused
            .into_iter()
            .map(|(path, index, rrf)| {
                ids.get(&(path.clone(), index))
                    .copied()
                    .map(|id| {
                        // The fused page score already carries the code-page
                        // multiplier exactly once; the reply score normalizes
                        // the same value, never re-applies the penalty (TS
                        // twin: an injected exact hit reports 1).
                        let score = if rrf == 0. {
                            1.
                        } else {
                            normalized_score(rrf, ran)
                        };
                        (id, (path, index, score))
                    })
                    .ok_or(StoreError::IndexUnavailable)
            })
            .collect::<Result<_, StoreError>>()
            .map_err(GenerationReadError::from)
    }
    /// Trusted host seam for an already admitted embedding call. Production
    /// adapters pass credential/authority admission separately below.
    pub async fn search_generation(
        &self,
        p: &LocalPrincipal,
        input: SearchInput,
        ctl: &SearchControl,
        mut embed: impl AsyncFnMut(&ProfileSnapshot, &str) -> Result<Vec<f64>, StoreError>,
        observer: &mut dyn FnMut(SearchStage) -> Result<(), StoreError>,
    ) -> Result<SearchOutput, StoreError> {
        self.search_generation_admitted(
            p,
            input,
            ctl,
            async |pin, text, call| call.run(embed(pin, text)).await,
            observer,
        )
        .await
    }
    async fn search_generation_admitted(
        &self,
        p: &LocalPrincipal,
        input: SearchInput,
        ctl: &SearchControl,
        embed: impl AsyncFnMut(
            &ProfileSnapshot,
            &str,
            &QueryEmbeddingControl,
        ) -> Result<Vec<f64>, StoreError>,
        observer: &mut dyn FnMut(SearchStage) -> Result<(), StoreError>,
    ) -> Result<SearchOutput, StoreError> {
        self.search_generation_admitted_mode(p, input, ctl, embed, observer)
            .await
            .map(|(out, _)| out)
    }
    /// [`Self::search_generation_admitted`] that also says whether the reply
    /// was ranked by the keyword arm alone (the final effective mode, not
    /// read from the hits): `knowledge_search_all`'s `lexical_only`.
    pub(crate) async fn search_generation_admitted_mode(
        &self,
        p: &LocalPrincipal,
        input: SearchInput,
        ctl: &SearchControl,
        mut embed: impl AsyncFnMut(
            &ProfileSnapshot,
            &str,
            &QueryEmbeddingControl,
        ) -> Result<Vec<f64>, StoreError>,
        observer: &mut dyn FnMut(SearchStage) -> Result<(), StoreError>,
    ) -> Result<(SearchOutput, bool), StoreError> {
        check_input::<KnowledgeSearch>(&input)?;
        ctl.check()?;
        self.authorize(p, &input.kb_id, Permission::Read)?;
        let result = self
            .search_generation_admitted_once(p, input.clone(), ctl, &mut embed, observer)
            .await;
        if let Err(GenerationReadError::Repaired(_generation)) = &result {
            ctl.check()?;
            return self
                .search_generation_admitted_once(p, input, ctl, &mut embed, observer)
                .await
                .map_err(GenerationReadError::into_store_error);
        }
        result.map_err(GenerationReadError::into_store_error)
    }
    async fn search_generation_admitted_once(
        &self,
        p: &LocalPrincipal,
        input: SearchInput,
        ctl: &SearchControl,
        mut embed: impl AsyncFnMut(
            &ProfileSnapshot,
            &str,
            &QueryEmbeddingControl,
        ) -> Result<Vec<f64>, StoreError>,
        observer: &mut dyn FnMut(SearchStage) -> Result<(), StoreError>,
    ) -> Result<(SearchOutput, bool), GenerationReadError> {
        let text = crate::sensitive_text::prepare_embedding_query(&input.query)?;
        // The exact document path a query names (basename or full path with a
        // known extension), or None. Decided on the raw text BEFORE any FTS
        // tokenization so `checkout-retry.ts` is one lookup, never three
        // AND-ed terms (TS twin `exactPathQuery`).
        let exact_path = exact_path_query(&text);
        observer(SearchStage::BeforeAdmission)?;
        let mut pin = self.query_pin(p, &input.kb_id, None, ctl)?;
        observer(SearchStage::Pinned)?;
        install(pin.lease.connection_mut(), ctl)?;
        let conn = pin.lease.connection();
        let prepared = async {
            let vector = self
                .query_vector(p, &pin, &text, ctl, &mut embed, observer)
                .await?;
            let eligible = prepare_eligible(
                conn,
                &StructuredFilters::default(),
                input.path_prefix.as_ref().map(KbPathPrefix::as_str),
                input.document_id.as_deref(),
                // The kind filter restricts the eligible set exactly as on the
                // server (TS `search.ts` passes `kindFilter: input.kind ?? null`).
                match input.kind.as_ref() {
                    Some(kb_client::types::PageKind::Guide) => Some("guide"),
                    Some(kb_client::types::PageKind::Code) => Some("code"),
                    None => None,
                },
                ctl,
                observer,
            )
            .map_err(GenerationReadError::ReadFailed)?;
            Ok((vector, eligible))
        }
        .await;
        ctl.check()?;
        let (mut vector, eligible) = prepared.map_err(|e| self.sql_failure(p, &pin, e, ctl))?;
        loop {
            let out = (|| {
                // Reserved guide slots: off for identifier/exact queries and
                // when the filter asks for code (TS twin `readHybridTask`); a
                // pathPrefix/documentId search keeps the chunk-level fusion and
                // needs no reservation either.
                let kind_filter = match input.kind.as_ref() {
                    Some(kb_client::types::PageKind::Guide) => Some("guide"),
                    Some(kb_client::types::PageKind::Code) => Some("code"),
                    None => None,
                };
                let guide_reserved = if identifier_query(&text)
                    || exact_path.is_some()
                    || kind_filter == Some("code")
                    || input.path_prefix.is_some()
                    || input.document_id.is_some()
                {
                    0
                } else {
                    GUIDE_CANDIDATES_PER_ARM
                };
                // Page-level ranking only on plain searches: a documentId or
                // exact-file pathPrefix search keeps chunk-level fusion (TS
                // twin `isPageLevelSearch`).
                let page_level = input.document_id.is_none() && input.path_prefix.is_none();
                let ranked = self.hybrid(
                    p,
                    &pin,
                    (&text, vector.take()),
                    &eligible,
                    guide_reserved,
                    exact_path.as_deref(),
                    page_level,
                    ctl,
                    observer,
                )?;
                let ctx = context(&pin);
                let results = ranked
                    .into_iter()
                    .take(input.limit.unwrap_or(6) as usize)
                    .map(|(id, r)| {
                        citation::project(conn, id, None, r.2, &ctx)
                            .map_err(GenerationReadError::ReadFailed)
                    })
                    .collect::<Result<_, _>>()?;
                Ok(SearchOutput {
                    results,
                    generation_id: pin.lease.snapshot.id.clone(),
                    freshness: pin.status.freshness,
                    indexed_commit_sha: pin.status.indexed_commit_sha.clone(),
                    head_sha: pin.status.head_sha.clone(),
                    index_notices: notices(&pin),
                })
            })();
            ctl.check()?;
            let out = out.map_err(|e| self.sql_failure(p, &pin, e, ctl))?;
            observer(SearchStage::BeforeReturn)?;
            let ranked_lexical = pin.lexical();
            self.finish_query::<KnowledgeSearch>(p, &pin, ctl, &out)?;
            // The final check degraded the mode: rank again lexically, never
            // return vector ranks of a profile that can no longer serve.
            if pin.lexical() == ranked_lexical {
                return Ok((out, ranked_lexical));
            }
        }
    }
    pub async fn structured_search_generation(
        &self,
        p: &LocalPrincipal,
        input: StructuredSearchInput,
        ctl: &SearchControl,
        mut embed: impl AsyncFnMut(&ProfileSnapshot, &str) -> Result<Vec<f64>, StoreError>,
        observer: &mut dyn FnMut(SearchStage) -> Result<(), StoreError>,
    ) -> Result<StructuredSearchOutput, StoreError> {
        self.structured_search_generation_admitted(
            p,
            input,
            ctl,
            async |pin, text, call| call.run(embed(pin, text)).await,
            observer,
        )
        .await
    }
    async fn structured_search_generation_admitted(
        &self,
        p: &LocalPrincipal,
        input: StructuredSearchInput,
        ctl: &SearchControl,
        mut embed: impl AsyncFnMut(
            &ProfileSnapshot,
            &str,
            &QueryEmbeddingControl,
        ) -> Result<Vec<f64>, StoreError>,
        observer: &mut dyn FnMut(SearchStage) -> Result<(), StoreError>,
    ) -> Result<StructuredSearchOutput, StoreError> {
        check_input::<StructuredSearch>(&input)?;
        ctl.check()?;
        self.authorize(p, &input.kb_id, Permission::Read)?;
        let result = self
            .structured_search_generation_admitted_once(p, input.clone(), ctl, &mut embed, observer)
            .await;
        if input.cursor.as_ref().and_then(Option::as_ref).is_none()
            && let Err(GenerationReadError::Repaired(_generation)) = &result
        {
            ctl.check()?;
            return self
                .structured_search_generation_admitted_once(p, input, ctl, &mut embed, observer)
                .await
                .map_err(GenerationReadError::into_store_error);
        }
        match result {
            // A continuation cannot change its generation or ranking keys.
            Err(GenerationReadError::Repaired(_)) => Err(StoreError::InvalidCursor),
            result => result.map_err(GenerationReadError::into_store_error),
        }
    }
    async fn structured_search_generation_admitted_once(
        &self,
        p: &LocalPrincipal,
        input: StructuredSearchInput,
        ctl: &SearchControl,
        mut embed: impl AsyncFnMut(
            &ProfileSnapshot,
            &str,
            &QueryEmbeddingControl,
        ) -> Result<Vec<f64>, StoreError>,
        observer: &mut dyn FnMut(SearchStage) -> Result<(), StoreError>,
    ) -> Result<StructuredSearchOutput, GenerationReadError> {
        let filters:StructuredFilters=serde_json::from_value(json!({"type":input.r#type,"title":input.title,"tags":input.tags,"timestamp":input.timestamp,"structured":input.structured})).map_err(|_|StoreError::IndexUnavailable)?;
        // Validate inverted ranges even when the generation contains zero documents.
        let dummy = StructuredDocument {
            r#type: None,
            title: None,
            title_folded: None,
            kind: "guide".into(),
            display_title: None,
            headings: vec![],
            tags: vec![],
            timestamp: "2000-01-01T00:00:00Z".into(),
            rows: vec![],
        };
        match_structured_document(&dummy, &filters)?;
        let text = input
            .query
            .as_deref()
            .map(crate::sensitive_text::prepare_embedding_query)
            .transpose()?;
        // The ranking policy version and kind filter are part of the page
        // order a cursor pages through: a deploy that changes the policy (or
        // a different kind filter) refuses the stale cursor cleanly
        // (INVALID_CURSOR) instead of silently paging a differently-ranked
        // order (TS twin `cursorBinding`).
        let binding = Binding {
            actor_key: p.actor_key(),
            kb_id: input.kb_id.to_string(),
            filter_hash: cursor::filter_hash(&[json!({
                "v":1,
                "op":"structured_search",
                "mode":if text.is_some() {"hybrid"} else {"structured"},
                "query":text,
                "kind":input.kind.as_ref().map(|k| match k {
                    kb_client::types::PageKind::Guide => "guide",
                    kb_client::types::PageKind::Code => "code",
                }),
                "rankingPolicy":crate::search::RANKING_POLICY_VERSION,
                "filters":filters,
            })
            .to_string()
            .as_bytes()]),
            sort_key: if text.is_some() {
                "hybrid"
            } else {
                "structured"
            },
        };
        let prior = input
            .cursor
            .as_ref()
            .and_then(Option::as_ref)
            .map(|c| cursor::verify(&self.cursor_key, c, &binding, None, self.now_ms()))
            .transpose()?;
        let (requested, after) = match &prior {
            Some(c) => {
                let (id, key) = c
                    .last_key
                    .as_deref()
                    .and_then(|k| k.split_once(':'))
                    .ok_or(StoreError::InvalidCursor)?;
                (
                    Some(KbId::parse(id).map_err(|_| StoreError::InvalidCursor)?),
                    Some(key),
                )
            }
            None => (None, None),
        };
        observer(SearchStage::BeforeAdmission)?;
        let mut pin = self
            .query_pin(p, &input.kb_id, requested.as_ref(), ctl)
            .map_err(|e| {
                if requested.is_some()
                    && matches!(e, GenerationReadError::Failed(StoreError::IndexUnavailable))
                {
                    StoreError::InvalidCursor.into()
                } else {
                    e
                }
            })?;
        if prior
            .as_ref()
            .is_some_and(|c| c.revision.as_ref() != Some(&pin.lease.snapshot.commit_sha))
        {
            return Err(StoreError::InvalidCursor.into());
        }
        observer(SearchStage::Pinned)?;
        // A continuation of a ranked page keeps that page's ranking mode
        // (`h:`/`l:` in the signed key): a keyword-ranked first page stays
        // keyword-ranked even if the profile recovered (keyword ranking is
        // allowed whenever read authority holds).
        let pinned_mode = match (text.is_some(), after) {
            (true, Some(key)) => Some(RankMode::parse(key)?),
            _ => None,
        };
        if pinned_mode == Some(RankMode::Lexical) {
            pin.degrade(self.pinned_lexical_reason(&pin)?);
        }
        install(pin.lease.connection_mut(), ctl)?;
        let conn = pin.lease.connection();
        let limit = input.limit.unwrap_or(20) as usize;
        // Ranked pages: vector and eligibility once, then rank, project and
        // run the final check; a mode degraded by that check ranks again
        // lexically. Queryless pages never depend on a profile.
        let prepared = async {
            match text.as_deref() {
                Some(text) => {
                    let vector = self
                        .query_vector(p, &pin, text, ctl, &mut embed, observer)
                        .await?;
                    let kind_filter = input.kind.as_ref().map(|k| match k {
                        kb_client::types::PageKind::Guide => "guide",
                        kb_client::types::PageKind::Code => "code",
                    });
                    let eligible =
                        prepare_eligible(conn, &filters, None, None, kind_filter, ctl, observer)
                            .map_err(GenerationReadError::ReadFailed)?;
                    // The structured hybrid lane runs the same reader task as
                    // the plain one (TS `hybridArms` → `readHybridTask`): the
                    // reserved guide arms run on every ranked search —
                    // row-filtered lanes included, where `prepare_eligible`
                    // collects guide ids only from the retained chunks — and
                    // turn off for identifier/exact queries and kind=code.
                    let exact_path = exact_path_query(text);
                    let guide_reserved = if identifier_query(text)
                        || exact_path.is_some()
                        || kind_filter == Some("code")
                    {
                        0
                    } else {
                        GUIDE_CANDIDATES_PER_ARM
                    };
                    Ok::<_, GenerationReadError>((
                        vector,
                        eligible,
                        Some((text, guide_reserved, exact_path)),
                    ))
                }
                None => {
                    let kind_filter = input.kind.as_ref().map(|k| match k {
                        kb_client::types::PageKind::Guide => "guide",
                        kb_client::types::PageKind::Code => "code",
                    });
                    prepare_eligible(conn, &filters, None, None, kind_filter, ctl, observer)
                        .map_err(GenerationReadError::ReadFailed)?;
                    Ok::<_, GenerationReadError>((None, Eligibility::default(), None))
                }
            }
        }
        .await;
        ctl.check()?;
        let (mut vector, eligible, ranked_lane) =
            prepared.map_err(|e| self.sql_failure(p, &pin, e, ctl))?;
        loop {
            let work = (|| {
                let mut ctx = context(&pin);
                let mut page = vec![];
                if let Some((text, guide_reserved, exact_path)) = ranked_lane.as_ref() {
                    let ranked = self.hybrid(
                        p,
                        &pin,
                        (text, vector.take()),
                        &eligible,
                        *guide_reserved,
                        exact_path.as_deref(),
                        filters.structured.as_ref().is_none_or(|c| c.is_empty()),
                        ctl,
                        observer,
                    )?;
                    // A hybrid-ranked page cannot continue in keyword ranking:
                    // its keys mean nothing there. The cursor is refused (the
                    // caller restarts the search, which then ranks keyword-only).
                    if pinned_mode == Some(RankMode::Hybrid) && pin.lexical() {
                        return Err(StoreError::InvalidCursor.into());
                    }
                    let mode = RankMode::of(&pin);
                    ctx = context(&pin);
                    let start = match after {
                        None => 0,
                        Some(key) => {
                            ranked
                                .iter()
                                .position(|(_, r)| hybrid_key(mode, r) == key)
                                .ok_or(StoreError::InvalidCursor)?
                                + 1
                        }
                    };
                    for (id, r) in ranked.into_iter().skip(start).take(limit + 1) {
                        let raw:Option<String>=conn.query_row("SELECT m.raw FROM row_links l JOIN eligible e ON e.id=l.id JOIN matched_rows m ON m.path=e.path AND m.row_index=l.row_index WHERE l.id=?1 ORDER BY l.row_index LIMIT 1",[id],|r|r.get(0)).map_err(|e| GenerationReadError::ReadFailed(e.into()))?;
                        let row = raw
                            .as_deref()
                            .map(citation::decode::<IndexedRow>)
                            .transpose()?;
                        page.push((
                            citation::project(conn, id, row.as_ref(), r.2, &ctx)
                                .map_err(GenerationReadError::ReadFailed)?,
                            hybrid_key(mode, &r),
                        ));
                    }
                } else {
                    ctx.mode = SearchMode::Structured;
                    let (path, row) = match after {
                        None => (None, -1),
                        Some(k) => {
                            let (row, path) = k.split_once(':').ok_or(StoreError::InvalidCursor)?;
                            (
                                Some(path),
                                row.parse::<i64>().map_err(|_| StoreError::InvalidCursor)?,
                            )
                        }
                    };
                    let mut q=conn.prepare("WITH page AS (SELECT min(e.id) AS id,e.path,l.row_index FROM eligible e JOIN row_links l ON l.id=e.id WHERE (?1 IS NULL OR e.path>?1 OR (e.path=?1 AND l.row_index>?2)) GROUP BY e.path,l.row_index ORDER BY e.path,l.row_index LIMIT ?3) SELECT p.id,p.path,p.row_index,m.raw FROM page p JOIN matched_rows m ON m.path=p.path AND m.row_index=p.row_index ORDER BY p.path,p.row_index").map_err(|e| GenerationReadError::ReadFailed(e.into()))?;
                    let candidates = q
                        .query_map(params![path, row, (limit + 1) as i64], |r| {
                            Ok((
                                r.get::<_, i64>(0)?,
                                r.get::<_, String>(1)?,
                                r.get::<_, i64>(2)?,
                                r.get::<_, Option<String>>(3)?,
                            ))
                        })
                        .map_err(|e| GenerationReadError::ReadFailed(e.into()))?;
                    for candidate in candidates {
                        ctl.check()?;
                        let (id, path, row, raw) =
                            candidate.map_err(|e| GenerationReadError::ReadFailed(e.into()))?;
                        let matched = raw
                            .as_deref()
                            .map(citation::decode::<IndexedRow>)
                            .transpose()?;
                        page.push((
                            citation::project(conn, id, matched.as_ref(), 1., &ctx)
                                .map_err(GenerationReadError::ReadFailed)?,
                            format!("{row}:{path}"),
                        ));
                    }
                }
                let more = page.len() > limit;
                page.truncate(limit);
                let next_cursor = if more {
                    let key = page.last().ok_or(StoreError::IndexUnavailable)?.1.clone();
                    Some(cursor::sign_cursor(
                        &self.cursor_key,
                        &binding,
                        &Cursor {
                            revision: Some(pin.lease.snapshot.commit_sha.clone()),
                            last_key: Some(format!("{}:{key}", pin.lease.snapshot.id)),
                            expires_ms: prior
                                .as_ref()
                                .map_or(self.now_ms() + 900_000, |c| c.expires_ms),
                        },
                    )?)
                } else {
                    None
                };
                Ok(StructuredSearchOutput {
                    items: page.into_iter().map(|(h, _)| h).collect(),
                    next_cursor,
                    generation_id: pin.lease.snapshot.id.clone(),
                    freshness: pin.status.freshness,
                    indexed_commit_sha: pin.status.indexed_commit_sha.clone(),
                    head_sha: pin.status.head_sha.clone(),
                    index_notices: if text.is_some() {
                        notices(&pin)
                    } else {
                        vec![]
                    },
                })
            })();
            ctl.check()?;
            let out = work.map_err(|e| self.sql_failure(p, &pin, e, ctl))?;
            observer(SearchStage::BeforeReturn)?;
            let ranked_lexical = pin.lexical();
            self.finish_query::<StructuredSearch>(p, &pin, ctl, &out)?;
            if text.is_none() || pin.lexical() == ranked_lexical {
                return Ok(out);
            }
        }
    }
    /// Classify a read failure against the leased generation, including a
    /// repair already committed by recovery while taking the store fence.
    /// Ordinary unavailability and transient IO never authorize a retry.
    fn sql_failure(
        &self,
        p: &LocalPrincipal,
        pin: &Pin,
        error: GenerationReadError,
        ctl: &SearchControl,
    ) -> GenerationReadError {
        let e = match error {
            GenerationReadError::ReadFailed(e) => e,
            GenerationReadError::Failed(e) => return sql_error(e).into(),
            repaired @ GenerationReadError::Repaired(_) => return repaired,
        };
        let _deadline = ctl.git_scope();
        if let StoreError::Sqlite(rusqlite::Error::SqliteFailure(f, _)) = &e
            && !matches!(
                f.code,
                rusqlite::ErrorCode::OperationInterrupted
                    | rusqlite::ErrorCode::DatabaseBusy
                    | rusqlite::ErrorCode::DatabaseLocked
                    | rusqlite::ErrorCode::SystemIoFailure
                    | rusqlite::ErrorCode::DiskFull
                    | rusqlite::ErrorCode::OutOfMemory
                    | rusqlite::ErrorCode::CannotOpen
                    | rusqlite::ErrorCode::PermissionDenied
                    | rusqlite::ErrorCode::FileLockingProtocolFailed
            )
        {
            let s = &pin.lease.snapshot;
            let repair = (|| {
                ctl.check()?;
                let guard = self.lock_write(std::slice::from_ref(&s.kb_id))?;
                self.read_kb_locked(&guard, &s.kb_id)?;
                self.query_live_locked(p, pin, ctl)?;
                // Activation may have superseded s; diagnose its immutable
                // file regardless, and retire only s if it is proven corrupt.
                if self.generation_file_unreadable(&s.kb_id, &s.id, true) {
                    self.lose_generation_file(&s.kb_id, &s.id)?;
                    ctl.check()?;
                    self.generation_read_repaired(s)?;
                }
                Ok(())
            })();
            if let Err(error) = repair {
                return error;
            }
        }
        sql_error(e).into()
    }
    fn finish_query<T: Tool>(
        &self,
        p: &LocalPrincipal,
        pin: &Pin,
        ctl: &SearchControl,
        out: &T::Output,
    ) -> Result<(), GenerationReadError> {
        let _deadline = ctl.git_scope();
        let guard = self.lock_write(std::slice::from_ref(&pin.lease.snapshot.kb_id))?;
        self.read_kb_locked(&guard, &pin.lease.snapshot.kb_id)?;
        self.query_live_locked(p, pin, ctl)?;
        let encoded =
            kb_client::encode_output::<T>(out).map_err(|_| StoreError::IndexUnavailable)?;
        crate::limits::check_response_size(
            serde_json::to_vec(&encoded),
            self.response_limit.get(),
        )?;
        ctl.check().map_err(GenerationReadError::from)
    }
    async fn embed_search(
        &self,
        pin: &ProfileSnapshot,
        text: &str,
        io: &IndexEmbedder<'_>,
        call: &QueryEmbeddingControl,
        admit: &dyn Fn() -> Result<(), StoreError>,
    ) -> Result<Vec<f64>, StoreError> {
        // Closed classification: the provider and model adapters tag only
        // their own call's failure `EmbeddingFailed` (providers.rs, qwen.rs);
        // admission, store, SQL and cancellation failures keep their kind.
        match (io, &pin.builtin) {
            (
                IndexEmbedder::External { keys, egress }
                | IndexEmbedder::Routed { keys, egress, .. },
                None,
            ) => self
                .provider_embed_admitted(
                    &pin.provider_id,
                    pin.revision,
                    &[text.into()],
                    (*keys, egress, call),
                    admit,
                )
                .await?
                .pop()
                .ok_or(StoreError::IndexUnavailable),
            (
                IndexEmbedder::Builtin(runtime)
                | IndexEmbedder::Routed {
                    builtin: runtime, ..
                },
                Some(b),
            ) => {
                let live = self.model_state()?;
                if !live.same_identity(b) {
                    return Err(StoreError::IndexUnavailable);
                }
                Ok(runtime
                    .embed_query(
                        self,
                        text,
                        &live,
                        (
                            call.control_remaining(),
                            Some(call.cancel_token()),
                            Some(admit),
                            Some(call),
                        ),
                    )?
                    .vector
                    .into_iter()
                    .map(f64::from)
                    .collect())
            }
            _ => Err(StoreError::IndexUnavailable),
        }
    }
    /// The built-in runtime a search embeds with names the model cache its
    /// effective availability reads.
    pub(crate) fn attach_runtime_cache(&self, io: &IndexEmbedder<'_>) {
        if let IndexEmbedder::Builtin(runtime)
        | IndexEmbedder::Routed {
            builtin: runtime, ..
        } = io
        {
            runtime.attach(self);
        }
    }
    pub async fn search(
        &self,
        p: &LocalPrincipal,
        input: SearchInput,
        io: IndexEmbedder<'_>,
        ctl: &SearchControl,
    ) -> Result<SearchOutput, StoreError> {
        self.attach_runtime_cache(&io);
        self.search_with_mode(p, input, &io, ctl)
            .await
            .map(|(out, _)| out)
    }
    /// [`Self::search`] after [`Self::attach_runtime_cache`], also saying
    /// whether the reply came from the keyword arm alone.
    pub(crate) async fn search_with_mode(
        &self,
        p: &LocalPrincipal,
        input: SearchInput,
        io: &IndexEmbedder<'_>,
        ctl: &SearchControl,
    ) -> Result<(SearchOutput, bool), StoreError> {
        let kb = input.kb_id.clone();
        self.search_generation_admitted_mode(
            p,
            input,
            ctl,
            async |pin, text, call| {
                self.embed_search(pin, text, io, call, &|| {
                    ctl.check()?;
                    self.authorize(p, &kb, Permission::Read)?;
                    Ok(())
                })
                .await
            },
            &mut |_| Ok(()),
        )
        .await
    }
    pub async fn structured_search(
        &self,
        p: &LocalPrincipal,
        input: StructuredSearchInput,
        io: IndexEmbedder<'_>,
        ctl: &SearchControl,
    ) -> Result<StructuredSearchOutput, StoreError> {
        self.attach_runtime_cache(&io);
        let kb = input.kb_id.clone();
        self.structured_search_generation_admitted(
            p,
            input,
            ctl,
            async |pin, text, call| {
                self.embed_search(pin, text, &io, call, &|| {
                    ctl.check()?;
                    self.authorize(p, &kb, Permission::Read)?;
                    Ok(())
                })
                .await
            },
            &mut |_| Ok(()),
        )
        .await
    }
}
fn context(pin: &Pin) -> Context<'_> {
    Context {
        kb_id: &pin.lease.snapshot.kb_id,
        generation_id: &pin.lease.snapshot.id,
        commit_sha: &pin.lease.snapshot.commit_sha,
        name: &pin.name,
        freshness: pin.status.freshness,
        mode: if pin.lexical() {
            SearchMode::Lexical
        } else {
            SearchMode::Hybrid
        },
    }
}
fn notices(pin: &Pin) -> Vec<IndexNotice> {
    let kb_id = pin.lease.snapshot.kb_id.clone();
    if let Some(detail) = pin.lexical_only() {
        return vec![IndexNotice::LexicalOnly(LexicalOnlyNotice {
            kb_id,
            code: LexicalOnlyCode,
            detail,
        })];
    }
    pin.status
        .rebuild_pending
        .map(|detail| {
            vec![IndexNotice::RebuildPending(RebuildPendingNotice {
                kb_id,
                code: RebuildPendingCode,
                detail,
            })]
        })
        .unwrap_or_default()
}
/// The ranking mode a structured-search page was ordered by; continuation
/// keys carry it so later pages keep the same order (TS `RankMode`).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum RankMode {
    Hybrid,
    Lexical,
}
impl RankMode {
    fn of(pin: &Pin) -> Self {
        if pin.lexical() {
            Self::Lexical
        } else {
            Self::Hybrid
        }
    }
    fn parse(key: &str) -> Result<Self, StoreError> {
        match key.split_once(':') {
            Some(("h", _)) => Ok(Self::Hybrid),
            Some(("l", _)) => Ok(Self::Lexical),
            _ => Err(StoreError::InvalidCursor),
        }
    }
}
fn hybrid_key(mode: RankMode, r: &Ranked) -> String {
    let tag = match mode {
        RankMode::Hybrid => "h",
        RankMode::Lexical => "l",
    };
    format!("{tag}:{}:{}:{}", r.2, r.1, r.0)
}
fn sql_error(e: StoreError) -> StoreError {
    match e {
        StoreError::Sqlite(_) => StoreError::IndexUnavailable,
        _ => e,
    }
}
/// FTS5 string literal: double quotes inside are doubled.
fn fts_string(text: &str) -> String {
    format!("\"{}\"", text.replace('"', "\"\""))
}
fn alnum_runs(text: &str) -> Vec<&str> {
    text.split(|c: char| !c.is_alphanumeric())
        .filter(|s| !s.is_empty())
        .collect()
}
static STOPWORDS: std::sync::LazyLock<BTreeSet<String>> = std::sync::LazyLock::new(|| {
    let lists: BTreeMap<String, serde_json::Value> = serde_json::from_str(include_str!(
        "../../../../../packages/api/src/lib/kb/fixtures/stopwords.json"
    ))
    .unwrap_or_default();
    lists
        .values()
        .filter_map(serde_json::Value::as_array)
        .flatten()
        .filter_map(|w| w.as_str().map(str::to_owned))
        .collect()
});
fn is_stopword(run: &str) -> bool {
    STOPWORDS.contains(&run.to_lowercase())
}
/// The lexical arm's query units (TS `ftsUnits`, shared corpus
/// `fixtures/fts-query.json`), each an FTS5 MATCH expression: text between a
/// pair of double quotes (curly quotes count as straight ones) is one exact
/// phrase of its alphanumeric runs, stopwords included, an unpaired quote is
/// ignored; elsewhere each whitespace-separated word is one unit (a punctuated
/// word requires all of its runs). Unquoted stopword runs
/// (`fixtures/stopwords.json`, every locale) are dropped, and a word left with
/// no run is dropped; if that leaves no unit, the units keep their stopwords.
/// Units are de-duplicated case-insensitively, first kept; every unit of the
/// (at most 1024-scalar) query takes part. Every term is a quoted FTS5 string.
/// Whether `raw` is an exact identifier-style query, decided BEFORE any FTS
/// parsing (TS twin `isIdentifierQuery` in `index-file/format.ts`): a
/// snake_case run, an inner-camelCase run, a `::`-qualified path, a `token()`
/// call shape, or a filename/path with a known extension. Ordinary prose is
/// never an identifier query: acronyms (AI, JSON, Next.js), document types
/// (.docx), hyphenated words (e-mail) and quoted phrases all return false.
pub fn identifier_query(raw: &str) -> bool {
    let query = raw.trim();
    if query.is_empty() || query.chars().count() > 1024 {
        return false;
    }
    if query.contains("::") {
        return true;
    }
    // `token(...)` call shape: `[A-Za-z0-9_$]\([^()]*\)` (exact match with TS
    // `isIdentifierQuery`: no whitespace before `(`, no nested parens inside).
    let bytes = query.as_bytes();
    for at in 1..bytes.len() {
        let prev = bytes[at - 1];
        if bytes[at] == b'('
            && (prev.is_ascii_alphanumeric() || prev == b'_' || prev == b'$')
            && bytes[at + 1..]
                .iter()
                .take_while(|&&b| b != b'(')
                .any(|&b| b == b')')
        {
            return true;
        }
    }
    for run in query.split(|c: char| !(c.is_ascii_alphanumeric() || c == '_' || c == '$')) {
        if run.is_empty() {
            continue;
        }
        let bytes = run.as_bytes();
        for pair in bytes.windows(2) {
            let inner_camel = (pair[0].is_ascii_lowercase() || pair[0].is_ascii_digit())
                && pair[1].is_ascii_uppercase();
            let digit_boundary = pair[0].is_ascii_alphabetic() && pair[1].is_ascii_digit();
            if inner_camel || digit_boundary {
                return true;
            }
        }
        if run.len() > 1 && run.contains('_') {
            return true;
        }
    }
    // A last token with a known code/document extension (TS `/(^|[/\\])[\w.@-]+\.(...)$/i`).
    let last = query.split_whitespace().next_back().unwrap_or("");
    let Some((stem, ext)) = last.rsplit_once('.') else {
        return false;
    };
    let basename = stem.rsplit(['/', '\\']).next().unwrap_or("");
    !basename.is_empty()
        && basename
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '.' | '@' | '-'))
        && KNOWN_EXTENSIONS
            .iter()
            .any(|known| ext.eq_ignore_ascii_case(known))
}

/// Filename extensions that make a last token a filename/path query.
const KNOWN_EXTENSIONS: &[&str] = &[
    "ts", "tsx", "js", "jsx", "mjs", "cjs", "rs", "py", "rb", "go", "java", "kt", "swift", "c",
    "h", "cpp", "hpp", "cs", "php", "sh", "bash", "zsh", "sql", "md", "markdown", "json", "yml",
    "yaml", "toml", "html", "css", "scss", "vue", "svelte",
];

/// The exact document path a query names (basename or full path with an
/// extension), or None. Decided on the raw text BEFORE any FTS tokenization so
/// `checkout-retry.ts` is one lookup, never three AND-ed terms (TS twin
/// `exactPathQuery` in `search.ts`).
fn exact_path_query(text: &str) -> Option<String> {
    if !identifier_query(text) {
        return None;
    }
    let trimmed = text.trim();
    if trimmed.is_empty() || trimmed.chars().count() > 256 {
        return None;
    }
    let candidate = trimmed.split_whitespace().next_back()?;
    let dotted = candidate.rsplit_once('.')?;
    if dotted.0.is_empty()
        || dotted.1.is_empty()
        || !dotted.1.chars().all(|c| c.is_ascii_alphanumeric())
    {
        return None;
    }
    let stem_ok = dotted.0.rsplit(['/', '\\']).next().is_some_and(|stem| {
        !stem.is_empty()
            && stem
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '.' | '@' | '-'))
    });
    stem_ok.then(|| candidate.to_owned())
}

/// The exact document's first chunk (deterministic basename/path lookup):
/// matches exact path, `<path>.md`, or nested basenames (`%/<path>` /
/// `%/<path>.md`) with deterministic tie-breaking (exact path first, then
/// shortest path, then lexicographical path, then lowest chunk_index)
/// (TS twin in `index-file/reader.ts`).
fn exact_first_chunk(
    conn: &Connection,
    path: &str,
) -> Result<Option<(i64, String, u64)>, StoreError> {
    let normalized = path.replace('\\', "/");
    Ok(conn
        .query_row(
            "SELECT c.id, c.path, c.chunk_index
             FROM chunks c JOIN documents d ON d.path = c.path
             WHERE (
               c.path = ?1
               OR c.path = ?1 || '.md'
               OR substr(c.path, -(length(?1) + 1)) = '/' || ?1
               OR substr(c.path, -(length(?1) + 4)) = '/' || ?1 || '.md'
             )
             ORDER BY
               CASE
                 WHEN c.path = ?1 THEN 0
                 WHEN c.path = ?1 || '.md' THEN 1
                 WHEN substr(c.path, -(length(?1) + 1)) = '/' || ?1 THEN 2
                 ELSE 3
               END,
               length(c.path),
               c.path,
               c.chunk_index
             LIMIT 1",
            [normalized],
            |r| {
                Ok((
                    r.get::<_, i64>(0)?,
                    r.get::<_, String>(1)?,
                    u64::from(r.get::<_, u32>(2)?),
                ))
            },
        )
        .optional()?)
}

/// Representative chunk text per fused page for near-duplicate suppression:
/// reads only the selected representative chunk's full `text` for each page in
/// `fused_pages` (matching TS `representativePageTexts` in `search.ts`).
fn representative_chunk_texts(
    conn: &Connection,
    fused_pages: &[Ranked],
    ids: &BTreeMap<(String, u64), i64>,
) -> Result<BTreeMap<String, String>, StoreError> {
    let mut id_to_path: BTreeMap<i64, String> = BTreeMap::new();
    let mut chunk_ids: Vec<i64> = Vec::with_capacity(fused_pages.len());
    for (path, chunk_index, _) in fused_pages {
        if let Some(&id) = ids.get(&(path.clone(), *chunk_index)) {
            id_to_path.insert(id, path.clone());
            chunk_ids.push(id);
        }
    }
    if chunk_ids.is_empty() {
        return Ok(BTreeMap::new());
    }
    let json_ids = serde_json::to_string(&chunk_ids).map_err(|_| StoreError::IndexUnavailable)?;
    let mut stmt =
        conn.prepare("SELECT id, text FROM chunks WHERE id IN (SELECT value FROM json_each(?1))")?;
    let mut rows = stmt.query([json_ids])?;
    let mut texts = BTreeMap::new();
    while let Some(r) = rows.next()? {
        let id: i64 = r.get(0)?;
        let text: String = r.get(1)?;
        if let Some(path) = id_to_path.get(&id) {
            texts.insert(path.clone(), text);
        }
    }
    Ok(texts)
}

/// Five-word shingles of `text` (lowercase Unicode alphanumeric runs — matching
/// TS `/[\p{Alphabetic}\p{N}]+/gu`, splitting on `_`). When there are at least
/// 5 words, only true 5-word windows are emitted (never trailing 1..4-word
/// suffixes); 1..4 words emit a single shingle of all words; empty text emits
/// an empty set (TS twin `shingleSet`).
fn shingles(text: &str) -> BTreeSet<String> {
    let lowered = text.to_lowercase();
    let words = lowered
        .split(|c: char| !c.is_alphanumeric())
        .filter(|w| !w.is_empty())
        .collect::<Vec<_>>();
    let mut set = BTreeSet::new();
    if words.is_empty() {
        return set;
    }
    if words.len() < 5 {
        set.insert(words.join(" "));
        return set;
    }
    for at in 0..=(words.len() - 5) {
        set.insert(words[at..at + 5].join(" "));
    }
    set
}

/// Deterministic near-duplicate suppression over the full fused page list,
/// before any paging (TS twin `suppressNearDuplicates`): a page whose 5-word
/// shingles share >= 0.6 of the smaller set with an already-kept page is
/// dropped, walking best-first. A code page never suppresses a guide page, and
/// identifier/exact queries skip suppression entirely.
pub fn suppress_near_duplicates(
    hits: Vec<Ranked>,
    texts: &BTreeMap<String, String>,
    kinds: &BTreeMap<String, String>,
    identifier_query: bool,
) -> Vec<Ranked> {
    if identifier_query || hits.len() < 2 {
        return hits;
    }
    let mut kept: Vec<Ranked> = vec![];
    let mut kept_shingles: Vec<Option<BTreeSet<String>>> = vec![];
    for hit in hits {
        let kind = kinds.get(&hit.0).map(String::as_str);
        let mine = texts.get(&hit.0).map(|t| shingles(t));
        let mut duplicate = false;
        for (at, other) in kept_shingles.iter().enumerate() {
            let (Some(other), Some(mine)) = (other, &mine) else {
                continue;
            };
            if other.is_empty() || mine.is_empty() {
                continue;
            }
            // A code page never suppresses a guide page.
            if kind == Some("guide") && kinds.get(&kept[at].0).map(String::as_str) == Some("code") {
                continue;
            }
            let (small, large) = if other.len() <= mine.len() {
                (other, mine)
            } else {
                (mine, other)
            };
            let shared = small.iter().filter(|s| large.contains(*s)).count();
            if (shared as f64) / (small.len() as f64) >= 0.6 {
                duplicate = true;
                break;
            }
        }
        if !duplicate {
            kept_shingles.push(mine);
            kept.push(hit);
        }
    }
    kept
}

pub fn fts_units(text: &str) -> Vec<String> {
    let parse = |drop_stopwords: bool| {
        let normalized = text.replace(['\u{201c}', '\u{201d}'], "\"");
        let parts = normalized.split('"').collect::<Vec<_>>();
        let mut units: Vec<String> = vec![];
        for (at, part) in parts.iter().enumerate() {
            if at % 2 == 1 && at + 1 < parts.len() {
                let runs = alnum_runs(part);
                if !runs.is_empty() {
                    units.push(fts_string(&runs.join(" ")));
                }
                continue;
            }
            for word in part.split(char::is_whitespace) {
                let mut runs = alnum_runs(word);
                if drop_stopwords {
                    runs.retain(|r| !is_stopword(r));
                }
                match runs.as_slice() {
                    [] => {}
                    [run] => units.push(fts_string(run)),
                    runs => units.push(format!(
                        "({})",
                        runs.iter()
                            .map(|r| fts_string(r))
                            .collect::<Vec<_>>()
                            .join(" AND ")
                    )),
                }
            }
        }
        let mut seen = BTreeSet::new();
        units.retain(|u| seen.insert(u.to_lowercase()));
        units
    };
    let units = parse(true);
    if units.is_empty() {
        parse(false)
    } else {
        units
    }
}
/// Any-unit FTS5 MATCH text; no unit => `""` (matches nothing).
fn fts_match(units: &[String]) -> String {
    if units.is_empty() {
        "\"\"".into()
    } else {
        units.join(" OR ")
    }
}
/// (TS `lexicalCoverageFloor`): the fewest distinct units a lexical
/// candidate must match. Lexical-only keeps every any-unit match; the lexical
/// arm of a hybrid search keeps only a strict majority, so a chunk sharing one
/// incidental word with the query cannot outrank the vector arm's best hit.
pub fn coverage_floor(units: usize, hybrid: bool) -> usize {
    if hybrid { units / 2 + 1 } else { 1 }
}
/// FTS5 arm over `temp.eligible` (TS `ftsArm`): candidates match at
/// least [`coverage_floor`] units and rank by distinct units matched, then
/// bm25 over the table-global statistics, then path/ordinal. MATCH drives the
/// scan and eligibility is a membership test (`+rowid`).
fn fts_arm(
    conn: &Connection,
    meta: &index_format::FileMeta,
    text: &str,
    hybrid: bool,
    eligible: &Eligibility,
    guide_limit: usize,
) -> Result<Vec<ArmRow>, StoreError> {
    let units = fts_units(text);
    if units.is_empty() {
        return Ok(vec![]);
    }
    let floor = coverage_floor(units.len(), hybrid) as i64;
    // Format 2 ranks bm25(text, context) with the shared fixture weight; a format 1 file has
    // no context column and keeps the plain one-column bm25 (TS twin `ftsArm`).
    let bm25 = if meta.format >= 2 {
        format!(
            "bm25(chunk_fts,1.0,{}",
            index_format::fts_context_weight().expect("weight")
        ) + ")"
    } else {
        "bm25(chunk_fts)".to_string()
    };
    // Coverage: one posting scan per unit counts, in a request-scoped temp
    // table of this lease's connection, the distinct units each chunk
    // matches; every unit of the query takes part (no compound-select or
    // parameter limit applies). A single unit needs none.
    let counted = units.len() > 1;
    if counted {
        conn.execute_batch(
            "CREATE TEMP TABLE IF NOT EXISTS fts_coverage(id INTEGER PRIMARY KEY,n INTEGER NOT NULL); DELETE FROM temp.fts_coverage WHERE id IS NOT NULL;",
        )?;
        let mut count = conn.prepare("INSERT INTO temp.fts_coverage(id,n) SELECT rowid,1 FROM chunk_fts WHERE chunk_fts MATCH ?1 ON CONFLICT(id) DO UPDATE SET n=n+1")?;
        for unit in &units {
            count.execute([unit])?;
        }
    }
    // Membership table per run (TS twin): the reserved guide pass is always
    // restricted to `temp.eligible_guide`; the general pass consults
    // `temp.eligible` only when an eligibility temp table exists.
    let run = |table: Option<&str>, depth: i64| -> Result<Vec<ArmRow>, StoreError> {
        let sql = format!(
            "SELECT c.id,c.path,c.chunk_index FROM chunk_fts {} JOIN chunks c ON c.id=chunk_fts.rowid WHERE chunk_fts MATCH ?1 {} {} ORDER BY {} {},c.path,c.chunk_index LIMIT ?3",
            if counted {
                "JOIN temp.fts_coverage v ON v.id=chunk_fts.rowid"
            } else {
                ""
            },
            if counted { "AND v.n>=?2" } else { "AND ?2>0" },
            table.map_or_else(String::new, |t| format!(
                "AND +chunk_fts.rowid IN (SELECT id FROM {t})"
            )),
            if counted { "v.n DESC," } else { "" },
            bm25,
        );
        let args: [&dyn rusqlite::ToSql; 3] = [&fts_match(&units), &floor, &depth];
        let rows = conn
            .prepare(&sql)?
            .query_map(args.as_slice(), |r| {
                Ok((
                    r.get::<_, i64>(0)?,
                    r.get::<_, String>(1)?,
                    u64::from(r.get::<_, u32>(2)?),
                ))
            })?
            .collect::<Result<Vec<_>, _>>()?;
        Ok(rows)
    };
    let hits = run(
        if eligible.filtered {
            Some("eligible")
        } else {
            None
        },
        CANDIDATES_PER_ARM as i64,
    )?;
    if guide_limit == 0 {
        return Ok(hits);
    }
    let mut reserved = if eligible.guide_ids.is_empty() {
        vec![]
    } else {
        conn.execute_batch("DELETE FROM eligible_guide WHERE id IS NOT NULL;")?;
        let mut insert = conn.prepare("INSERT INTO eligible_guide VALUES(?1)")?;
        for id in &eligible.guide_ids {
            insert.execute([id])?;
        }
        run(Some("eligible_guide"), guide_limit as i64)?
    };
    reserved.extend(hits);
    Ok(reserved)
}

#[cfg(test)]
mod sqlite_control_tests {
    use super::*;
    use crate::index::chunk_context_text;
    /// The test eligibility: a filtered run over the inserted chunks, no
    /// temp tables (the membership SQL is exercised directly below).
    fn test_eligibility(chunks: i64) -> Eligibility {
        Eligibility {
            filtered: true,
            row_filtered: false,
            chunks,
            kind_by_path: Default::default(),
            guide_ids: vec![],
            page_kind_by_path: Default::default(),
        }
    }
    /// The reserved guide-only run recovers a chunk the general run's 80-slot
    /// pool starved: 100 code chunks nearer to the query fill the whole
    /// general arm, so the guide chunk only reaches the arm through
    /// `temp.eligible_guide` (TS `withGuideEligible` prepends it to the
    /// unchanged general run). Both quantizations behave identically.
    #[test]
    fn vector_arm_reserved_run_recovers_starved_guide_chunks_in_both_quantizations() {
        crate::sqlite_vec::register().expect("sqlite-vec");
        let query = index_format::unit_vector(&[1., 0., 0.], 3).expect("unit");
        let code = index_format::unit_vector(&[0.99, 0.1, 0.], 3).expect("unit");
        let guide = index_format::unit_vector(&[0., 1., 0.], 3).expect("unit");
        for q in [
            IndexQuantization::Int8,
            IndexQuantization::BinaryInt8Rescore,
        ] {
            let db = Connection::open_in_memory().expect("SQLite");
            for sql in index_format::render_ddl(q, 3).expect("ddl") {
                db.execute_batch(&sql).expect("shared DDL");
            }
            let scale = Some(
                index_format::int8_scale(
                    std::iter::once(guide.as_slice())
                        .chain(std::iter::repeat_n(code.as_slice(), 100))
                        .collect::<Vec<_>>()
                        .iter()
                        .copied(),
                )
                .expect("scale"),
            );
            db.execute(
                "INSERT INTO documents VALUES('code.md','b','c',NULL,'INDEXED',100,'{}','{}','[]')",
                [],
            )
            .expect("code document");
            db.execute(
                "INSERT INTO documents VALUES('guide.md','b2','c2',NULL,'INDEXED',100,'{\"kind\":\"guide\"}','{}','[]')",
                [],
            )
            .expect("guide document");
            db.execute_batch("CREATE TEMP TABLE eligible(id INTEGER PRIMARY KEY,path TEXT NOT NULL,chunk_index INTEGER NOT NULL); CREATE TEMP TABLE eligible_guide(id INTEGER PRIMARY KEY);")
                .expect("temp tables");
            let mut insert = db
                .prepare("INSERT INTO chunks VALUES(?1,?2,?3,0,1,0,1,'t','s','')")
                .expect("insert");
            let mut add_eligible = db
                .prepare("INSERT INTO eligible VALUES(?1,?2,?3)")
                .expect("eligible");
            let mut add_guide = db
                .prepare("INSERT INTO eligible_guide VALUES(?1)")
                .expect("guide");
            // 100 code chunks (ids 1..=100), then the guide chunk (id 101).
            for id in 1..=100u64 {
                insert
                    .execute((id as i64, "code.md", id as i64 - 1))
                    .expect("code chunk");
                index_format::insert_vectors(&db, q, id, &code, scale).expect("vector");
                add_eligible
                    .execute((id as i64, "code.md", id as i64 - 1))
                    .expect("eligible");
            }
            insert.execute((101, "guide.md", 0)).expect("guide chunk");
            index_format::insert_vectors(&db, q, 101, &guide, scale).expect("vector");
            add_eligible
                .execute((101, "guide.md", 0))
                .expect("eligible");
            add_guide.execute([101]).expect("eligible_guide");
            let meta = index_format::FileMeta {
                generation_id: String::new(),
                kb_id: String::new(),
                commit_sha: String::new(),
                fingerprint: Some(String::new()),
                dimensions: Some(3),
                quantization: Some(q),
                int8_scale: scale,
                document_count: 2,
                chunk_count: 101,
                host_snapshot: String::new(),
                format: 2,
            };
            // The production hybrid default: the UNFILTERED lane (no temp
            // `eligible` membership for the general run; only the reserved run
            // consults `temp.eligible_guide`). This is the lane whose
            // restriction the review cycle-2 P1 was about.
            let eligible = Eligibility {
                filtered: false,
                row_filtered: false,
                chunks: -1,
                kind_by_path: Default::default(),
                guide_ids: vec![101],
                page_kind_by_path: Default::default(),
            };
            // Without reservation the guide chunk is starved out of the arm;
            // with reservation it is prepended and the general run follows
            // unchanged behind it.
            let reserved = vector_arm(&db, &meta, &query, &eligible, 40).expect("reserved arm");
            assert_eq!(
                reserved.first().map(|(_, p, i)| (p.as_str(), *i)),
                Some(("guide.md", 0)),
                "the reserved run recovers the starved guide chunk first"
            );
            assert_eq!(reserved.len(), 81, "reserved run + the general pool");
            assert!(
                reserved[1..].iter().all(|(_, p, _)| p == "code.md"),
                "the general run follows the reserved run unchanged"
            );
            let plain = vector_arm(&db, &meta, &query, &eligible, 0).expect("plain arm");
            assert_eq!(plain.len(), 80);
            assert!(
                plain.iter().all(|(_, p, _)| p == "code.md"),
                "no reserved slots: the starved guide chunk stays out"
            );
        }
    }
    #[test]
    fn vector_arm_reads_every_quantization_over_eligible_in_distance_then_id_order() {
        crate::sqlite_vec::register().expect("sqlite-vec");
        let raw: [[f64; 3]; 5] = [
            [1., 0.1, 0.],
            [1., 1., 0.],
            [0., 1., 0.],
            [1., 0., 0.],
            [-1., 0.2, 0.],
        ];
        let units = raw
            .iter()
            .map(|v| index_format::unit_vector(v, 3).expect("unit"))
            .collect::<Vec<_>>();
        let query = index_format::unit_vector(&[1., 0., 0.], 3).expect("unit");
        for q in [
            IndexQuantization::Int8,
            IndexQuantization::BinaryInt8Rescore,
        ] {
            let db = Connection::open_in_memory().expect("SQLite");
            for sql in index_format::render_ddl(q, 3).expect("ddl") {
                db.execute_batch(&sql).expect("shared DDL");
            }
            let scale =
                Some(index_format::int8_scale(units.iter().map(Vec::as_slice)).expect("scale"));
            db.execute(
                "INSERT INTO documents VALUES('a.md','b','c',NULL,'INDEXED',5,'{}','{}','[]')",
                [],
            )
            .expect("document");
            db.execute_batch("CREATE TEMP TABLE eligible(id INTEGER PRIMARY KEY,path TEXT NOT NULL,chunk_index INTEGER NOT NULL)")
                .expect("eligible");
            for (i, unit) in units.iter().enumerate() {
                let id = i as u64 + 1;
                db.execute(
                    "INSERT INTO chunks VALUES(?1,'a.md',?2,0,1,0,1,'t','s','')",
                    (id as i64, i as i64),
                )
                .expect("chunk");
                index_format::insert_vectors(&db, q, id, unit, scale).expect("vectors");
                // Chunk 4 is the exact match but not eligible.
                if id != 4 {
                    db.execute(
                        "INSERT INTO eligible VALUES(?1,'a.md',?2)",
                        (id as i64, i as i64),
                    )
                    .expect("eligible");
                }
            }
            let meta = index_format::FileMeta {
                generation_id: String::new(),
                kb_id: String::new(),
                commit_sha: String::new(),
                fingerprint: Some(String::new()),
                dimensions: Some(3),
                quantization: Some(q),
                int8_scale: scale,
                document_count: 1,
                chunk_count: 5,
                host_snapshot: String::new(),
                format: 2,
            };
            let ids = vector_arm(&db, &meta, &query, &test_eligibility(4), 0)
                .expect("vector arm")
                .into_iter()
                .map(|(id, path, index)| {
                    assert_eq!((path.as_str(), index), ("a.md", id as u64 - 1));
                    id
                })
                .collect::<Vec<_>>();
            assert_eq!(ids, vec![1, 2, 3, 5], "{q:?}");
        }
    }
    #[test]
    fn vector_arm_ties_at_the_candidate_boundary_keep_the_lowest_ids() {
        crate::sqlite_vec::register().expect("sqlite-vec");
        let unit = index_format::unit_vector(&[1., 2., 3.], 3).expect("unit");
        for q in [
            IndexQuantization::Int8,
            IndexQuantization::BinaryInt8Rescore,
        ] {
            let db = Connection::open_in_memory().expect("SQLite");
            for sql in index_format::render_ddl(q, 3).expect("ddl") {
                db.execute_batch(&sql).expect("shared DDL");
            }
            let scale = Some(index_format::int8_scale([unit.as_slice()]).expect("scale"));
            db.execute(
                "INSERT INTO documents VALUES('a.md','b','c',NULL,'INDEXED',100,'{}','{}','[]')",
                [],
            )
            .expect("document");
            db.execute_batch("CREATE TEMP TABLE eligible(id INTEGER PRIMARY KEY,path TEXT NOT NULL,chunk_index INTEGER NOT NULL)")
                .expect("eligible");
            // 100 identical vectors: every distance ties.
            for id in 1..=100u64 {
                db.execute(
                    "INSERT INTO chunks VALUES(?1,'a.md',?2,0,1,0,1,'t','s','')",
                    (id as i64, id as i64 - 1),
                )
                .expect("chunk");
                index_format::insert_vectors(&db, q, id, &unit, scale).expect("vectors");
                db.execute(
                    "INSERT INTO eligible VALUES(?1,'a.md',?2)",
                    (id as i64, id as i64 - 1),
                )
                .expect("eligible");
            }
            let meta = index_format::FileMeta {
                generation_id: String::new(),
                kb_id: String::new(),
                commit_sha: String::new(),
                fingerprint: Some(String::new()),
                dimensions: Some(3),
                quantization: Some(q),
                int8_scale: scale,
                document_count: 1,
                chunk_count: 100,
                host_snapshot: String::new(),
                format: 2,
            };
            let ids = vector_arm(&db, &meta, &unit, &test_eligibility(100), 0)
                .expect("vector arm")
                .into_iter()
                .map(|(id, _, _)| id)
                .collect::<Vec<_>>();
            assert_eq!(ids, (1..=80).collect::<Vec<i64>>(), "{q:?}");
        }
    }
    /// The shared corpus, exact units and the arm's ranking in both
    /// modes (TS twin in `index-file/format.test.ts`).
    #[test]
    fn fts_units_and_arm_match_the_shared_lexical_corpus() {
        let corpus: serde_json::Value = serde_json::from_str(include_str!(
            "../../../../../packages/api/src/lib/kb/fixtures/fts-query.json"
        ))
        .expect("shared corpus");
        for case in corpus["queries"].as_array().expect("queries") {
            let query = case["query"].as_str().expect("query");
            let units = case["units"]
                .as_array()
                .expect("units")
                .iter()
                .map(|u| u.as_str().expect("unit").to_owned())
                .collect::<Vec<_>>();
            assert_eq!(fts_units(query), units, "{query}");
        }
        assert_eq!(fts_match(&[]), "\"\"");
        let db = Connection::open_in_memory().expect("SQLite");
        let fts = index_format::render_lexical_ddl()
            .expect("ddl")
            .into_iter()
            .find(|sql| sql.contains("USING fts5"))
            .expect("fts5 statement");
        db.execute_batch(
            "CREATE TABLE chunks(id INTEGER PRIMARY KEY, path TEXT NOT NULL, chunk_index INTEGER NOT NULL, text TEXT NOT NULL); CREATE TEMP TABLE eligible(id INTEGER PRIMARY KEY);",
        )
        .expect("chunks");
        db.execute_batch(&fts).expect("fts");
        let documents = corpus["ranking"]["documents"]
            .as_object()
            .expect("documents");
        let mut paths = documents.keys().collect::<Vec<_>>();
        paths.sort();
        // The context each document stores: production `chunk_context_text` (the same helper
        // the writer uses) over the corpus title, path tokens and breadcrumb — so the twin
        // can never drift from what `index.rs` actually writes.
        let context_of = |path: &str| -> String {
            let doc = &documents[path];
            let metadata = serde_json::json!({
                "displayTitle": doc.get("displayTitle"),
                "title": doc.get("title"),
                "headings": doc.get("headings"),
            });
            chunk_context_text(path, &metadata, &citation::section_of(&metadata, 0))
        };
        let mut insert_fts = db
            .prepare("INSERT INTO chunk_fts(rowid, text, context) VALUES(?1,?2,?3)")
            .expect("fts insert");
        for (at, path) in paths.iter().enumerate() {
            let text = documents[*path]
                .get("text")
                .and_then(|t| t.as_str())
                .expect("text");
            db.execute(
                "INSERT INTO chunks VALUES(?1,?2,0,?3)",
                (at as i64 + 1, path.as_str(), text),
            )
            .expect("chunk");
            insert_fts
                .execute((at as i64 + 1, text, context_of(path)))
                .expect("fts row");
            db.execute("INSERT INTO eligible VALUES(?1)", [at as i64 + 1])
                .expect("eligible");
        }
        let meta = index_format::FileMeta {
            generation_id: String::new(),
            kb_id: String::new(),
            commit_sha: String::new(),
            fingerprint: None,
            dimensions: None,
            quantization: None,
            int8_scale: None,
            document_count: 1,
            chunk_count: paths.len() as u64,
            host_snapshot: String::new(),
            format: 2,
        };
        for case in corpus["ranking"]["cases"].as_array().expect("cases") {
            let query = case["query"].as_str().expect("query");
            for (key, hybrid) in [("expected", false), ("hybrid", true)] {
                let paths = fts_arm(&db, &meta, query, hybrid, &test_eligibility(0), 0)
                    .expect("arm")
                    .into_iter()
                    .map(|(_, p, _)| p)
                    .collect::<Vec<_>>();
                let expected = case[key]
                    .as_array()
                    .expect("expected")
                    .iter()
                    .map(|p| p.as_str().expect("path").to_owned())
                    .collect::<Vec<_>>();
                assert_eq!(paths, expected, "{query} {key}");
            }
        }
    }
    #[test]
    fn sqlite_progress_interrupts_deadline_and_cross_thread_cancel() {
        for timeout in [true, false] {
            let mut c = Connection::open_in_memory().expect("SQLite");
            let ctl = SearchControl::with_timeout(if timeout {
                Duration::from_millis(20)
            } else {
                QUERY_DEADLINE
            });
            install(&mut c, &ctl).expect("progress boundary");
            let stop = ctl.clone();
            let worker = std::thread::spawn(move || {
                std::thread::sleep(Duration::from_millis(20));
                if !timeout {
                    stop.cancel();
                }
            });
            let err=c.query_row("WITH RECURSIVE n(x) AS (VALUES(0) UNION ALL SELECT x+1 FROM n WHERE x<1000000000) SELECT sum(x) FROM n",[],|r|r.get::<_,i64>(0)).expect_err("interrupt actual SQLite execution");
            assert_eq!(
                err.sqlite_error_code(),
                Some(rusqlite::ErrorCode::OperationInterrupted)
            );
            assert!(ctl.check().is_err());
            worker.join().expect("join owned cancel worker");
        }
    }

    #[test]
    fn doc_from_metadata_accepts_null_and_absent_kind() {
        let redacted = json!({
            "type": null,
            "title": null,
            "titleFolded": null,
            "kind": null,
            "displayTitle": null,
            "headings": [],
            "tags": [],
            "timestamp": "2026-01-01T00:00:00Z",
            "rows": []
        });
        assert!(doc_from_metadata(&redacted).is_ok());

        let legacy = json!({
            "type": null,
            "title": "Legacy",
            "titleFolded": "legacy",
            "tags": [],
            "timestamp": "2026-01-01T00:00:00Z",
            "rows": []
        });
        assert!(doc_from_metadata(&legacy).is_ok());
    }

    #[test]
    fn fuse_page_ranks_reranks_distinct_pages_not_chunk_ranks() {
        let arms = vec![vec![
            ("a.md".to_owned(), 0),
            ("a.md".to_owned(), 1),
            ("b.md".to_owned(), 0),
        ]];
        let fused = fuse_page_ranks(&arms, &BTreeMap::new(), false);
        assert_eq!(fused.len(), 2);
        assert_eq!(fused[0].0, "a.md");
        assert!((fused[0].2 - 1. / 61.).abs() < 1e-12);
        assert_eq!(fused[1].0, "b.md");
        assert!(
            (fused[1].2 - 1. / 62.).abs() < 1e-12,
            "page b must receive page rank 2 (1/62), not chunk rank 3 (1/63): {}",
            fused[1].2
        );
    }

    #[test]
    fn shingles_emits_only_five_word_windows_and_splits_underscores() {
        // Shared 3-word tail must produce 0.0 overlap (no 1..4-word trailing suffixes).
        let hits = vec![("a.md".to_owned(), 0, 0.5), ("b.md".to_owned(), 0, 0.4)];
        let texts = BTreeMap::from([
            (
                "a.md".to_owned(),
                "alpha beta shared final words".to_owned(),
            ),
            (
                "b.md".to_owned(),
                "gamma delta shared final words".to_owned(),
            ),
        ]);
        let kept = suppress_near_duplicates(hits.clone(), &texts, &BTreeMap::new(), false);
        assert_eq!(
            kept.iter().map(|h| h.0.as_str()).collect::<Vec<_>>(),
            vec!["a.md", "b.md"]
        );

        // Underscore splitting matches TS alphanumeric tokenization.
        let underscore_texts = BTreeMap::from([
            ("a.md".to_owned(), "foo_bar baz qux quux corge".to_owned()),
            ("b.md".to_owned(), "foo bar baz qux quux corge".to_owned()),
        ]);
        let deduped = suppress_near_duplicates(hits, &underscore_texts, &BTreeMap::new(), false);
        assert_eq!(
            deduped.iter().map(|h| h.0.as_str()).collect::<Vec<_>>(),
            vec!["a.md"]
        );
    }

    #[test]
    fn identifier_query_matches_ts_rules() {
        for yes in [
            "retry_checkout_payment",
            "retryCheckoutPayment",
            "err4xx",
            "v2Api",
            "std::vec::Vec",
            "token(id)",
            "lookup()",
            "fn_call()",
            "$foo(1)",
            "checkout-retry.ts",
            "src/lib/reader.rs",
        ] {
            assert!(identifier_query(yes), "expected identifier: {yes}");
        }
        for no in [
            "how often should I water tomato plants",
            "what is AI",
            "export a JSON file",
            "Next.js app router guide",
            "send an e-mail to support",
            "lookup ()",
            "the API (beta)",
            "foo!bar.ts",
            "",
        ] {
            assert!(!identifier_query(no), "expected prose: {no}");
        }
        // Unicode White_Space parity with TS (`\u0085` is White_Space, `\uFEFF` is not).
        assert!(!identifier_query("file.rs\u{FEFF}"));
        assert_eq!(exact_path_query("file.rs\u{FEFF}"), None);
        assert!(!identifier_query("open\u{FEFF}file.rs"));
        assert_eq!(exact_path_query("open\u{FEFF}file.rs"), None);
        assert!(identifier_query("file.rs\u{0085}"));
        assert_eq!(
            exact_path_query("file.rs\u{0085}").as_deref(),
            Some("file.rs")
        );
        assert!(identifier_query("open\u{0085}file.rs"));
        assert_eq!(
            exact_path_query("open\u{0085}file.rs").as_deref(),
            Some("file.rs")
        );
    }
}
