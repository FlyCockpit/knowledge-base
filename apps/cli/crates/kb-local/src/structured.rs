//! Bounded GFM scalar rows and exact filters, mirroring structured.ts.
use crate::{
    StoreError,
    chunk::source_tokens,
    markdown::{ParsedMarkdown, YamlValue},
};
use kb_client::{
    casefold_path_key,
    types::{CitationSpan, IsoInstant},
};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use std::collections::HashSet;
use unicode_normalization::UnicodeNormalization;

pub const MAX_ROWS: usize = 1024;
pub const MAX_COLUMNS: usize = 64;
pub const MAX_COLUMN_SCALARS: usize = 256;
pub const MAX_CELL_SCALARS: usize = 1024;
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StructuredRow {
    pub row_index: usize,
    pub values: Map<String, Value>,
    pub span: CitationSpan,
}
/// A body heading: `b`yte offset of its line, ATX `l`evel 1-6, redacted `t`ext
/// (TS twin `BodyHeading` in `chunk.ts`).
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BodyHeading {
    pub b: u64,
    pub l: u8,
    pub t: String,
}
/// Longest heading text, in Unicode scalars (longer headings are cut, not dropped).
pub const BODY_HEADING_MAX_SCALARS: usize = 120;
/// Most headings persisted per document; the scan stops there (linear, bounded).
pub const BODY_HEADINGS_MAX: usize = 512;
/// Longest list title, in Unicode scalars (TS `DOCUMENT_LIST_TITLE_MAX`).
pub const DOCUMENT_LIST_TITLE_MAX: usize = 200;

/// Bounded scan of the document's ATX level 1-6 headings outside fenced code
/// (fence tracking exactly like `extract_table_rows`), in source order with
/// their line-start byte offsets. Heading text is cut to
/// [`BODY_HEADING_MAX_SCALARS`] scalars; the stored values are redacted with
/// the rest of the document metadata. Linear: at most one pass (TS twin
/// `bodyHeadings` in `chunk.ts`).
pub fn body_headings(body: &str) -> Vec<BodyHeading> {
    let mut headings = vec![];
    let mut fence: Option<(u8, usize)> = None;
    let mut at = 0usize;
    let mut lines = vec![];
    for line in body.split_inclusive('\n') {
        let mut rest = line;
        while !rest.is_empty() {
            let end = rest.find(['\r', '\n']).unwrap_or(rest.len());
            lines.push((at, &rest[..end]));
            let tail = &rest[end..];
            let width = if tail.starts_with("\r\n") {
                2
            } else {
                usize::from(!tail.is_empty())
            };
            at += end + width;
            rest = &tail[width..];
        }
    }
    for (start, text) in lines {
        let open = marker(text);
        if let Some((c, n)) = fence {
            if open.is_some_and(|(m, k, _)| m == c && k >= n) {
                fence = None;
            }
            continue;
        }
        if let Some((c, n, _)) = open {
            fence = Some((c, n));
            continue;
        }
        // ATX heading: 0-3 leading spaces, 1-6 `#`s, then a space/tab.
        let content = text.trim_start_matches(' ');
        if text.len() - content.len() > 3 {
            continue;
        }
        let hash = content.bytes().take_while(|b| *b == b'#').count();
        if !(1..=6).contains(&hash) {
            continue;
        }
        let rest = &content[hash..];
        if !rest.starts_with([' ', '\t']) {
            continue;
        }
        let label = rest.trim_start_matches([' ', '\t']);
        let mut label = label.trim_end_matches(['\r', '\n']);
        // An optional closing sequence: trailing `#`s alone, or after a space.
        let mut end = label.len();
        while end > 0 && label.as_bytes()[end - 1] == b'#' {
            end -= 1;
        }
        if end == 0 {
            label = "";
        } else if end < label.len()
            && (label.as_bytes()[end - 1] == b' ' || label.as_bytes()[end - 1] == b'\t')
        {
            label = &label[..end];
        }
        let label = js_trim(label);
        if label.is_empty() {
            continue;
        }
        let scalars: Vec<char> = label.chars().collect();
        headings.push(BodyHeading {
            b: start as u64,
            l: hash as u8,
            t: if scalars.len() <= BODY_HEADING_MAX_SCALARS {
                label.to_owned()
            } else {
                scalars[..BODY_HEADING_MAX_SCALARS - 1]
                    .iter()
                    .collect::<String>()
                    + "…"
            },
        });
        if headings.len() == BODY_HEADINGS_MAX {
            break;
        }
    }
    headings
}

/// A document's display title for hit labels: a non-empty front-matter `title`
/// string, else the body's first ATX level-1 heading (`# Title`, at most three
/// leading spaces, closing `#`s dropped), trimmed and cut to
/// [`DOCUMENT_LIST_TITLE_MAX`]. Null when neither exists. Fenced code is
/// skipped, so a `# comment` in a shell block is never a title (TS twin
/// `documentListTitle` in `documents-read.ts`).
pub fn document_list_title(fm: &crate::markdown::YamlMap, body: &str) -> Option<String> {
    let bound = |text: &str| -> Option<String> {
        let collapsed = js_squash(text);
        if collapsed.is_empty() {
            return None;
        }
        let chars: Vec<char> = collapsed.chars().collect();
        Some(if chars.len() <= DOCUMENT_LIST_TITLE_MAX {
            collapsed
        } else {
            chars[..DOCUMENT_LIST_TITLE_MAX - 1]
                .iter()
                .collect::<String>()
                + "…"
        })
    };
    if let Some(crate::markdown::YamlValue::String(title)) = fm.get("title")
        && let Some(bounded) = bound(title)
    {
        return Some(bounded);
    }
    let mut fence: Option<(u8, usize)> = None;
    for line in body.split('\n') {
        let open = marker(line);
        if let Some((c, n)) = fence {
            if open.is_some_and(|(m, k, _)| m == c && k >= n) {
                fence = None;
            }
            continue;
        }
        if let Some((c, n, _)) = open {
            fence = Some((c, n));
            continue;
        }
        // The text of a level-1 ATX heading line, else none (`atxHeadingText`).
        let content = line.trim_start_matches(' ');
        if line.len() - content.len() > 3 {
            continue;
        }
        let rest = match content.strip_prefix('#') {
            Some(rest) if rest.starts_with([' ', '\t']) || rest.is_empty() => rest,
            _ => continue,
        };
        let mut text = js_trim(rest);
        let mut end = text.len();
        while end > 0 && text.as_bytes()[end - 1] == b'#' {
            end -= 1;
        }
        if end == 0 {
            text = "";
        } else if end < text.len()
            && (text.as_bytes()[end - 1] == b' ' || text.as_bytes()[end - 1] == b'\t')
        {
            text = js_trim(&text[..end]);
        }
        if let Some(title) = bound(text) {
            return Some(title);
        }
    }
    None
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StructuredDocument {
    pub r#type: Option<String>,
    pub title: Option<String>,
    pub title_folded: Option<String>,
    pub kind: String,
    pub display_title: Option<String>,
    pub headings: Vec<BodyHeading>,
    pub tags: Vec<String>,
    pub timestamp: String,
    pub rows: Vec<StructuredRow>,
}
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct TimeRange {
    pub after: Option<String>,
    pub before: Option<String>,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Condition {
    pub column: String,
    pub equals: Value,
}
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct StructuredFilters {
    pub r#type: Option<String>,
    pub title: Option<String>,
    pub tags: Option<Vec<String>>,
    pub timestamp: Option<TimeRange>,
    pub structured: Option<Vec<Condition>>,
}
fn invalid() -> StoreError {
    StoreError::InvalidArgument("invalid structured document or filter".into())
}
// JS trim includes BOM and excludes NEL; token segmentation uses White_Space.
fn js_trim(s: &str) -> &str {
    s.trim_matches(|c: char| (c.is_whitespace() && c != '\u{85}') || c == '\u{feff}')
}
/// JS `\s` (WhiteSpace ∪ LineTerminator ∪ BOM): NEL and the other
/// non-space-separator controls are excluded, BOM is included.
fn js_space(c: char) -> bool {
    matches!(
        c,
        '\t' | '\n' | '\u{0b}' | '\u{0c}' | '\r' | ' ' | '\u{a0}' | '\u{1680}' | '\u{2000}'
            ..='\u{200a}'
                | '\u{2028}'
                | '\u{2029}'
                | '\u{202f}'
                | '\u{205f}'
                | '\u{3000}'
                | '\u{feff}'
    )
}
/// Collapse JS-`\s` runs to one space and trim (TS `replace(/\s+/g, " ").trim()`).
fn js_squash(text: &str) -> String {
    let mut collapsed = String::new();
    let mut space = false;
    for c in text.chars() {
        if js_space(c) {
            space = !collapsed.is_empty();
        } else {
            if space {
                collapsed.push(' ');
                space = false;
            }
            collapsed.push(c);
        }
    }
    collapsed
}
/// Body-only kind fallback over the ORIGINAL Markdown, before chunking: the
/// share of fenced-code bytes (backtick and tilde fences, tracked exactly like
/// `extract_table_rows`) among the body's nonblank UTF-8 bytes. >= 0.6 is code,
/// anything else (including a body with no nonblank bytes) is a guide (TS twin
/// `kindOfBody` in `structured.ts`).
pub fn kind_of_body(body: &str) -> &'static str {
    let mut fenced = 0usize;
    let mut total = 0usize;
    let mut fence: Option<(u8, usize)> = None;
    let mut lines = vec![];
    for line in body.split_inclusive('\n') {
        let mut rest = line;
        while !rest.is_empty() {
            let end = rest.find(['\r', '\n']).unwrap_or(rest.len());
            lines.push(&rest[..end]);
            let tail = &rest[end..];
            let width = if tail.starts_with("\r\n") {
                2
            } else {
                usize::from(!tail.is_empty())
            };
            rest = &tail[width..];
        }
    }
    for text in lines {
        let mark = marker(text);
        if let Some((c, n)) = fence {
            if mark.is_some_and(|(m, k, rest)| m == c && k >= n && js_trim(rest).is_empty()) {
                fence = None;
            }
        } else if let Some((c, n, _)) = mark {
            fence = Some((c, n));
        }
        // Nonblank UTF-8 bytes of the line (TS: `Buffer.byteLength(text.replace(/\s+/g, ""))`
        // over the same content): `c.len_utf8()` is the byte length of every
        // non-whitespace scalar, so multibyte prose weighs exactly as it does
        // on the server and a document's stored kind is the same on both lanes.
        let bytes = text
            .chars()
            .filter(|c| !js_space(*c))
            .map(char::len_utf8)
            .sum::<usize>();
        if bytes > 0 {
            total += bytes;
        }
        if fence.is_some() {
            fenced += bytes;
        }
    }
    if total == 0 {
        return "guide";
    }
    if fenced as f64 / total as f64 >= 0.6 {
        "code"
    } else {
        "guide"
    }
}
/// Front-matter `kind`: NFC-trimmed and lowercased, only guide|code, else None
/// (TS `declaredKind`).
fn declared_kind(value: Option<&crate::markdown::YamlValue>) -> Option<String> {
    match value {
        Some(crate::markdown::YamlValue::String(s)) => {
            let kind = normalize(s).to_lowercase();
            (kind == "guide" || kind == "code").then_some(kind)
        }
        _ => None,
    }
}
fn normalize(s: &str) -> String {
    js_trim(&s.nfc().collect::<String>()).to_owned()
}
fn trim_cell(s: &str) -> &str {
    s.trim_matches([' ', '\t'])
}
fn cells(line: &str) -> Option<Vec<String>> {
    let mut text = trim_cell(line.trim_end_matches(['\r', '\n']));
    if !text.contains('|') {
        return None;
    }
    text = text.strip_prefix('|').unwrap_or(text);
    let mut chars = text.chars();
    let mut cell = String::new();
    let mut out = vec![];
    while let Some(c) = chars.next() {
        if c == '\\' {
            match chars.next() {
                Some(next @ ('|' | '\\')) => cell.push(next),
                Some(next) => {
                    cell.push(c);
                    cell.push(next);
                }
                None => cell.push(c),
            }
        } else if c == '|' {
            out.push(trim_cell(&cell).to_owned());
            cell.clear();
        } else {
            cell.push(c);
        }
    }
    if !trim_cell(&cell).is_empty() || !text.ends_with('|') {
        out.push(trim_cell(&cell).to_owned());
    }
    Some(out)
}
/// One cell's scalar, or `None` when the cell violates the scalar bounds
/// (lone surrogates or over-long text). A violating cell makes its table prose.
fn scalar(cell: &str) -> Option<Value> {
    let parsed = serde_json::from_str::<Value>(cell).ok();
    if parsed.is_none() && cell.contains("\\u") {
        // JS accepts lone UTF-16 surrogates as JSON, then rejects them as
        // scalar text. Replace unicode escapes only to test JSON syntax;
        // invalid JSON stays source text, including trailing junk.
        let mut chars = cell.chars();
        let mut probe = String::new();
        while let Some(c) = chars.next() {
            probe.push(c);
            if c == '\\'
                && let Some(next) = chars.next()
            {
                probe.push(next);
                if next == 'u' {
                    let hex: String = chars.by_ref().take(4).collect();
                    probe.push_str(
                        if hex.len() == 4 && hex.bytes().all(|b| b.is_ascii_hexdigit()) {
                            "0061"
                        } else {
                            &hex
                        },
                    );
                }
            }
        }
        if serde_json::from_str::<Value>(&probe).is_ok_and(|v| v.is_string()) {
            return None;
        }
    }
    let mut result = parsed
        .filter(|v| !v.is_array() && !v.is_object())
        .unwrap_or_else(|| Value::String(cell.into()));
    if let Some(n) = result.as_f64() {
        // JS JSON.parse uses IEEE-754 for every number, including integers.
        result = if n.fract() == 0. && n.abs() <= 9_007_199_254_740_991. {
            Value::from(n as i64)
        } else {
            serde_json::Number::from_f64(n)
                .map(Value::Number)
                .unwrap_or_else(|| Value::String(cell.into()))
        };
    }
    if result
        .as_str()
        .is_some_and(|s| s.chars().count() > MAX_CELL_SCALARS)
    {
        return None;
    }
    Some(result)
}
fn marker(text: &str) -> Option<(u8, usize, &str)> {
    let content = text.trim_start_matches(' ');
    if text.len() - content.len() > 3 {
        return None;
    }
    let c = *content.as_bytes().first()?;
    if c != b'`' && c != b'~' {
        return None;
    }
    let n = content.bytes().take_while(|b| *b == c).count();
    (n >= 3).then(|| (c, n, &content[n..]))
}
fn block_marker(text: &str) -> bool {
    let s = text.trim_start_matches(' ');
    if text.len() - s.len() > 3 {
        return false;
    }
    if s.starts_with(['>', '<']) {
        return true;
    }
    let b = s.as_bytes();
    let hash = b.iter().take_while(|c| **c == b'#').count();
    if (1..=6).contains(&hash) && b.get(hash).is_some_and(|c| matches!(c, b' ' | b'\t')) {
        return true;
    }
    if b.first().is_some_and(|c| matches!(c, b'-' | b'+' | b'*'))
        && b.get(1).is_some_and(|c| matches!(c, b' ' | b'\t'))
    {
        return true;
    }
    let digits = b.iter().take_while(|c| c.is_ascii_digit()).count();
    digits > 0
        && b.get(digits).is_some_and(|c| matches!(c, b'.' | b')'))
        && b.get(digits + 1).is_some_and(|c| matches!(c, b' ' | b'\t'))
}
/// End the open table: a conforming table's rows join the document's rows, a
/// rejected one's are discarded. `headers` is cleared either way.
fn end_table(
    rows: &mut Vec<StructuredRow>,
    table_rows: &mut Vec<StructuredRow>,
    headers: &mut Option<Vec<String>>,
    keep: bool,
) {
    if keep {
        for mut row in table_rows.drain(..) {
            row.row_index = rows.len();
            rows.push(row);
        }
    } else {
        table_rows.clear();
    }
    *headers = None;
}

/// Bounded GFM pipe tables with exact body spans, mirroring `extractTableRows`.
///
/// A table that does not conform to the shared limits is treated as ordinary
/// prose rather than failing the document: the offending table's buffered rows
/// are discarded (never emitted partially) and scanning continues for later
/// tables. Its text stays searchable through the body chunks.
pub fn extract_table_rows(body: &str) -> Result<Vec<StructuredRow>, StoreError> {
    let tokens = source_tokens(body);
    let mut token_index = 0;
    let mut rows = vec![];
    // Preserve CR, LF and CRLF offsets without normalizing the body.
    let mut at = 0;
    let mut lines = vec![];
    for line in body.split_inclusive('\n') {
        let mut rest = line;
        while !rest.is_empty() {
            let end = rest.find(['\r', '\n']).unwrap_or(rest.len());
            lines.push((at, &rest[..end]));
            let tail = &rest[end..];
            let width = if tail.starts_with("\r\n") {
                2
            } else {
                usize::from(!tail.is_empty())
            };
            at += end + width;
            rest = &tail[width..];
        }
    }
    let mut headers: Option<Vec<String>> = None;
    // Rows of the table being scanned: committed only once the table ends conforming.
    let mut table_rows: Vec<StructuredRow> = vec![];
    let mut fence: Option<(u8, usize)> = None;
    let mut i = 0;
    while i < lines.len() {
        let (start, text) = lines[i];
        i += 1;
        let mark = marker(text);
        if let Some((c, n)) = fence {
            if mark.is_some_and(|(m, k, rest)| m == c && k >= n && js_trim(rest).is_empty()) {
                fence = None;
            }
            continue;
        }
        if let Some((c, n, _)) = mark {
            fence = Some((c, n));
            end_table(&mut rows, &mut table_rows, &mut headers, true);
            continue;
        }
        if text.starts_with("    ") || text.starts_with('\t') || js_trim(text).is_empty() {
            end_table(&mut rows, &mut table_rows, &mut headers, true);
            continue;
        }
        if headers.is_some() && block_marker(text) {
            end_table(&mut rows, &mut table_rows, &mut headers, true);
        }
        let Some(values) = cells(text) else {
            end_table(&mut rows, &mut table_rows, &mut headers, true);
            continue;
        };
        if headers.is_none() {
            let separator = lines.get(i).and_then(|(_, line)| cells(line));
            if !separator.is_some_and(|s| {
                s.len() == values.len()
                    && s.iter().all(|v| {
                        let d = v.strip_prefix(':').unwrap_or(v);
                        let d = d.strip_suffix(':').unwrap_or(d);
                        !d.is_empty() && d.bytes().all(|b| b == b'-')
                    })
            }) {
                continue;
            }
            if values.len() > MAX_COLUMNS
                || values
                    .iter()
                    .any(|v| v.is_empty() || v.chars().count() > MAX_COLUMN_SCALARS)
                || values
                    .iter()
                    .collect::<std::collections::HashSet<_>>()
                    .len()
                    != values.len()
            {
                // A non-conforming header makes this table prose; keep scanning.
                headers = None;
                table_rows.clear();
                i += 1;
                continue;
            }
            headers = Some(values);
            i += 1;
            continue;
        }
        if rows.len() + table_rows.len() >= MAX_ROWS {
            end_table(&mut rows, &mut table_rows, &mut headers, false);
            continue;
        }
        let row = headers.as_ref().and_then(|keys| {
            keys.iter()
                .enumerate()
                .map(|(n, k)| {
                    scalar(values.get(n).map_or("", String::as_str)).map(|v| (k.clone(), v))
                })
                .collect::<Option<Map<_, _>>>()
        });
        let Some(row) = row else {
            end_table(&mut rows, &mut table_rows, &mut headers, false);
            continue;
        };
        while tokens.get(token_index).is_some_and(|t| t.end <= start) {
            token_index += 1;
        }
        let start_token = token_index;
        while tokens
            .get(token_index)
            .is_some_and(|t| t.start < start + text.len())
        {
            token_index += 1;
        }
        table_rows.push(StructuredRow {
            row_index: 0,
            values: row,
            span: CitationSpan {
                start_token: start_token as u64,
                end_token: token_index as u64,
                start_byte: start as u64,
                end_byte: (start + text.len()) as u64,
            },
        });
    }
    end_table(&mut rows, &mut table_rows, &mut headers, true);
    Ok(rows)
}
pub fn iso_sort_key(stamp: &str) -> Result<String, StoreError> {
    IsoInstant::parse(stamp).map_err(|_| invalid())?;
    let fraction = stamp.get(20..stamp.len() - 1).unwrap_or("");
    Ok(format!("{}{fraction:0<9}", &stamp[..19]))
}
pub fn extract_structured_document(
    parsed: &ParsedMarkdown,
    body: &str,
    commit_timestamp: &str,
) -> Result<StructuredDocument, StoreError> {
    let fm = &parsed.front_matter;
    // Read-time resilience: an already-committed legacy document whose
    // `valid_from` is unusable indexes under its commit timestamp instead of
    // failing the rebuild. New writes are rejected at validation time.
    let timestamp = match fm.get("valid_from") {
        Some(YamlValue::String(s)) if iso_sort_key(s).is_ok() => s.as_str(),
        _ => commit_timestamp,
    };
    iso_sort_key(timestamp)?;
    let field = |k| match fm.get(k) {
        Some(YamlValue::String(s)) => Some(normalize(s)),
        _ => None,
    };
    let title = field("title");
    let mut tags = vec![];
    let mut seen_tags = HashSet::new();
    if let Some(YamlValue::Seq(items)) = fm.get("tags") {
        for item in items {
            if let YamlValue::String(s) = item {
                let s = normalize(s);
                if !s.is_empty() && seen_tags.insert(s.clone()) {
                    tags.push(s);
                }
            }
        }
    }
    Ok(StructuredDocument {
        r#type: field("type"),
        title_folded: title.as_deref().map(casefold_path_key),
        title,
        // Explicit front-matter `kind` (case-normalized) wins; otherwise the
        // body-ratio fallback decides. A document is always resolved here, so
        // everything stored through this path carries a usable kind.
        kind: declared_kind(fm.get("kind")).unwrap_or_else(|| kind_of_body(body).to_owned()),
        display_title: document_list_title(fm, body),
        headings: body_headings(body),
        tags,
        timestamp: timestamp.into(),
        rows: extract_table_rows(body)?,
    })
}
fn scalar_equal(a: &Value, b: &Value) -> bool {
    match (a.as_f64(), b.as_f64()) {
        (Some(a), Some(b)) => a == b,
        _ => a == b,
    }
}
pub fn match_structured_document<'a>(
    document: &'a StructuredDocument,
    filters: &StructuredFilters,
) -> Result<Vec<Option<&'a StructuredRow>>, StoreError> {
    let conditions = filters.structured.as_deref().unwrap_or_default();
    let tags = filters.tags.as_deref().unwrap_or_default();
    if tags.len() > 16
        || conditions.len() > 16
        || filters
            .r#type
            .iter()
            .chain(filters.title.iter())
            .chain(tags)
            .any(|s| s.is_empty() || s.chars().count() > 256)
        || conditions.iter().any(|c| {
            c.column.is_empty()
                || c.column.chars().count() > 256
                || c.equals.is_array()
                || c.equals.is_object()
                || c.equals.as_str().is_some_and(|s| s.chars().count() > 1024)
        })
    {
        return Err(invalid());
    }
    let time = filters.timestamp.as_ref();
    let after = time
        .and_then(|t| t.after.as_deref())
        .map(iso_sort_key)
        .transpose()?;
    let before = time
        .and_then(|t| t.before.as_deref())
        .map(iso_sort_key)
        .transpose()?;
    if after
        .as_ref()
        .zip(before.as_ref())
        .is_some_and(|(a, b)| a >= b)
    {
        return Err(invalid());
    }
    let stamp = iso_sort_key(&document.timestamp)?;
    if filters
        .r#type
        .as_ref()
        .is_some_and(|s| document.r#type.as_ref() != Some(&normalize(s)))
        || filters.title.as_ref().is_some_and(|s| {
            document
                .title_folded
                .as_ref()
                .is_none_or(|t| !t.contains(&casefold_path_key(&normalize(s))))
        })
        || tags.iter().any(|s| !document.tags.contains(&normalize(s)))
        || after.is_some_and(|a| stamp < a)
        || before.is_some_and(|b| stamp >= b)
    {
        return Ok(vec![]);
    }
    if conditions.is_empty() {
        return Ok(vec![None]);
    }
    Ok(document
        .rows
        .iter()
        .filter(|r| {
            conditions.iter().all(|c| {
                r.values
                    .get(&c.column)
                    .is_some_and(|v| scalar_equal(v, &c.equals))
            })
        })
        .map(Some)
        .collect())
}
