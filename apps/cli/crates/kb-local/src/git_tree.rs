//! Raw Git tree objects of a managed repository, read through one
//! [`ObjectReader`]: Git's own mode canonicalization (`canon_mode`), the
//! validated depth-first walk with its entry and incoming-object budgets, and
//! exact segment-by-segment path lookup. Tree order and duplicates are seen
//! exactly as stored, matching the TypeScript `ls-tree` reading.

use std::collections::{HashMap, HashSet};

use kb_client::types::{KbPath, Sha};

use crate::git_read::{
    GitError, MAX_TREE_DEPTH, METADATA_OBJECT_MAX_BYTES, ObjectKind, ObjectReader,
};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum EntryKind {
    Blob,
    Tree,
    /// Gitlink (submodule) or any mode Git canonicalizes to one.
    Commit,
}

/// One tree entry with its full path (no trailing slash).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct TreeEntry {
    /// Canonical six-digit octal mode as `git ls-tree` prints it.
    pub mode: String,
    pub kind: EntryKind,
    pub sha: String,
    pub path: String,
}

/// Entry budget of one tree walk (the root counts as one entry).
#[derive(Clone, Debug)]
pub struct WalkBudget {
    pub entries: usize,
    pub max_entries: usize,
}

impl WalkBudget {
    pub fn new(max_entries: usize) -> WalkBudget {
        WalkBudget {
            entries: 0,
            max_entries,
        }
    }

    fn charge(&mut self) -> Result<(), GitError> {
        self.entries += 1;
        if self.entries > self.max_entries {
            return Err(GitError::Budget("tree exceeds entry budget".into()));
        }
        Ok(())
    }
}

/// Aggregate budget over distinct incoming objects shared by a traversal
/// range. With an `incoming` set, objects outside it (existing history) are
/// free.
#[derive(Clone, Debug)]
pub struct IncomingBudget {
    seen: HashSet<String>,
    incoming: Option<HashSet<String>>,
    pub objects: usize,
    pub bytes: usize,
    max_objects: usize,
    max_bytes: usize,
}

impl IncomingBudget {
    pub fn new(
        max_objects: usize,
        max_bytes: usize,
        incoming: Option<HashSet<String>>,
    ) -> IncomingBudget {
        IncomingBudget {
            seen: HashSet::new(),
            incoming,
            objects: 0,
            bytes: 0,
            max_objects,
            max_bytes,
        }
    }

    /// Charge one object before its content is read.
    pub fn charge(&mut self, sha: &str, size: usize) -> Result<(), GitError> {
        if let Some(incoming) = &self.incoming
            && !incoming.contains(sha)
        {
            return Ok(());
        }
        if !self.seen.insert(sha.to_owned()) {
            return Ok(());
        }
        self.objects += 1;
        self.bytes = self.bytes.saturating_add(size);
        if self.objects > self.max_objects {
            return Err(GitError::Budget(
                "object traversal exceeds object budget".into(),
            ));
        }
        if self.bytes > self.max_bytes {
            return Err(GitError::Budget(
                "object traversal exceeds uncompressed byte budget".into(),
            ));
        }
        Ok(())
    }
}

/// Git's `canon_mode`: what `ls-tree` reports for a stored mode.
fn canonical_mode(raw: &[u8]) -> Result<(u32, EntryKind), GitError> {
    if raw.is_empty() || raw.len() > 7 || !raw.iter().all(|b| (b'0'..=b'7').contains(b)) {
        return Err(GitError::Structure("malformed mode in tree entry".into()));
    }
    let mode = raw
        .iter()
        .fold(0u32, |acc, b| acc * 8 + u32::from(b - b'0'));
    Ok(match mode & 0o170000 {
        0o100000 => (
            0o100000 | if mode & 0o100 != 0 { 0o755 } else { 0o644 },
            EntryKind::Blob,
        ),
        0o120000 => (0o120000, EntryKind::Blob),
        0o040000 => (0o040000, EntryKind::Tree),
        _ => (0o160000, EntryKind::Commit),
    })
}

struct RawChild {
    mode: String,
    kind: EntryKind,
    sha: String,
    name: Vec<u8>,
}

fn parse_tree(body: &[u8]) -> Result<Vec<RawChild>, GitError> {
    let mut out = Vec::new();
    let mut rest = body;
    while !rest.is_empty() {
        let space = rest
            .iter()
            .position(|b| *b == b' ')
            .ok_or_else(|| GitError::Structure("malformed tree entry".into()))?;
        let (mode, kind) = canonical_mode(&rest[..space])?;
        let after = &rest[space + 1..];
        let nul = after
            .iter()
            .position(|b| *b == 0)
            .ok_or_else(|| GitError::Structure("malformed tree entry".into()))?;
        let name = after[..nul].to_vec();
        let id = after
            .get(nul + 1..nul + 21)
            .ok_or_else(|| GitError::Structure("truncated tree entry".into()))?;
        if name.is_empty() {
            return Err(GitError::Structure(
                "tree entry name must not be empty".into(),
            ));
        }
        out.push(RawChild {
            mode: format!("{mode:06o}"),
            kind,
            sha: id.iter().map(|b| format!("{b:02x}")).collect(),
            name,
        });
        rest = &after[nul + 21..];
    }
    Ok(out)
}

/// Walk every entry of `tree`, depth-first pre-order; directories are
/// emitted before their children (so empty directories are validated).
/// Duplicate names, out-of-Git-order entries, names that are not one path
/// segment and nesting deeper than [`MAX_TREE_DEPTH`] are `Structure`
/// errors; non-UTF-8 names are `Budget` (TS parity). Each visited tree is
/// charged to `incoming` before it is parsed, and the walk stops as soon as
/// the entry budget is exceeded.
/// Read-only view over [`IncomingBudget`] used by speculative prefetch to cap
/// memory and I/O without mutating the authoritative budget before DFS visits
/// each tree.
struct PrefetchBudget<'a> {
    base: &'a IncomingBudget,
    extra_seen: HashSet<String>,
    objects: usize,
    bytes: usize,
}

impl<'a> PrefetchBudget<'a> {
    fn new(base: &'a IncomingBudget) -> Self {
        Self {
            base,
            extra_seen: HashSet::new(),
            objects: base.objects,
            bytes: base.bytes,
        }
    }

    fn charge(&mut self, sha: &str, size: usize) -> Result<(), GitError> {
        if let Some(incoming) = &self.base.incoming
            && !incoming.contains(sha)
        {
            return Ok(());
        }
        if self.base.seen.contains(sha) || !self.extra_seen.insert(sha.to_owned()) {
            return Ok(());
        }
        self.objects += 1;
        self.bytes = self.bytes.saturating_add(size);
        if self.objects > self.base.max_objects {
            return Err(GitError::Budget(
                "object traversal exceeds object budget".into(),
            ));
        }
        if self.bytes > self.base.max_bytes {
            return Err(GitError::Budget(
                "object traversal exceeds uncompressed byte budget".into(),
            ));
        }
        Ok(())
    }
}

fn validate_child(
    child: &RawChild,
    depth: usize,
    names: &mut HashSet<Vec<u8>>,
    previous: &mut Option<Vec<u8>>,
) -> Result<String, GitError> {
    if !names.insert(child.name.clone()) {
        return Err(GitError::Structure("duplicate entry name in tree".into()));
    }
    let name = String::from_utf8(child.name.clone())
        .map_err(|_| GitError::Budget("tree path is not valid UTF-8".into()))?;
    if name.contains('/') {
        return Err(GitError::Structure(
            "tree entry name must not contain a slash".into(),
        ));
    }
    if name == "." || name == ".." {
        return Err(GitError::Structure(
            "tree entry name must not be a dot segment".into(),
        ));
    }
    if depth + 1 > MAX_TREE_DEPTH {
        return Err(GitError::Structure(
            "tree nesting exceeds depth budget".into(),
        ));
    }
    let mut sort_key = child.name.clone();
    if child.kind == EntryKind::Tree {
        sort_key.push(b'/');
    }
    if previous
        .as_ref()
        .is_some_and(|p| p.as_slice() >= sort_key.as_slice())
    {
        return Err(GitError::Structure("tree entry is out of order".into()));
    }
    *previous = Some(sort_key);
    Ok(name)
}

pub fn walk_tree(
    reader: &mut ObjectReader,
    tree: &Sha,
    budget: &mut WalkBudget,
    incoming: &mut IncomingBudget,
) -> Result<Vec<TreeEntry>, GitError> {
    if reader.is_poisoned() {
        return Err(GitError::Failed("object reader was aborted".into()));
    }
    let remaining = budget.max_entries.saturating_sub(budget.entries);
    let prefetched = prefetch_trees(reader, tree.as_str(), remaining, incoming)?;
    let mut entries = Vec::new();
    visit(
        reader,
        &prefetched,
        tree.as_str(),
        "",
        0,
        budget,
        incoming,
        &mut entries,
    )?;
    Ok(entries)
}

type TreeCache = HashMap<String, (ObjectKind, Vec<u8>)>;

/// Pipelined level-order prefetch of tree objects within the walk and incoming
/// budgets without mutating `incoming`. Only valid children before any
/// structural error are queued, and any non-terminal fetch error resets the
/// reader and falls back to exact sequential DFS in [`visit`] so error
/// precedence and budget accounting remain identical to un-prefetched traversal.
fn prefetch_trees(
    reader: &mut ObjectReader,
    root: &str,
    max_entries: usize,
    incoming: &IncomingBudget,
) -> Result<TreeCache, GitError> {
    let mut cache: TreeCache = HashMap::new();
    if max_entries == 0 {
        return Ok(cache);
    }
    let mut prefetch_budget = PrefetchBudget::new(incoming);
    let mut frontier: Vec<(String, usize)> = vec![(root.to_owned(), 0)];
    let mut entries_seen = 1usize;
    while !frontier.is_empty() && cache.len() < max_entries {
        let mut to_read: Vec<String> = Vec::new();
        let mut queued: HashSet<String> = HashSet::new();
        let mut depths: HashMap<String, usize> = HashMap::new();
        for (sha, depth) in frontier.drain(..) {
            if cache.contains_key(&sha) {
                continue;
            }
            if cache.len() + to_read.len() >= max_entries {
                break;
            }
            if queued.insert(sha.clone()) {
                to_read.push(sha.clone());
                depths.insert(sha, depth);
            }
        }
        if to_read.is_empty() {
            break;
        }
        let sha_refs: Vec<&str> = to_read.iter().map(String::as_str).collect();
        let mut next_frontier = Vec::new();
        let mut stop_prefetch = false;
        let step = reader.read_checked_batch_with(
            &sha_refs,
            METADATA_OBJECT_MAX_BYTES,
            |_, sha, _, size| prefetch_budget.charge(sha, size),
            |idx, kind, body| -> Result<(), GitError> {
                let sha = &to_read[idx];
                let depth = depths.get(sha).copied().unwrap_or(MAX_TREE_DEPTH);
                if kind == ObjectKind::Tree && !stop_prefetch && entries_seen <= max_entries {
                    if let Ok(children) = parse_tree(&body) {
                        let mut names: HashSet<Vec<u8>> = HashSet::new();
                        let mut previous: Option<Vec<u8>> = None;
                        for child in children {
                            if validate_child(&child, depth, &mut names, &mut previous).is_err() {
                                stop_prefetch = true;
                                break;
                            }
                            entries_seen = entries_seen.saturating_add(1);
                            if entries_seen > max_entries {
                                stop_prefetch = true;
                                break;
                            }
                            if child.kind == EntryKind::Tree && !cache.contains_key(&child.sha) {
                                next_frontier.push((child.sha, depth + 1));
                            }
                        }
                    } else {
                        stop_prefetch = true;
                    }
                }
                cache.insert(sha.clone(), (kind, body));
                Ok(())
            },
        );
        match step {
            Ok(()) => {
                if stop_prefetch {
                    break;
                }
                frontier = next_frontier;
            }
            Err(error @ (GitError::Timeout | GitError::Cancelled)) => return Err(error),
            Err(_) => {
                // Speculative read hit a missing/oversized/corrupt object;
                // restore a clean reader and let exact DFS decide the error.
                reader.reset()?;
                break;
            }
        }
    }
    Ok(cache)
}

#[allow(clippy::too_many_arguments)] // Recursive DFS state over prefetched tree bodies.
fn visit(
    reader: &mut ObjectReader,
    cache: &TreeCache,
    sha: &str,
    prefix: &str,
    depth: usize,
    budget: &mut WalkBudget,
    incoming: &mut IncomingBudget,
    entries: &mut Vec<TreeEntry>,
) -> Result<(), GitError> {
    let fetched;
    let (kind, body): (ObjectKind, &[u8]) = if let Some((kind, body)) = cache.get(sha) {
        if let Err(error) = incoming.charge(sha, body.len()) {
            return Err(reader.abort(error));
        }
        (*kind, body.as_slice())
    } else {
        fetched = reader.read_checked(sha, METADATA_OBJECT_MAX_BYTES, &mut |_, size| {
            incoming.charge(sha, size)
        })?;
        (fetched.0, fetched.1.as_slice())
    };
    if kind != ObjectKind::Tree {
        return Err(GitError::Structure(
            "tree entry does not name a tree".into(),
        ));
    }
    budget.charge()?;
    let mut names: HashSet<Vec<u8>> = HashSet::new();
    let mut previous: Option<Vec<u8>> = None;
    for child in parse_tree(body)? {
        let name = validate_child(&child, depth, &mut names, &mut previous)?;
        let path = if prefix.is_empty() {
            name
        } else {
            format!("{prefix}/{name}")
        };
        entries.push(TreeEntry {
            mode: child.mode,
            kind: child.kind,
            sha: child.sha.clone(),
            path: path.clone(),
        });
        if child.kind == EntryKind::Tree {
            visit(
                reader,
                cache,
                &child.sha,
                &path,
                depth + 1,
                budget,
                incoming,
                entries,
            )?;
            continue;
        }
        budget.charge()?;
    }
    Ok(())
}

/// The blob named by `path` in `tree`, matched exactly segment by segment
/// through the raw tree objects; `None` when absent or not a plain blob.
pub fn blob_at(
    reader: &mut ObjectReader,
    tree: &Sha,
    path: &KbPath,
) -> Result<Option<String>, GitError> {
    let mut current = tree.as_str().to_owned();
    let segments: Vec<&str> = path.as_str().split('/').collect();
    for (i, segment) in segments.iter().enumerate() {
        let body = reader.read(&current, ObjectKind::Tree, METADATA_OBJECT_MAX_BYTES)?;
        let Some(child) = parse_tree(&body)?
            .into_iter()
            .find(|child| child.name == segment.as_bytes())
        else {
            return Ok(None);
        };
        let last = i + 1 == segments.len();
        match (child.kind, last) {
            (EntryKind::Tree, false) => current = child.sha,
            (EntryKind::Blob, true) => return Ok(Some(child.sha)),
            _ => return Ok(None),
        }
    }
    Ok(None)
}

#[cfg(test)]
mod prefetch_tests {
    use super::*;
    use crate::git_read::{GitRepo, git_spelling};
    use std::io::Write;
    use std::process::Stdio;

    fn write_raw_tree(dir: &std::path::Path, entries: &[(&str, &str, &str)]) -> Sha {
        let mut body = Vec::new();
        for (mode, name, hex) in entries {
            body.extend_from_slice(mode.as_bytes());
            body.push(b' ');
            body.extend_from_slice(name.as_bytes());
            body.push(0);
            for i in (0..40).step_by(2) {
                body.push(u8::from_str_radix(&hex[i..i + 2], 16).expect("hex"));
            }
        }
        let mut child = std::process::Command::new("git")
            .args([
                "--git-dir",
                &git_spelling(dir).to_string_lossy(),
                "hash-object",
                "-t",
                "tree",
                "-w",
                "--stdin",
                "--literally",
            ])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()
            .expect("hash-object");
        child
            .stdin
            .take()
            .expect("stdin")
            .write_all(&body)
            .expect("write");
        let out = child.wait_with_output().expect("wait");
        assert!(out.status.success());
        Sha::parse(String::from_utf8(out.stdout).expect("utf8").trim()).expect("sha")
    }

    #[test]
    fn prefetch_preserves_dfs_error_precedence_and_incoming_charges() {
        let dir = std::env::temp_dir().join(format!(
            "kb-prefetch-order-{}",
            crate::state::new_uuid_v4().expect("uuid")
        ));
        assert!(
            std::process::Command::new("git")
                .args(["init", "--bare", "--quiet"])
                .arg(&dir)
                .status()
                .expect("init")
                .success()
        );
        let missing = "1111111111111111111111111111111111111111";
        let repo = GitRepo::open(&dir).expect("open");

        // Case 1: root has a `..` tree pointing to a missing object.
        // Must return Structure(".."), never NotFound.
        let dotdot_root = write_raw_tree(&dir, &[("40000", "..", missing)]);
        let mut reader = repo.object_reader().expect("reader");
        let mut incoming = IncomingBudget::new(100, 1024 * 1024, None);
        let err = walk_tree(
            &mut reader,
            &dotdot_root,
            &mut WalkBudget::new(100),
            &mut incoming,
        )
        .expect_err("must reject dotdot");
        assert!(matches!(err, GitError::Structure(m) if m.contains("dot segment")));
        assert_eq!(incoming.objects, 1, "only root should be charged");
        drop(reader);

        // Case 2: valid sibling `a` contains `..`, sibling `b` is missing.
        // DFS visits `a` first -> must return Structure(".."), not NotFound,
        // and must not charge `b`.
        let bad_a = write_raw_tree(&dir, &[("40000", "..", missing)]);
        let root_ab = write_raw_tree(
            &dir,
            &[("40000", "a", bad_a.as_str()), ("40000", "b", missing)],
        );
        let mut reader = repo.object_reader().expect("reader");
        let mut incoming = IncomingBudget::new(100, 1024 * 1024, None);
        let err = walk_tree(
            &mut reader,
            &root_ab,
            &mut WalkBudget::new(100),
            &mut incoming,
        )
        .expect_err("must reject a/.. before b");
        assert!(matches!(err, GitError::Structure(m) if m.contains("dot segment")));
        assert_eq!(incoming.objects, 2, "only root and a should be charged");
        drop(reader);

        // Case 3: valid sibling `a` exhausts WalkBudget, sibling `b` is missing.
        // Must return WalkBudget error and never charge `b`.
        let sub_a = write_raw_tree(
            &dir,
            &[
                ("100644", "1.md", missing),
                ("100644", "2.md", missing),
                ("100644", "3.md", missing),
            ],
        );
        let root_budget = write_raw_tree(
            &dir,
            &[("40000", "a", sub_a.as_str()), ("40000", "b", missing)],
        );
        let mut reader = repo.object_reader().expect("reader");
        let mut incoming = IncomingBudget::new(100, 1024 * 1024, None);
        let err = walk_tree(
            &mut reader,
            &root_budget,
            &mut WalkBudget::new(4),
            &mut incoming,
        )
        .expect_err("must hit entry budget in a");
        assert!(matches!(err, GitError::Budget(m) if m.contains("entry budget")));
        assert_eq!(incoming.objects, 2, "only root and a should be charged");
        drop(reader);

        // Case 4: four distinct trees with DFS order `root -> a -> c -> b` and
        // incoming limit 3. Prefetch caches `root, a, b`, fails speculatively
        // on `c` and resets, then DFS reads `c` and exceeds the incoming budget
        // on cached `b`. That cached budget failure must poison `reader` just
        // like an uncached `read_checked` failure.
        let tree_c = write_raw_tree(&dir, &[("100644", "leaf.md", missing)]);
        let tree_a = write_raw_tree(&dir, &[("40000", "c", tree_c.as_str())]);
        let tree_b = write_raw_tree(&dir, &[("100644", "other.md", missing)]);
        let root_four = write_raw_tree(
            &dir,
            &[
                ("40000", "a", tree_a.as_str()),
                ("40000", "b", tree_b.as_str()),
            ],
        );
        let mut reader = repo.object_reader().expect("reader");
        let mut incoming = IncomingBudget::new(3, 1024 * 1024, None);
        let err = walk_tree(
            &mut reader,
            &root_four,
            &mut WalkBudget::new(100),
            &mut incoming,
        )
        .expect_err("4th tree b must exceed incoming budget");
        assert!(matches!(err, GitError::Budget(m) if m.contains("object budget")));
        assert!(
            reader.is_poisoned(),
            "cached incoming budget failure must poison reader"
        );
        assert!(
            walk_tree(
                &mut reader,
                &root_four,
                &mut WalkBudget::new(100),
                &mut incoming,
            )
            .is_err(),
            "retrying on a poisoned reader must fail"
        );

        drop(reader);
        std::fs::remove_dir_all(&dir).expect("cleanup");
    }
}
