//! Git plumbing of the local flow — the counterpart of
//! `packages/api/src/lib/kb/pr-merge.ts` and `logical-diff.ts`: logical
//! trees read from commits, line merges through `git merge-file` in an
//! operation scratch directory, a proposal merged onto main, the merged tree
//! written as objects, and the typed `PROPOSAL_CONFLICT` details.
//!
//! Nothing here moves a ref; the canonical repository only gains loose
//! objects the caller fsyncs (or leaves as unreachable garbage).

use std::collections::{BTreeMap, HashMap};

use kb_client::error::{ConflictKind, ConflictPath, PROPOSAL_CONFLICT_MAX_PATHS, ProposalConflict};
use kb_client::types::{KbPath, Sha};
use serde::{Deserialize, Serialize};

use crate::StoreError;
use crate::git_read::{DOCUMENT_MAX_BYTES, GitRepo, ObjectKind, ObjectReader};
use crate::git_write::{ObjectWriter, PackObjectKind, Scratch, TreeEdit};
use crate::locks::WriteGuard;
use crate::logical_merge::{
    Blob, Conflict, Kind, LineMergeItem, LogicalTree, MergeSource, Recorded, Value,
    by_path_then_kind, logical_tree_of, manifest_bytes, merge_logical_trees,
};
use crate::paths::StorePaths;
use crate::state::new_uuid_v4;
use crate::tree::{MANIFEST_PATH, ManifestEntry, TREE_LIMITS};

/// Combined UTF-8 budget of the inline base/theirs/yours contents
/// (`PROPOSAL_CONFLICT_CONTENT_MAX_BYTES`).
pub(crate) const PROPOSAL_CONFLICT_CONTENT_MAX_BYTES: u64 = 256 * 1024;

/// A recursive listing's most bytes for a tree within the limits.
const LISTING_MAX_BYTES: usize = 2 * TREE_LIMITS.max_entries * (kb_client::PATH_MAX_BYTES + 96);

/// One unresolved path a PR records (the server's `ConflictItem`): its
/// kind says which operations resolve it; `baseSha`/`yoursSha` are the merge
/// base it was found against and the proposal head holding "yours".
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct ConflictItem {
    pub path: String,
    pub kind: Kind,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub standing: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub base_sha: Option<Sha>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub yours_sha: Option<Sha>,
}

impl ConflictItem {
    pub(crate) fn from_conflict(c: &Conflict) -> Self {
        ConflictItem {
            path: c.path.clone(),
            kind: c.kind,
            standing: c.standing,
            base_sha: None,
            yours_sha: None,
        }
    }
}

/// Recorded conflicts plus newly found ones, one per path and kind (the
/// newer finding wins), sorted like the server.
pub(crate) fn union_conflicts(
    recorded: &[ConflictItem],
    found: &[ConflictItem],
) -> Vec<ConflictItem> {
    let mut by_key: BTreeMap<(Kind, String), ConflictItem> = recorded
        .iter()
        .map(|c| ((c.kind, c.path.clone()), c.clone()))
        .collect();
    for item in found {
        by_key.insert((item.kind, item.path.clone()), item.clone());
    }
    let mut out: Vec<ConflictItem> = by_key.into_values().collect();
    out.sort_by(|a, b| by_path_then_kind((&a.path, a.kind), (&b.path, b.kind)));
    out
}

fn unavailable() -> StoreError {
    StoreError::StorageUnavailable("merge unavailable".into())
}

fn git_sha(out: &[u8]) -> Result<Sha, StoreError> {
    Sha::parse(String::from_utf8_lossy(out).trim()).map_err(|_| unavailable())
}

/// `git merge-base a b`.
pub(crate) fn merge_base(repo: &GitRepo, a: &Sha, b: &Sha) -> Result<Sha, StoreError> {
    let (ok, out) =
        repo.run_command(repo.command(["merge-base", a.as_str(), b.as_str()])?, 4096)?;
    if !ok {
        return Err(unavailable());
    }
    git_sha(&out)
}

/// Whether `a` is an ancestor of (or equal to) `b`.
pub(crate) fn is_ancestor(repo: &GitRepo, a: &Sha, b: &Sha) -> Result<bool, StoreError> {
    Ok(repo
        .run_command(
            repo.command(["merge-base", "--is-ancestor", a.as_str(), b.as_str()])?,
            4096,
        )?
        .0)
}

/// Every blob of a commit's tree with its size, from one `ls-tree -r -l`.
fn listing(repo: &GitRepo, commit: &Sha) -> Result<BTreeMap<String, Blob>, StoreError> {
    let (ok, out) = repo.run_command(
        repo.command(["ls-tree", "-r", "-l", "-z", commit.as_str()])?,
        LISTING_MAX_BYTES,
    )?;
    if !ok {
        return Err(unavailable());
    }
    let mut entries = BTreeMap::new();
    for record in out.split(|b| *b == 0).filter(|r| !r.is_empty()) {
        let text = std::str::from_utf8(record).map_err(|_| unavailable())?;
        let (meta, path) = text.split_once('\t').ok_or_else(unavailable)?;
        let mut parts = meta.split_whitespace();
        let (Some(mode), Some(kind), Some(sha), Some(size)) =
            (parts.next(), parts.next(), parts.next(), parts.next())
        else {
            return Err(unavailable());
        };
        if mode != "100644" || kind != "blob" {
            return Err(StoreError::RecoveryRequired(
                "unexpected entry in a published tree".into(),
            ));
        }
        entries.insert(
            path.to_owned(),
            Blob {
                sha: sha.to_owned(),
                size: Some(size.parse().map_err(|_| unavailable())?),
                bytes: None,
            },
        );
    }
    Ok(entries)
}

/// Reads blobs through one `cat-file --batch` and line-merges documents the
/// way the server does: every both-changed document at once, in ONE
/// `git merge-tree --write-tree --merge-base` over three flat synthetic trees
/// (names are indices, so nothing is renamed or moved). Same algorithm as the
/// server (merge-ort, histogram diff), one process per merge whatever the
/// number of documents (for parity and near-limit performance).
pub(crate) struct GitSource<'a> {
    repo: &'a GitRepo,
    paths: &'a StorePaths,
    guard: &'a WriteGuard,
    /// Started on first read: a request that never reads spawns nothing.
    reader: Option<ObjectReader>,
}

/// The oldest Git whose `merge-tree` takes `--merge-base` and `-X`.
const MERGE_GIT_MIN: (u32, u32) = (2, 45);

/// The Git this store needs, checked once per process when `kb mcp` serves
/// a store (the server's startup probe likewise): merges, moves onto main and PR
/// statuses run `git merge-tree --write-tree --merge-base … -X…`. An older
/// Git refuses startup with a message naming the found and required versions.
pub(crate) fn require_git(paths: &StorePaths) -> Result<(), StoreError> {
    static CHECKED: std::sync::OnceLock<Result<(), String>> = std::sync::OnceLock::new();
    if let Some(checked) = CHECKED.get() {
        return checked.clone().map_err(explain_git);
    }
    let mut command = std::process::Command::new("git");
    command.env_clear();
    if let Some(path) = std::env::var_os("PATH") {
        command.env("PATH", path);
    }
    #[cfg(windows)]
    for key in ["SystemRoot", "windir", "ComSpec", "PATHEXT", "TEMP", "TMP"] {
        if let Some(value) = std::env::var_os(key) {
            command.env(key, value);
        }
    }
    // The same neutralized configuration as every managed Git child.
    command
        .env("LC_ALL", "C")
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .env("GIT_CONFIG_SYSTEM", crate::git_read::NULL_DEVICE)
        .env("GIT_CONFIG_GLOBAL", crate::git_read::NULL_DEVICE)
        .arg("version")
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::null());
    let (ok, out) = GitRepo::run_store_command(paths, command, 4096)?;
    let text = String::from_utf8_lossy(&out).trim().to_owned();
    let found = text
        .strip_prefix("git version ")
        .unwrap_or("unknown")
        .to_owned();
    let parsed = ok.then(|| {
        let mut parts = found.split(|c: char| !c.is_ascii_digit());
        Some((
            parts.next()?.parse::<u32>().ok()?,
            parts.next()?.parse::<u32>().ok()?,
        ))
    });
    let verdict = match parsed.flatten() {
        Some(version) if version >= MERGE_GIT_MIN => Ok(()),
        _ => Err(found),
    };
    CHECKED.get_or_init(|| verdict).clone().map_err(explain_git)
}

fn explain_git(found: String) -> StoreError {
    StoreError::Explained(
        kb_client::ErrorCode::StorageUnavailable,
        format!(
            "kb needs git {}.{} or newer for a local store (pull request merges use \
             `git merge-tree --merge-base`); found git {found}",
            MERGE_GIT_MIN.0, MERGE_GIT_MIN.1
        ),
    )
}

/// Git's empty blob.
const EMPTY_BLOB: &str = "e69de29bb2d1d6434b8b29ae775ad8c2e48c5391";

fn raw_sha(sha: &str) -> Result<Vec<u8>, StoreError> {
    (0..20)
        .map(|i| {
            u8::from_str_radix(sha.get(i * 2..i * 2 + 2).ok_or_else(unavailable)?, 16)
                .map_err(|_| unavailable())
        })
        .collect()
}

/// A flat tree of regular files named by `entries` (name, blob).
fn flat_tree_bytes(entries: &mut [(String, String)]) -> Result<Vec<u8>, StoreError> {
    entries.sort_by(|a, b| a.0.as_bytes().cmp(b.0.as_bytes()));
    let mut out = Vec::new();
    for (name, sha) in entries.iter() {
        out.extend_from_slice(format!("100644 {name}\0").as_bytes());
        out.extend(raw_sha(sha)?);
    }
    Ok(out)
}

/// Longest common prefix length (in lines).
fn common_prefix(a: &[&[u8]], b: &[&[u8]]) -> usize {
    a.iter().zip(b).take_while(|(x, y)| x == y).count()
}

/// Longest common suffix length (in lines).
fn common_suffix(a: &[&[u8]], b: &[&[u8]]) -> usize {
    a.iter()
        .rev()
        .zip(b.iter().rev())
        .take_while(|(x, y)| x == y)
        .count()
}

/// Convex hull `[lo..hi)` on `base` (and `[side_lo..side_hi)` on `side`)
/// covering every possible placement of `side`'s edits — including any slider
/// shift (`xdl_change_compact`) across runs of identical lines.
fn edit_hull(base: &[&[u8]], side: &[&[u8]]) -> Option<(usize, usize, usize, usize)> {
    let p = common_prefix(base, side);
    let s_after_p = common_suffix(&base[p..], &side[p..]);
    let s = common_suffix(base, side);
    let p_after_s = common_prefix(&base[..base.len() - s], &side[..side.len() - s]);
    let lo = p_after_s;
    let hi = base.len() - s_after_p;
    let side_lo = p_after_s;
    let side_hi = side.len() - s_after_p;
    if lo > hi || side_lo > side_hi {
        return None;
    }
    Some((lo, hi, side_lo, side_hi))
}

/// Exact fast path for three-way line merges whose edited hulls are strictly
/// separated by a barrier line `B` that occurs once in `base`, once in `main`,
/// and once in `proposal`.
///
/// Proof of byte-identity with `git merge-tree --write-tree -Xno-renames`
/// (Git 2.45+ `merge-ort` / `xdiff/xhistogram.c`):
/// 1. Let `base[k] = B` (`m_hi <= k < p_lo`). In `base` vs `main`, `B` occurs
///    with count 1 in `base` (the minimum possible histogram frequency) and
///    `base[k..]` is byte-identical to `main[k'..]` (length `N - k`).
/// 2. No line in `base[..k]` can match `main[k'+1..] = base[k+1..]` with count
///    1 in `base` (it would occur >= 2 times in `base`), and any match of
///    `base[k+1..]` into `main[..k']` has contiguous length at most
///    `N - k - 1 < N - k` (since `B` does not appear in `main[..k']`). By
///    induction over `histogram_diff`'s recursion, `B` matches `B` and every
///    edit hunk of `diff(base, main)` lies strictly in `[0, k)`.
/// 3. Symmetrically, every edit hunk of `diff(base, proposal)` lies strictly in
///    `(k, N)`. Because `B` occurs nowhere else in `base`, `main`, or
///    `proposal`, `xdl_change_compact` cannot slide any hunk across index `k`.
/// 4. Therefore `xdl_merge` sees two strictly separated hunk lists around
///    unchanged line `k` and produces `main[..k'] + [B] + proposal[k+1..]`.
///
/// Runs in O(N) time with periodic deadline/cancellation checks. Returns
/// `Ok(None)` for any overlapping, adjacent, binary, missing-newline, or
/// ambiguous case so the caller falls through to supervised `git merge-tree`.
fn try_disjoint_line_merge(
    base: &[u8],
    main: &[u8],
    proposal: &[u8],
) -> Result<Option<Vec<u8>>, StoreError> {
    const CHECK_STRIDE: usize = 4096;
    if base == main || base == proposal || main == proposal {
        return Ok(None);
    }
    if [base, main, proposal]
        .iter()
        .any(|b| b.contains(&0) || (!b.is_empty() && !b.ends_with(b"\n")))
    {
        return Ok(None);
    }
    let base_lines: Vec<&[u8]> = base.split_inclusive(|&b| b == b'\n').collect();
    let main_lines: Vec<&[u8]> = main.split_inclusive(|&b| b == b'\n').collect();
    let prop_lines: Vec<&[u8]> = proposal.split_inclusive(|&b| b == b'\n').collect();
    let Some((m_lo, m_hi, m_slo, m_shi)) = edit_hull(&base_lines, &main_lines) else {
        return Ok(None);
    };
    let Some((p_lo, p_hi, p_slo, p_shi)) = edit_hull(&base_lines, &prop_lines) else {
        return Ok(None);
    };
    let (first, second, sep) = if m_hi < p_lo {
        (
            (&base_lines[..m_lo], &main_lines[m_slo..m_shi]),
            (&prop_lines[p_slo..p_shi], &base_lines[p_hi..]),
            &base_lines[m_hi..p_lo],
        )
    } else if p_hi < m_lo {
        (
            (&base_lines[..p_lo], &prop_lines[p_slo..p_shi]),
            (&main_lines[m_slo..m_shi], &base_lines[m_hi..]),
            &base_lines[p_hi..m_lo],
        )
    } else {
        return Ok(None);
    };
    // Require a separator line that appears once in `base` and is absent from
    // both replacement spans (hence frequency 1 in `base`, `main`, `proposal`).
    let mut base_counts: HashMap<&[u8], u8> = HashMap::with_capacity(base_lines.len());
    for (idx, &line) in base_lines.iter().enumerate() {
        if idx % CHECK_STRIDE == 0 {
            crate::deadline::OperationDeadline::check()?;
        }
        let count = base_counts.entry(line).or_insert(0);
        *count = count.saturating_add(1);
    }
    let mut inserted: std::collections::HashSet<&[u8]> =
        std::collections::HashSet::with_capacity(first.1.len() + second.0.len());
    for (idx, &line) in first.1.iter().chain(second.0.iter()).enumerate() {
        if idx % CHECK_STRIDE == 0 {
            crate::deadline::OperationDeadline::check()?;
        }
        inserted.insert(line);
    }
    let mut has_barrier = false;
    for (idx, &line) in sep.iter().enumerate() {
        if idx % CHECK_STRIDE == 0 {
            crate::deadline::OperationDeadline::check()?;
        }
        if base_counts.get(line) == Some(&1) && !inserted.contains(line) {
            has_barrier = true;
            break;
        }
    }
    if !has_barrier {
        return Ok(None);
    }
    let mut merged = Vec::with_capacity(base.len().max(main.len()).max(proposal.len()));
    for slice in [first.0, first.1, sep, second.0, second.1] {
        for line in slice {
            merged.extend_from_slice(line);
        }
    }
    Ok(Some(merged))
}

impl<'a> GitSource<'a> {
    pub(crate) fn new(repo: &'a GitRepo, paths: &'a StorePaths, guard: &'a WriteGuard) -> Self {
        GitSource {
            repo,
            paths,
            guard,
            reader: None,
        }
    }

    fn read_blob(&mut self, sha: &str) -> Result<Vec<u8>, StoreError> {
        if self.reader.is_none() {
            self.reader = Some(self.repo.object_reader()?);
        }
        let reader = self.reader.as_mut().ok_or_else(unavailable)?;
        Ok(reader.read(sha, ObjectKind::Blob, DOCUMENT_MAX_BYTES)?)
    }

    fn read_blobs(&mut self, shas: &[&str]) -> Result<Vec<Vec<u8>>, StoreError> {
        if shas.is_empty() {
            return Ok(Vec::new());
        }
        if self.reader.is_none() {
            self.reader = Some(self.repo.object_reader()?);
        }
        let reader = self.reader.as_mut().ok_or_else(unavailable)?;
        let fetched = reader.read_checked_batch(shas, DOCUMENT_MAX_BYTES, &mut |_, kind, _| {
            if kind != ObjectKind::Blob {
                return Err(crate::git_read::GitError::Structure(
                    "unexpected object type".into(),
                ));
            }
            Ok(())
        })?;
        Ok(fetched.into_iter().map(|(_, body)| body).collect())
    }

    /// The logical model of `commit`'s tree.
    pub(crate) fn logical_tree(&mut self, commit: &Sha) -> Result<LogicalTree, StoreError> {
        let entries = listing(self.repo, commit)?;
        let manifest = match entries.get(MANIFEST_PATH) {
            Some(blob) => Some(self.read_blob(&blob.sha)?),
            None => None,
        };
        logical_tree_of(entries, manifest.as_deref())
            .ok_or_else(|| StoreError::StorageUnavailable("asset manifest unavailable".into()))
    }
}

impl MergeSource for GitSource<'_> {
    fn read(&mut self, sha: &str) -> Result<Vec<u8>, StoreError> {
        self.read_blob(sha)
    }
    fn write(&mut self, bytes: &[u8]) -> Result<String, StoreError> {
        // Into the same (staged) store as the line merges' own results.
        let mut writer = ObjectWriter::new(
            self.repo,
            self.guard,
            Scratch::new(self.paths, &new_uuid_v4()?)?,
        );
        writer.blob(bytes)
    }

    fn merge_texts(
        &mut self,
        items: &[LineMergeItem<'_>],
    ) -> Result<HashMap<String, Option<Vec<u8>>>, StoreError> {
        let mut out = HashMap::new();
        if items.is_empty() {
            return Ok(out);
        }
        crate::deadline::OperationDeadline::check()?;
        let mut fast_merged: Vec<(String, Vec<u8>)> = Vec::new();
        let mut git_items: Vec<&LineMergeItem<'_>> = Vec::new();
        // Read base/main/proposal triples in pipelined batches (21 * 3 = 63 SHAs
        // fits inside one 4 KiB pipe flush).
        for chunk in items.chunks(21) {
            crate::deadline::OperationDeadline::check()?;
            let mut shas: Vec<&str> = Vec::with_capacity(chunk.len() * 3);
            let mut with_base: Vec<&LineMergeItem<'_>> = Vec::with_capacity(chunk.len());
            for item in chunk {
                if let Some(base_blob) = item.base {
                    shas.push(&base_blob.sha);
                    shas.push(&item.main.sha);
                    shas.push(&item.proposal.sha);
                    with_base.push(item);
                } else {
                    git_items.push(item);
                }
            }
            let blobs = self.read_blobs(&shas)?;
            for (item, triple) in with_base.into_iter().zip(blobs.as_chunks::<3>().0) {
                if let Some(bytes) = try_disjoint_line_merge(&triple[0], &triple[1], &triple[2])? {
                    if bytes.len() <= TREE_LIMITS.max_markdown_bytes {
                        fast_merged.push((item.path.to_owned(), bytes));
                    } else {
                        out.insert(item.path.to_owned(), None);
                    }
                } else {
                    git_items.push(item);
                }
            }
        }
        if !fast_merged.is_empty() {
            let mut writer = ObjectWriter::new(
                self.repo,
                self.guard,
                Scratch::new(self.paths, &new_uuid_v4()?)?,
            );
            let objs: Vec<(PackObjectKind, &[u8])> = fast_merged
                .iter()
                .map(|(_, bytes)| (PackObjectKind::Blob, bytes.as_slice()))
                .collect();
            writer.write_pack(&objs)?;
            for (path, bytes) in fast_merged {
                out.insert(path, Some(bytes));
            }
        }
        if git_items.is_empty() {
            return Ok(out);
        }
        let name = |index: usize| format!("f{index}");
        // `self.repo` is a staged repository: the synthetic trees and the
        // merge result land in its disposable object store, never canonical.
        let trees = {
            let mut writer = ObjectWriter::new(
                self.repo,
                self.guard,
                Scratch::new(self.paths, &new_uuid_v4()?)?,
            );
            let mut tree_bodies = Vec::with_capacity(3);
            for pick in [0, 1, 2] {
                let mut entries: Vec<(String, String)> = git_items
                    .iter()
                    .enumerate()
                    .map(|(index, item)| {
                        let blob = match pick {
                            0 => item.base.map(|b| b.sha.clone()),
                            1 => Some(item.main.sha.clone()),
                            _ => Some(item.proposal.sha.clone()),
                        };
                        (name(index), blob.unwrap_or_else(|| EMPTY_BLOB.to_owned()))
                    })
                    .collect();
                tree_bodies.push(flat_tree_bytes(&mut entries)?);
            }
            // Write the empty blob and all three synthetic trees in one pack.
            let objs = [
                (PackObjectKind::Blob, b"".as_slice()),
                (PackObjectKind::Tree, tree_bodies[0].as_slice()),
                (PackObjectKind::Tree, tree_bodies[1].as_slice()),
                (PackObjectKind::Tree, tree_bodies[2].as_slice()),
            ];
            let shas = writer.write_pack(&objs)?;
            if shas[0] != EMPTY_BLOB {
                return Err(unavailable());
            }
            shas[1..].to_vec()
        };
        let command = self.repo.command([
            "merge-tree".to_owned(),
            "--write-tree".to_owned(),
            "-z".to_owned(),
            "--name-only".to_owned(),
            "-Xno-renames".to_owned(),
            format!("--merge-base={}", trees[0]),
            trees[1].clone(),
            trees[2].clone(),
        ])?;
        // Exit 0 = clean, 1 = some files conflict; anything else (or a
        // signal) is a failure and never becomes a content conflict.
        let (code, stdout) = self.repo.run_command_code(command, LISTING_MAX_BYTES)?;
        if !matches!(code, Some(0 | 1)) {
            return Err(StoreError::StorageUnavailable(
                "git merge-tree failed".into(),
            ));
        }
        let mut records = stdout.split(|b| *b == 0);
        let result = records
            .next()
            .and_then(|r| std::str::from_utf8(r).ok())
            .and_then(|r| Sha::parse(r.trim()).ok())
            .ok_or_else(unavailable)?;
        let mut clashing = std::collections::HashSet::new();
        for record in records {
            if record.is_empty() {
                break;
            }
            clashing.insert(String::from_utf8_lossy(record).into_owned());
        }
        let merged = listing(self.repo, &result)?;
        for (index, item) in git_items.iter().enumerate() {
            let key = name(index);
            let value = match merged.get(&key) {
                Some(blob)
                    if !clashing.contains(&key)
                        && blob.size.unwrap_or(u64::MAX)
                            <= TREE_LIMITS.max_markdown_bytes as u64 =>
                {
                    Some(self.read_blob(&blob.sha)?)
                }
                _ => None,
            };
            out.insert(item.path.to_owned(), value);
        }
        Ok(out)
    }

    fn checkpoint(&mut self) -> Result<(), StoreError> {
        crate::deadline::OperationDeadline::check()
    }
}

/// A proposal merged onto main.
pub(crate) struct ProposalMerge {
    /// Typed conflicts sorted by path and kind; empty when it applies cleanly.
    pub conflicts: Vec<Conflict>,
    /// The provisional merged tree (a conflicted path holds the proposal's
    /// version where that is valid, else main's; never a merge marker).
    pub tree: LogicalTree,
    /// The merge base the conflicts were found against (`None` for an
    /// ancestry shortcut).
    pub merge_base: Option<Sha>,
}

/// Three-way merge of `head` onto `main`; `recorded` are the PR's still
/// unresolved conflicts, whose saved choices join the closure.
pub(crate) fn merge_proposal_onto_main(
    source: &mut GitSource<'_>,
    main: &Sha,
    head: &Sha,
    enforce_limits: bool,
    recorded: &[ConflictItem],
) -> Result<ProposalMerge, StoreError> {
    merge_proposal_onto_main_with_base(source, main, head, None, enforce_limits, recorded)
}

/// Same as [`merge_proposal_onto_main`], reusing a precomputed `merge-base`
/// when the caller already ran `git merge-base main head`.
pub(crate) fn merge_proposal_onto_main_with_base(
    source: &mut GitSource<'_>,
    main: &Sha,
    head: &Sha,
    known_base: Option<Sha>,
    enforce_limits: bool,
    recorded: &[ConflictItem],
) -> Result<ProposalMerge, StoreError> {
    let repo = source.repo;
    // One `merge-base` resolves both ancestry shortcuts (`base == main` or
    // `base == head`) and the divergent merge base without extra Git spawns.
    let base = match known_base {
        Some(base) => base,
        None => merge_base(repo, main, head)?,
    };
    // Ancestry shortcuts only when nothing is recorded: a recorded choice
    // must still be checked against whatever main took in.
    if recorded.is_empty() {
        if &base == main {
            return Ok(ProposalMerge {
                conflicts: Vec::new(),
                tree: source.logical_tree(head)?,
                merge_base: None,
            });
        }
        if &base == head {
            return Ok(ProposalMerge {
                conflicts: Vec::new(),
                tree: source.logical_tree(main)?,
                merge_base: None,
            });
        }
    }
    let mut saved: HashMap<Sha, LogicalTree> = HashMap::new();
    for sha in recorded.iter().filter_map(|c| c.yours_sha.clone()) {
        if let std::collections::hash_map::Entry::Vacant(slot) = saved.entry(sha) {
            let tree = source.logical_tree(slot.key())?;
            slot.insert(tree);
        }
    }
    let recorded: Vec<Recorded> = recorded
        .iter()
        .map(|item| {
            let tree = item.yours_sha.as_ref().and_then(|sha| saved.get(sha));
            let choice = tree.and_then(|t| match item.kind {
                Kind::Document => t.documents.get(&item.path).cloned().map(Value::Document),
                Kind::Asset => t.assets.get(&item.path).cloned().map(Value::Asset),
            });
            Recorded {
                path: item.path.clone(),
                kind: item.kind,
                standing: item.standing,
                choices: choice.into_iter().collect(),
            }
        })
        .collect();
    let (base_tree, main_tree, head_tree) = (
        source.logical_tree(&base)?,
        source.logical_tree(main)?,
        source.logical_tree(head)?,
    );
    let merged = merge_logical_trees(
        &base_tree,
        &main_tree,
        &head_tree,
        source,
        enforce_limits,
        &recorded,
    )?;
    Ok(ProposalMerge {
        conflicts: merged.conflicts,
        tree: merged.tree,
        merge_base: Some(base),
    })
}

fn kb_path(path: &str) -> Result<KbPath, StoreError> {
    KbPath::parse(path).map_err(|_| StoreError::RecoveryRequired("merged tree path".into()))
}

/// Write `tree` as main's tree with its differences applied; returns the
/// edited tree (unchanged subtrees keep their objects) for further edits.
/// Its line-merged blobs are the merge's own objects in the same staged
/// store; promotion carries every object the published commit needs.
pub(crate) fn tree_edit_for(
    mut edit: TreeEdit,
    writer: &mut ObjectWriter<'_>,
    tree: &LogicalTree,
) -> Result<TreeEdit, StoreError> {
    let current = edit.original_blobs().clone();
    for path in current.keys() {
        if path != MANIFEST_PATH
            && !tree.managed.contains_key(path)
            && !tree.documents.contains_key(path)
        {
            edit.delete(&kb_path(path)?)?;
        }
    }
    for (path, blob) in &tree.documents {
        if current.get(path) == Some(&blob.sha) {
            continue;
        }
        // A line-merged version already exists: `merge-tree` wrote it (the
        // caller adopts the source's objects for fsync); no object per file.
        edit.put(&kb_path(path)?, blob.sha.clone())?;
    }
    let manifest = manifest_bytes(tree);
    let manifest_sha = crate::logical_merge::git_blob_sha(&manifest);
    if current.get(MANIFEST_PATH) != Some(&manifest_sha) {
        edit.put(&kb_path(MANIFEST_PATH)?, writer.blob(&manifest)?)?;
    }
    Ok(edit)
}

/// Every logical write between two commits, typed: documents by path, and a
/// manifest change expanded into the assets it adds, removes or replaces.
pub(crate) fn changed_logical_paths(
    source: &mut GitSource<'_>,
    from: &Sha,
    to: &Sha,
) -> Result<Vec<(String, Kind)>, StoreError> {
    let (a, b) = (source.logical_tree(from)?, source.logical_tree(to)?);
    let mut out = Vec::new();
    let docs = |t: &LogicalTree| -> BTreeMap<String, String> {
        t.documents
            .iter()
            .chain(t.managed.iter())
            .map(|(p, b)| (p.clone(), b.sha.clone()))
            .collect()
    };
    let (da, db) = (docs(&a), docs(&b));
    for path in da
        .keys()
        .chain(db.keys())
        .collect::<std::collections::BTreeSet<_>>()
    {
        if da.get(path) != db.get(path) {
            out.push((path.clone(), Kind::Document));
        }
    }
    for path in a
        .assets
        .keys()
        .chain(b.assets.keys())
        .collect::<std::collections::BTreeSet<_>>()
    {
        let same = match (a.assets.get(path), b.assets.get(path)) {
            (Some(x), Some(y)) => x.hash == y.hash && x.size == y.size && x.mime == y.mime,
            _ => false,
        };
        if !same {
            out.push((path.clone(), Kind::Asset));
        }
    }
    out.sort_by(|x, y| by_path_then_kind((&x.0, x.1), (&y.0, y.1)));
    Ok(out)
}

/// `JSON.stringify` of a manifest entry (its manifest key order).
fn entry_json(e: &ManifestEntry) -> String {
    let json = |s: &str| serde_json::to_string(s).unwrap_or_default();
    format!(
        "{{\"path\":{},\"hash\":{},\"size\":{},\"mime\":{}}}",
        json(&e.path),
        json(&e.hash),
        e.size,
        json(&e.mime)
    )
}

/// CONFLICT for a proposal that still clashes with main: every
/// unresolved path with its base / main ("theirs") / proposal ("yours")
/// versions, inline only within a fixed budget, and the exact revisions
/// they were read at.
pub(crate) fn proposal_conflict_error(
    source: &mut GitSource<'_>,
    main: &Sha,
    head: &Sha,
    proposal_number: u64,
    paths: &[ConflictItem],
) -> Result<StoreError, StoreError> {
    let base = merge_base(source.repo, main, head)?;
    let listed = &paths[..paths.len().min(PROPOSAL_CONFLICT_MAX_PATHS)];
    let revisions = |item: &ConflictItem| {
        (
            item.base_sha.clone().unwrap_or_else(|| base.clone()),
            main.clone(),
            item.yours_sha.clone().unwrap_or_else(|| head.clone()),
        )
    };
    let mut trees: HashMap<Sha, LogicalTree> = HashMap::new();
    for item in listed {
        let (b, t, y) = revisions(item);
        for rev in [b, t, y] {
            if let std::collections::hash_map::Entry::Vacant(slot) = trees.entry(rev) {
                let tree = source.logical_tree(slot.key())?;
                slot.insert(tree);
            }
        }
    }
    enum Version {
        Absent,
        Document(Blob),
        Asset(String),
    }
    let version = |rev: &Sha, item: &ConflictItem| -> Version {
        let Some(tree) = trees.get(rev) else {
            return Version::Absent;
        };
        match item.kind {
            Kind::Document => tree
                .documents
                .get(&item.path)
                .cloned()
                .map_or(Version::Absent, Version::Document),
            Kind::Asset => tree
                .assets
                .get(&item.path)
                .map_or(Version::Absent, |e| Version::Asset(entry_json(e))),
        }
    };
    let mut bytes = 0u64;
    let mut versions = Vec::new();
    for item in listed {
        let (b, t, y) = revisions(item);
        let three = [version(&b, item), version(&t, item), version(&y, item)];
        for v in &three {
            bytes += match v {
                Version::Absent => 0,
                Version::Document(blob) => blob.size.unwrap_or(0),
                Version::Asset(text) => text.len() as u64,
            };
        }
        versions.push((item, (b, t, y), three));
    }
    let included = bytes <= PROPOSAL_CONFLICT_CONTENT_MAX_BYTES;
    let mut text = |v: &Version| -> Result<Option<String>, StoreError> {
        if !included {
            return Ok(None);
        }
        Ok(match v {
            Version::Absent => None,
            Version::Asset(text) => Some(text.clone()),
            Version::Document(blob) => {
                Some(String::from_utf8_lossy(&source.read_blob(&blob.sha)?).into_owned())
            }
        })
    };
    let mut out = Vec::new();
    for (item, (b, t, y), three) in versions {
        out.push(ConflictPath {
            path: item.path.clone(),
            kind: match item.kind {
                Kind::Document => ConflictKind::Document,
                Kind::Asset => ConflictKind::Asset,
            },
            base: text(&three[0])?,
            theirs: text(&three[1])?,
            yours: text(&three[2])?,
            base_sha: b,
            theirs_sha: t,
            yours_sha: y,
        });
    }
    Ok(StoreError::ProposalConflict(Box::new(ProposalConflict {
        head_sha: main.clone(),
        proposal_number: i64::try_from(proposal_number).ok(),
        base_sha: base,
        proposal_head_sha: head.clone(),
        content_included: included,
        paths: out,
    })))
}

#[cfg(test)]
mod disjoint_merge_tests {
    use super::*;

    #[test]
    fn disjoint_line_merge_matches_server_corpus_whenever_it_applies() {
        let corpus: serde_json::Value = serde_json::from_str(
            &std::fs::read_to_string(concat!(
                env!("CARGO_MANIFEST_DIR"),
                "/../../../../packages/api/src/lib/kb/fixtures/text-merge-cases.json"
            ))
            .expect("corpus"),
        )
        .expect("corpus json");
        let cases = corpus["cases"].as_array().expect("cases");
        let mut fast_hits = 0usize;
        for c in cases {
            let (Some(base), Some(main), Some(prop)) = (
                c["base"].as_str(),
                c["main"].as_str(),
                c["proposal"].as_str(),
            ) else {
                continue;
            };
            if let Some(got) =
                try_disjoint_line_merge(base.as_bytes(), main.as_bytes(), prop.as_bytes())
                    .expect("merge")
            {
                fast_hits += 1;
                assert_eq!(
                    std::str::from_utf8(&got).ok(),
                    c["merged"].as_str(),
                    "fast path diverged on corpus case {}",
                    c["name"]
                );
            }
        }
        assert!(
            fast_hits >= 5,
            "fast path should handle clean disjoint cases"
        );
    }

    #[test]
    fn disjoint_line_merge_defers_slider_adjacent_and_edge_cases_to_git() {
        // Pure deletion across repeated lines adjacent to the other side's edit:
        // hull must cover all repeated lines so slider shifts defer to git.
        assert_eq!(
            try_disjoint_line_merge(b"a\nb\nb\nb\nc\n", b"a\nb\nb\nc\n", b"A\nb\nb\nb\nc\n")
                .expect("merge"),
            None
        );
        // Insertion of a line equal to the only separator line: no barrier line.
        assert_eq!(
            try_disjoint_line_merge(
                b"a\nx\nm\nc\ny\n",
                b"a\nx2\nm\nc\nc\ny\n",
                b"a\nx\nm\nc\ny2\n"
            )
            .expect("merge"),
            None
        );
        // Separator line also repeated in untouched prefix/suffix: frequency > 1
        // in base, so must defer to histogram git merge-tree.
        assert_eq!(
            try_disjoint_line_merge(
                b"dup\na\ndup\nb\n",
                b"dup\nA\ndup\nb\n",
                b"dup\na\ndup\nB\n"
            )
            .expect("merge"),
            None
        );
        // Adjacent edits (no separator line): must defer.
        assert_eq!(
            try_disjoint_line_merge(b"a\nb\nc\n", b"a\nB\nc\n", b"a\nb\nC\n").expect("merge"),
            None
        );
        // Missing final newline: must defer.
        assert_eq!(
            try_disjoint_line_merge(b"a\nb\nc\nd", b"A\nb\nc\nd", b"a\nb\nc\nD").expect("merge"),
            None
        );
        // Binary NUL byte: must defer.
        assert_eq!(
            try_disjoint_line_merge(b"a\0\nb\nc\nd\n", b"A\0\nb\nc\nd\n", b"a\0\nb\nc\nD\n")
                .expect("merge"),
            None
        );
        // Clean separated edit (symmetric order: proposal before main, CRLF).
        assert_eq!(
            try_disjoint_line_merge(
                b"one\r\ntwo\r\nthree\r\n",
                b"one\r\ntwo\r\nTHREE\r\n",
                b"ONE\r\ntwo\r\nthree\r\n"
            )
            .expect("merge"),
            Some(b"ONE\r\ntwo\r\nTHREE\r\n".to_vec())
        );
        // Adversarial repeated-context / large-separator input must finish in
        // linear time (not quadratic) and merge cleanly around unique barrier `b`.
        let n = 40_000usize;
        let mut base = Vec::with_capacity(n * 4 + 16);
        let mut main = Vec::with_capacity(n * 4 + 16);
        let mut prop = Vec::with_capacity(n * 4 + 16);
        for _ in 0..n {
            base.extend_from_slice(b"x\n");
            main.extend_from_slice(b"y\n");
            prop.extend_from_slice(b"x\n");
        }
        main.extend_from_slice(b"z\n");
        for _ in 0..n {
            base.extend_from_slice(b"a\n");
            main.extend_from_slice(b"a\n");
            prop.extend_from_slice(b"a\n");
        }
        base.extend_from_slice(b"a\nb\nt\n");
        main.extend_from_slice(b"b\nt\n");
        prop.extend_from_slice(b"a\nb\nu\n");
        let started = std::time::Instant::now();
        let merged = try_disjoint_line_merge(&base, &main, &prop)
            .expect("merge")
            .expect("unique barrier `b` merges in linear time");
        assert!(
            started.elapsed() < std::time::Duration::from_secs(5),
            "disjoint merge must be linear, took {:?}",
            started.elapsed()
        );
        assert!(merged.ends_with(b"a\nb\nu\n"));
        assert!(merged.starts_with(b"y\n"));
    }

    #[test]
    fn disjoint_line_merge_matches_real_git_on_adversarial_repeated_context() {
        let root = std::env::temp_dir().join(format!(
            "kb-disjoint-git-{}",
            crate::state::new_uuid_v4().expect("uuid")
        ));
        std::fs::create_dir_all(&root).expect("dir");
        let store = crate::Store::open(&root.join("store")).expect("store");
        let made = store
            .create_kb(
                &store.owner(),
                crate::CreateKbRequest {
                    name: "MergeParity".into(),
                    slug: "mergeparity".into(),
                    description: "Disjoint merge parity".into(),
                    idempotency_key: "mergeparity-0001".into(),
                },
            )
            .expect("kb");
        let guard = store
            .lock_write(std::slice::from_ref(&made.kb_id))
            .expect("lock");
        let repo = GitRepo::for_kb(store.paths(), &made.kb_id).expect("repo");
        let cases: &[(&str, &str, &str)] = &[
            // Copied suffix lines placed inside main's edit before unique barrier `B`.
            (
                "x\nB\nv1\nv2\nv3\nv4\n",
                "v1\nv2\nv3\nv4\nB\nv1\nv2\nv3\nv4\n",
                "x\nB\nv1\nv2\nv3\nV4\n",
            ),
            // High-frequency (>64) repeated context lines with a unique barrier.
            (
                &format!("head\n{}B\ntail\n", "r\n".repeat(80)),
                &format!("HEAD\n{}B\ntail\n", "r\n".repeat(80)),
                &format!("head\n{}B\nTAIL\n", "r\n".repeat(80)),
            ),
            // Proposal modifies top, main copies prefix block into bottom after barrier.
            (
                "p1\np2\np3\nBARRIER\nz\n",
                "p1\np2\np3\nBARRIER\np1\np2\np3\n",
                "P1\np2\np3\nBARRIER\nz\n",
            ),
        ];
        for (idx, (base, main, prop)) in cases.iter().enumerate() {
            let fast = try_disjoint_line_merge(base.as_bytes(), main.as_bytes(), prop.as_bytes())
                .expect("fast")
                .expect("unique barrier applies");
            // Compute the exact real `git merge-tree --write-tree -Xno-renames` result.
            let op = crate::state::new_uuid_v4().expect("uuid");
            let scratch = crate::git_write::Scratch::new(store.paths(), &op).expect("scratch");
            let staged = repo
                .staged(&scratch.objects_dir().expect("obj"))
                .expect("staged");
            let mut writer = crate::git_write::ObjectWriter::new(&staged, &guard, scratch);
            let b_shas = writer
                .write_pack(&[
                    (crate::git_write::PackObjectKind::Blob, base.as_bytes()),
                    (crate::git_write::PackObjectKind::Blob, main.as_bytes()),
                    (crate::git_write::PackObjectKind::Blob, prop.as_bytes()),
                ])
                .expect("blobs");
            let mut t_bodies = Vec::new();
            for sha in &b_shas {
                let mut entries = vec![("f0".to_owned(), sha.clone())];
                t_bodies.push(flat_tree_bytes(&mut entries).expect("tree"));
            }
            let t_shas = writer
                .write_pack(&[
                    (
                        crate::git_write::PackObjectKind::Tree,
                        t_bodies[0].as_slice(),
                    ),
                    (
                        crate::git_write::PackObjectKind::Tree,
                        t_bodies[1].as_slice(),
                    ),
                    (
                        crate::git_write::PackObjectKind::Tree,
                        t_bodies[2].as_slice(),
                    ),
                ])
                .expect("trees");
            let cmd = staged
                .command([
                    "merge-tree".to_owned(),
                    "--write-tree".to_owned(),
                    "-z".to_owned(),
                    "--name-only".to_owned(),
                    "-Xno-renames".to_owned(),
                    format!("--merge-base={}", t_shas[0]),
                    t_shas[1].clone(),
                    t_shas[2].clone(),
                ])
                .expect("cmd");
            let (code, stdout) = staged
                .run_command_code(cmd, LISTING_MAX_BYTES)
                .expect("merge-tree");
            assert_eq!(code, Some(0), "case {idx} must merge cleanly in git");
            let result_tree = Sha::parse(
                std::str::from_utf8(stdout.split(|b| *b == 0).next().expect("tree"))
                    .expect("utf8")
                    .trim(),
            )
            .expect("sha");
            let merged_map = listing(&staged, &result_tree).expect("listing");
            let mut reader = staged.object_reader().expect("reader");
            let git_bytes = reader
                .read(&merged_map["f0"].sha, ObjectKind::Blob, 1024 * 1024)
                .expect("blob");
            assert_eq!(
                fast, git_bytes,
                "case {idx} diverged from real git merge-tree"
            );
        }
        drop(guard);
        drop(store);
        std::fs::remove_dir_all(root).expect("cleanup");
    }
}
