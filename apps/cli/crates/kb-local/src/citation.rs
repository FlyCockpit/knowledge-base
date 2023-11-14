//! Projection exclusively from one leased index; never reads mutable HEAD.
use crate::{StoreError, structured::StructuredRow};
use kb_client::types::*;
use rusqlite::Connection;
use serde::{Deserialize, Serialize};

#[derive(Clone, Deserialize, Serialize)]
pub(crate) struct IndexedRow {
    #[serde(flatten)]
    pub row: StructuredRow,
    pub snippet: String,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Source {
    commit_sha: Sha,
    blob_sha: Sha,
    content_hash: ContentHash,
    document_id: Option<String>,
    document_citations: Vec<DocCitation>,
    asset_refs: Vec<AssetRef>,
}
pub(crate) fn decode<T: serde::de::DeserializeOwned>(s: &str) -> Result<T, StoreError> {
    serde_json::from_str(s).map_err(|_| StoreError::IndexUnavailable)
}
/// The leased index generation a hit is projected from, and how it is shown.
pub(crate) struct Context<'a> {
    pub kb_id: &'a KbId,
    pub generation_id: &'a KbId,
    pub commit_sha: &'a Sha,
    pub name: &'a str,
    pub freshness: Freshness,
    pub mode: SearchMode,
}
/// Bounded section breadcrumb of a chunk: the stored body headings whose byte
/// offset is <= the chunk's start (the last one at each distinct level, at most
/// 3 levels), from the document's redacted metadata. A heading inside a fenced
/// code block is never stored, and the values are already redacted at write
/// time. Legacy documents without headings get an empty list (TS twin
/// `sectionBreadcrumb` in `index-file/format.ts`, shared with the writer's
/// `chunkContextText` through the index build).
pub(crate) fn section_of(meta: &serde_json::Value, start_byte: u64) -> Vec<String> {
    let Some(headings) = meta.get("headings").and_then(|h| h.as_array()) else {
        return vec![];
    };
    let mut trail: Vec<(u64, String)> = vec![];
    for heading in headings {
        let Some(b) = heading.get("b").and_then(|b| b.as_u64()) else {
            continue;
        };
        if b > start_byte {
            continue;
        }
        let Some(title) = heading.get("t").and_then(|t| t.as_str()) else {
            continue;
        };
        if title.is_empty() {
            continue;
        }
        let level = heading.get("l").and_then(|l| l.as_u64()).unwrap_or(1);
        match trail.last() {
            Some(&(last_level, _)) if last_level == level => {
                *trail.last_mut().expect("checked") = (level, title.to_owned());
            }
            Some(&(last_level, _)) if last_level > level => {
                while trail.last().is_some_and(|&(l, _)| l >= level) {
                    trail.pop();
                }
                trail.push((level, title.to_owned()));
            }
            _ => trail.push((level, title.to_owned())),
        }
    }
    let start = trail.len().saturating_sub(3);
    trail
        .into_iter()
        .skip(start)
        .map(|(_, title)| title)
        .collect()
}
pub(crate) fn project(
    conn: &Connection,
    id: i64,
    row: Option<&IndexedRow>,
    score: f64,
    ctx: &Context<'_>,
) -> Result<CitationHit, StoreError> {
    let (path,index,span,snippet,source) = conn.query_row("SELECT c.path,c.chunk_index,c.start_token,c.end_token,c.start_byte,c.end_byte,c.snippet,d.source_json FROM chunks c JOIN documents d ON d.path=c.path WHERE c.id=?1",[id],|r|Ok((r.get::<_,String>(0)?,u64::from(r.get::<_,u32>(1)?),CitationSpan {start_token:u64::from(r.get::<_,u32>(2)?),end_token:u64::from(r.get::<_,u32>(3)?),start_byte:u64::from(r.get::<_,u32>(4)?),end_byte:u64::from(r.get::<_,u32>(5)?)},r.get::<_,String>(6)?,r.get::<_,String>(7)?)))?;
    // Page metadata rides on the document row joined through the chunk's path;
    // read separately so the span query above stays byte-stable.
    let document_metadata: String = conn.query_row(
        "SELECT d.metadata_json FROM chunks c JOIN documents d ON d.path=c.path WHERE c.id=?1",
        [id],
        |r| r.get(0),
    )?;
    let chunk_start_byte = span.start_byte;

    let s: Source = decode(&source)?;
    if &s.commit_sha != ctx.commit_sha || !score.is_finite() {
        return Err(StoreError::IndexUnavailable);
    }
    // Page metadata from the document row (all optional: a legacy file stores
    // no kind and projects none). The stored values were already redacted by
    // the writer; the projection only reads them (TS twin `citationRow`).
    let meta: serde_json::Value = decode(&document_metadata)?;
    let kind = match meta.get("kind").and_then(|k| k.as_str()) {
        Some("guide") => Some(PageKind::Guide),
        Some("code") => Some(PageKind::Code),
        _ => None,
    };
    let display_title = meta
        .get("displayTitle")
        .and_then(|t| t.as_str())
        .filter(|t| !t.is_empty())
        .map(String::from);
    let section = section_of(&meta, chunk_start_byte);
    Ok(CitationHit {
        knowledge_base_id: ctx.kb_id.clone(),
        knowledge_base_name: ctx.name.into(),
        path: KbPath::parse(&path).map_err(|_| StoreError::IndexUnavailable)?,
        document_id: s.document_id,
        commit_sha: s.commit_sha,
        blob_sha: s.blob_sha,
        content_hash: s.content_hash,
        chunk_index: index,
        span: row.map_or(span, |r| r.row.span),
        // Plain text on every transport; the span stays exact.
        snippet: row.map_or(snippet, |r| r.snippet.clone()),
        display_title,
        kind,
        section,
        score,
        mode: ctx.mode,
        index_generation_id: ctx.generation_id.clone(),
        freshness: ctx.freshness,
        document_citations: s.document_citations,
        asset_refs: s.asset_refs,
        matched_row: row.map(|r| r.row.values.clone()),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn section_of_preserves_ancestors_across_deeper_headings() {
        let meta = json!({
            "headings": [
                {"b": 0, "l": 1, "t": "A"},
                {"b": 10, "l": 2, "t": "B"},
                {"b": 20, "l": 3, "t": "C"},
                {"b": 30, "l": 4, "t": "D"},
                {"b": 60, "l": 2, "t": "E"}
            ]
        });
        assert_eq!(section_of(&meta, 40), vec!["B", "C", "D"]);
        assert_eq!(section_of(&meta, 80), vec!["A", "E"]);
    }
}
