//! Git packfile v2 encoding and pack-index inspection for staged writes and
//! consolidation.

use std::collections::HashSet;
use std::io::Read;
use std::path::Path;

use kb_client::types::Sha;

use crate::error::StoreError;
use crate::git_read::GitRepo;

pub(crate) const PACK_INDEX_HEADER: usize = 8 + 256 * 4;

/// Version-2 SHA-1 index, opened without following links and size checked.
fn pack_index_file(path: &Path) -> Result<(std::fs::File, usize), StoreError> {
    let corrupt = || StoreError::StorageUnavailable("unreadable pack index".into());
    let mut file = crate::paths::open_regular_read(path)?;
    let len = file.metadata().map_err(StoreError::Io)?.len();
    let mut header = [0u8; PACK_INDEX_HEADER];
    file.read_exact(&mut header).map_err(|_| corrupt())?;
    if header[..8] != [0xff, b't', b'O', b'c', 0, 0, 0, 2] {
        return Err(corrupt());
    }
    let count = u32::from_be_bytes(header[8 + 255 * 4..].try_into().map_err(|_| corrupt())?);
    if (header.len() as u64) + u64::from(count) * 28 + 40 > len {
        return Err(corrupt());
    }
    Ok((file, count as usize))
}

/// Sorted names, validated before they can authorize retirement.
pub(crate) fn pack_index_names(path: &Path) -> Result<Vec<[u8; 20]>, StoreError> {
    let (mut file, count) = pack_index_file(path)?;
    let mut names = vec![[0u8; 20]; count];
    for name in &mut names {
        file.read_exact(name).map_err(StoreError::Io)?;
    }
    if names.windows(2).any(|w| w[0] >= w[1]) {
        return Err(StoreError::StorageUnavailable(
            "unreadable pack index".into(),
        ));
    }
    Ok(names)
}

/// Git pack object type tag (packfile v2).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum PackObjectKind {
    Tree = 2,
    Blob = 3,
}

impl PackObjectKind {
    pub(crate) fn header_type(self) -> &'static str {
        match self {
            PackObjectKind::Tree => "tree",
            PackObjectKind::Blob => "blob",
        }
    }
}

/// Git's SHA-1 object name for `kind` + `body`.
pub(crate) fn git_object_sha(kind: PackObjectKind, body: &[u8]) -> String {
    let mut ctx = ring::digest::Context::new(&ring::digest::SHA1_FOR_LEGACY_USE_ONLY);
    ctx.update(format!("{} {}\0", kind.header_type(), body.len()).as_bytes());
    ctx.update(body);
    let digest = ctx.finish();
    digest.as_ref().iter().map(|b| format!("{b:02x}")).collect()
}

/// RFC 1950 Adler-32 checksum.
fn adler32(bytes: &[u8]) -> u32 {
    const MOD_ADLER: u32 = 65521;
    let (mut s1, mut s2) = (1u32, 0u32);
    // 5552 is the largest chunk guaranteed not to overflow u32 before modulo.
    for chunk in bytes.chunks(5552) {
        for &b in chunk {
            s1 += u32::from(b);
            s2 += s1;
        }
        s1 %= MOD_ADLER;
        s2 %= MOD_ADLER;
    }
    (s2 << 16) | s1
}

/// Encode `objects` as a complete Git v2 packfile using RFC 1950 zlib with
/// RFC 1951 stored deflate blocks and a SHA-1 pack trailer, ready for
/// `git index-pack --stdin`.
pub(crate) fn encode_pack(objects: &[(PackObjectKind, &[u8])]) -> Result<Vec<u8>, StoreError> {
    let count = u32::try_from(objects.len())
        .map_err(|_| StoreError::Internal("pack object count overflow".into()))?;
    let total_payload: usize = objects
        .iter()
        .fold(0usize, |acc, (_, b)| acc.saturating_add(b.len()));
    let mut out = Vec::with_capacity(
        32usize
            .saturating_add(total_payload)
            .saturating_add(objects.len().saturating_mul(16)),
    );
    out.extend_from_slice(b"PACK");
    out.extend_from_slice(&2u32.to_be_bytes());
    out.extend_from_slice(&count.to_be_bytes());
    for &(kind, body) in objects {
        // Variable-length pack entry header: 3-bit type + 4-bit low size, then
        // 7-bit little-endian size chunks.
        let mut size = body.len() as u64;
        let mut byte = ((kind as u8) << 4) | ((size & 0x0f) as u8);
        size >>= 4;
        while size > 0 {
            out.push(byte | 0x80);
            byte = (size & 0x7f) as u8;
            size >>= 7;
        }
        out.push(byte);
        // Zlib header (deflate, 32K window, fastest, valid FCHECK: 0x7801 % 31 == 0).
        out.extend_from_slice(&[0x78, 0x01]);
        if body.is_empty() {
            // Final empty stored block: BFINAL=1, BTYPE=00, LEN=0, NLEN=0xffff.
            out.extend_from_slice(&[0x01, 0x00, 0x00, 0xff, 0xff]);
        } else {
            let chunks = body.chunks(u16::MAX as usize);
            let total = chunks.len();
            for (idx, chunk) in chunks.enumerate() {
                let bfinal = u8::from(idx + 1 == total);
                let len = chunk.len() as u16;
                out.push(bfinal);
                out.extend_from_slice(&len.to_le_bytes());
                out.extend_from_slice(&(!len).to_le_bytes());
                out.extend_from_slice(chunk);
            }
        }
        out.extend_from_slice(&adler32(body).to_be_bytes());
    }
    let trailer = ring::digest::digest(&ring::digest::SHA1_FOR_LEGACY_USE_ONLY, &out);
    out.extend_from_slice(trailer.as_ref());
    Ok(out)
}

/// Every object name indexed by packs inside `objects_dir/pack/*.idx`.
pub(crate) fn staged_pack_objects(
    repo: &GitRepo,
    objects_dir: &Path,
) -> Result<HashSet<[u8; 20]>, StoreError> {
    let mut set = HashSet::new();
    let packs = objects_dir.join("pack");
    let entries = match std::fs::read_dir(&packs) {
        Ok(entries) => entries,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(set),
        Err(e) => return Err(StoreError::Io(e)),
    };
    for entry in entries {
        crate::deadline::OperationDeadline::check()?;
        let entry = entry.map_err(StoreError::Io)?;
        let name = entry.file_name();
        let Some(hash) = name
            .to_str()
            .and_then(|n| n.strip_prefix("pack-"))
            .and_then(|n| n.strip_suffix(".idx"))
            .filter(|h| Sha::parse(h).is_ok())
        else {
            continue;
        };
        let path = packs.join(format!("pack-{hash}.idx"));
        repo.check_managed_path(&path)?;
        set.extend(pack_index_names(&path)?);
    }
    Ok(set)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::git_write::{ObjectWriter, Scratch, TreeEdit};
    use kb_client::types::KbPath;

    #[test]
    fn staged_pack_encoder_handles_empty_large_and_duplicate_objects_and_promotes() {
        let root = std::env::temp_dir().join(format!(
            "kb-staged-pack-test-{}",
            crate::state::new_uuid_v4().unwrap()
        ));
        std::fs::create_dir_all(&root).unwrap();
        let store = crate::Store::open(&root.join("store")).unwrap();
        let made = store
            .create_kb(
                &store.owner(),
                crate::CreateKbRequest {
                    name: "PackTest".into(),
                    slug: "packtest".into(),
                    description: "Staged pack unit test".into(),
                    idempotency_key: "packtest-create-0001".into(),
                },
            )
            .unwrap();
        let guard = store.lock_write(std::slice::from_ref(&made.kb_id)).unwrap();
        let repo = GitRepo::for_kb(store.paths(), &made.kb_id).unwrap();
        let op = crate::state::new_uuid_v4().unwrap();
        let scratch = Scratch::new(store.paths(), &op).unwrap();
        let staged = repo.staged(&scratch.objects_dir().unwrap()).unwrap();
        let mut writer = ObjectWriter::new(&staged, &guard, scratch);
        // Empty pack round-trips through git index-pack --stdin.
        let empty_pack = encode_pack(&[]).unwrap();
        assert_eq!(empty_pack.len(), 32);
        staged.index_pack_bytes(empty_pack).unwrap();
        // Empty blob, exact stored-block boundaries (65535, 65536, 131070),
        // >65535-byte multi-block stored deflate blob, and a duplicate.
        let exact_one: Vec<u8> = (0..65_535u32).map(|i| (i % 241) as u8).collect();
        let exact_plus_one: Vec<u8> = (0..65_536u32).map(|i| (i % 239) as u8).collect();
        let exact_two: Vec<u8> = (0..131_070u32).map(|i| (i % 233) as u8).collect();
        let large: Vec<u8> = (0..70_000u32).map(|i| (i % 251) as u8).collect();
        let small = b"hello staged pack\n".as_slice();
        let shas = writer
            .write_pack(&[
                (PackObjectKind::Blob, b"".as_slice()),
                (PackObjectKind::Blob, large.as_slice()),
                (PackObjectKind::Blob, small),
                (PackObjectKind::Blob, small),
                (PackObjectKind::Blob, exact_one.as_slice()),
                (PackObjectKind::Blob, exact_plus_one.as_slice()),
                (PackObjectKind::Blob, exact_two.as_slice()),
            ])
            .unwrap();
        assert_eq!(shas.len(), 7);
        assert_eq!(shas[0], "e69de29bb2d1d6434b8b29ae775ad8c2e48c5391");
        assert_eq!(shas[2], shas[3]);
        // Build a tree referencing every distinct blob and promote it.
        let mut edit = TreeEdit::load(&repo, &made.commit_sha).unwrap();
        edit.put(&KbPath::parse("empty.md").unwrap(), shas[0].clone())
            .unwrap();
        edit.put(&KbPath::parse("large.md").unwrap(), shas[1].clone())
            .unwrap();
        edit.put(&KbPath::parse("sub/small.md").unwrap(), shas[2].clone())
            .unwrap();
        edit.put(&KbPath::parse("exact1.md").unwrap(), shas[4].clone())
            .unwrap();
        edit.put(&KbPath::parse("exact1p1.md").unwrap(), shas[5].clone())
            .unwrap();
        edit.put(&KbPath::parse("exact2.md").unwrap(), shas[6].clone())
            .unwrap();
        let root_tree = edit.write(&mut writer).unwrap();
        let commit = writer
            .commit(
                &root_tree,
                Some(&made.commit_sha),
                "pack test\n",
                1_700_000_000,
            )
            .unwrap();
        let loose = writer.promote(&commit, &[&made.commit_sha]).unwrap();
        assert!(loose.is_empty(), "promotion installs a durable pack");
        drop(writer);
        // Canonical repo must now serve every promoted blob byte-identically.
        let mut reader = repo.object_reader().unwrap();
        assert_eq!(
            reader
                .read(&shas[0], crate::git_read::ObjectKind::Blob, 1024)
                .unwrap(),
            b""
        );
        assert_eq!(
            reader
                .read(&shas[1], crate::git_read::ObjectKind::Blob, 100_000)
                .unwrap(),
            large
        );
        assert_eq!(
            reader
                .read(&shas[2], crate::git_read::ObjectKind::Blob, 1024)
                .unwrap(),
            small
        );
        assert_eq!(
            reader
                .read(&shas[4], crate::git_read::ObjectKind::Blob, 100_000)
                .unwrap(),
            exact_one
        );
        assert_eq!(
            reader
                .read(&shas[5], crate::git_read::ObjectKind::Blob, 100_000)
                .unwrap(),
            exact_plus_one
        );
        assert_eq!(
            reader
                .read(&shas[6], crate::git_read::ObjectKind::Blob, 200_000)
                .unwrap(),
            exact_two
        );
        drop(reader);
        drop(guard);
        drop(store);
        std::fs::remove_dir_all(root).unwrap();
    }
}
