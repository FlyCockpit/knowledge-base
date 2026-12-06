//! Random-access canonical frames. Every call owns the store fence, checks
//! actor + KB + exact expiry + live read, and verifies all sealed frames
//! intersecting the requested slice before returning any bytes.
use crate::{
    LocalPrincipal, Store, StoreError,
    bases::check_input,
    exports::{self, EXPORT_GRACE_MS, FRAME_BYTES},
};
use base64::{Engine, engine::general_purpose::STANDARD};
use kb_client::tools::{ExportComplete, TransferRead};
use kb_client::types::*;
use rusqlite::OptionalExtension;
use std::{
    fs::OpenOptions,
    io::{Read, Seek, SeekFrom},
};

/// Internal marker written to `export_artifacts.creator_download_key` when the
/// creator starts reading without an explicit `idempotency_key`. Shorter than
/// protocol `Key` (`min 16`), so no caller can supply it and a concurrent keyed
/// resumption attaches as its own alias instead of claiming the creator slot.
const KEYLESS_CREATOR_SENTINEL: &str = "keyless";

fn effective_creator_slot_key<'a>(
    idempotency_key: &'a str,
    creator_download_key: Option<&'a str>,
) -> &'a str {
    match creator_download_key {
        None | Some(KEYLESS_CREATOR_SENTINEL) => idempotency_key,
        Some(key) => key,
    }
}

struct ExportSlot<'a> {
    actor_key: &'a str,
    kb_id: &'a str,
    transfer_id: &'a str,
    request_json: &'a str,
    creator_download_key: Option<&'a str>,
    creator_acknowledged_ms: Option<i64>,
}

impl Store {
    fn attach_export_reader(
        &self,
        slot: &ExportSlot<'_>,
        reader_key: Option<&str>,
    ) -> Result<(), StoreError> {
        let Some(key) = reader_key else {
            if slot.creator_download_key.is_none() && slot.creator_acknowledged_ms.is_none() {
                self.conn.execute(
                    "UPDATE export_artifacts SET creator_download_key=?2 WHERE id=?1",
                    (slot.transfer_id, KEYLESS_CREATOR_SENTINEL),
                )?;
            }
            return Ok(());
        };
        let existing_alias: Option<String> = self
            .conn
            .query_row(
                "SELECT export_id FROM export_aliases WHERE actor_key=?1 AND kb_id=?2 AND idempotency_key=?3",
                (slot.actor_key, slot.kb_id, key),
                |r| r.get(0),
            )
            .optional()?;
        if let Some(export_id) = existing_alias {
            if export_id != slot.transfer_id {
                return Err(StoreError::IdempotencyMismatch);
            }
            return Ok(());
        }
        let other_creator: Option<String> = self
            .conn
            .query_row(
                "SELECT id FROM export_artifacts WHERE actor_key=?1 AND kb_id=?2 AND idempotency_key=?3 AND id<>?4",
                (slot.actor_key, slot.kb_id, key, slot.transfer_id),
                |r| r.get(0),
            )
            .optional()?;
        if other_creator.is_some() {
            return Err(StoreError::IdempotencyMismatch);
        }
        if slot.creator_download_key == Some(key) {
            return Ok(());
        }
        if slot.creator_download_key.is_none() && slot.creator_acknowledged_ms.is_none() {
            self.conn.execute(
                "UPDATE export_artifacts SET creator_download_key=?2 WHERE id=?1",
                (slot.transfer_id, key),
            )?;
            return Ok(());
        }
        self.conn.execute(
            "INSERT INTO export_aliases (actor_key,kb_id,idempotency_key,request_json,export_id) VALUES (?1,?2,?3,?4,?5)",
            (slot.actor_key, slot.kb_id, key, slot.request_json, slot.transfer_id),
        )?;
        Ok(())
    }

    pub fn transfer_read(
        &self,
        p: &LocalPrincipal,
        input: TransferReadInput,
    ) -> Result<TransferReadOutput, StoreError> {
        check_input::<TransferRead>(&input)?;
        let _guard = self.lock_write(std::slice::from_ref(&input.kb_id))?;
        self.authorize(p, &input.kb_id, Permission::Read)?;
        self.active_record(&input.kb_id)?;
        type TransferRow = (u64, String, String, Option<String>, Option<i64>);
        let row: Option<TransferRow> = self
            .conn
            .query_row(
                "SELECT size,content_hash,request_json,creator_download_key,creator_acknowledged_ms FROM export_artifacts WHERE id=?1 AND kb_id=?2 AND actor_key=?3 AND state='READY' AND expires_ms>?4",
                (
                    input.transfer_id.as_str(),
                    input.kb_id.as_str(),
                    p.actor_key(),
                    self.now_ms() as i64,
                ),
                |r| {
                    Ok((
                        crate::uploads::unsigned(r, 0)?,
                        r.get(1)?,
                        r.get(2)?,
                        r.get(3)?,
                        r.get(4)?,
                    ))
                },
            )
            .optional()?;
        let (size, hash, request_json, creator_download_key, creator_acknowledged_ms) =
            row.ok_or(StoreError::NotFound)?;
        let actor_key = p.actor_key();
        self.attach_export_reader(
            &ExportSlot {
                actor_key: &actor_key,
                kb_id: input.kb_id.as_str(),
                transfer_id: input.transfer_id.as_str(),
                request_json: &request_json,
                creator_download_key: creator_download_key.as_deref(),
                creator_acknowledged_ms,
            },
            input.idempotency_key.as_ref().map(IdempotencyKey::as_str),
        )?;
        if input.offset >= size {
            return Err(StoreError::InvalidArgument("transfer offset".into()));
        }
        let start = input.offset / FRAME_BYTES as u64 * FRAME_BYTES as u64;
        let end = (input.offset + input.max_bytes.unwrap_or(FRAME_BYTES as u64)).min(size);
        let limit = end.div_ceil(FRAME_BYTES as u64) * FRAME_BYTES as u64;
        let bytes = (|| {
            let path = exports::artifact_path(&self.paths, input.transfer_id.as_str())?;
            let mut file = crate::paths::open_no_follow(&path, OpenOptions::new().read(true))?;
            if file.metadata().map_err(StoreError::Io)?.len() != size {
                return Err(exports::unavailable());
            }
            file.seek(SeekFrom::Start(start)).map_err(StoreError::Io)?;
            let mut buffer = vec![0; (limit.min(size) - start) as usize];
            file.read_exact(&mut buffer).map_err(StoreError::Io)?;
            for (n, frame) in buffer.chunks(FRAME_BYTES).enumerate() {
                let expected: Option<String> = self
                    .conn
                    .query_row(
                        "SELECT hash FROM export_frames WHERE export_id=?1 AND frame=?2",
                        (
                            input.transfer_id.as_str(),
                            (start / FRAME_BYTES as u64) as i64 + n as i64,
                        ),
                        |r| r.get(0),
                    )
                    .optional()?;
                let actual =
                    exports::digest_hash(ring::digest::digest(&ring::digest::SHA256, frame));
                if expected.as_deref() != Some(actual.as_str()) {
                    return Err(exports::unavailable());
                }
            }
            Ok(buffer[(input.offset - start) as usize..(end - start) as usize].to_vec())
        })();
        let bytes = match bytes {
            Ok(b) => b,
            Err(_) => {
                exports::abort(
                    &self.conn,
                    input.transfer_id.as_str(),
                    kb_client::ErrorCode::StorageUnavailable,
                )?;
                exports::sweep(&self.conn, &self.paths, self.now_ms(), false)?;
                return Err(exports::unavailable());
            }
        };
        self.authorize(p, &input.kb_id, Permission::Read)?;
        let now = self.now_ms();
        if self.conn.execute(
            "UPDATE export_artifacts SET offset=max(offset,?2) WHERE id=?1 AND state='READY' AND expires_ms>?3",
            (input.transfer_id.as_str(), end as i64, now as i64),
        )? != 1
        {
            return Err(StoreError::NotFound);
        }
        if end == size {
            self.conn.execute(
                "UPDATE export_artifacts SET completed_ms=?2,expires_ms=?3 WHERE id=?1 AND state='READY' AND completed_ms IS NULL AND expires_ms>?2",
                (
                    input.transfer_id.as_str(),
                    now as i64,
                    (now + EXPORT_GRACE_MS) as i64,
                ),
            )?;
        }
        Ok(TransferReadOutput {
            transfer_id: input.transfer_id,
            offset: input.offset,
            next_offset: end,
            bytes_base64: STANDARD.encode(bytes),
            eof: end == size,
            content_hash: ContentHash::parse(&hash).map_err(|_| exports::unavailable())?,
        })
    }

    /// EOF acknowledgement, or cancellation before EOF. Idempotent for each
    /// attached reader; shared READY artifacts stay alive until every attached
    /// downloader acknowledges (or expiry passes). No source CAS/history GC.
    pub fn export_complete(
        &self,
        p: &LocalPrincipal,
        input: ExportCompleteInput,
    ) -> Result<ExportCompleteOutput, StoreError> {
        check_input::<ExportComplete>(&input)?;
        let _guard = self.lock_write(std::slice::from_ref(&input.kb_id))?;
        self.authorize(p, &input.kb_id, Permission::Read)?;
        self.active_record(&input.kb_id)?;
        type CompleteRow = (String, String, Option<String>);
        let row: Option<CompleteRow> = self
            .conn
            .query_row(
                "SELECT state,idempotency_key,creator_download_key FROM export_artifacts WHERE id=?1 AND kb_id=?2 AND actor_key=?3",
                (
                    input.transfer_id.as_str(),
                    input.kb_id.as_str(),
                    p.actor_key(),
                ),
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .optional()?;
        let (state, idempotency_key, creator_download_key) = row.ok_or(StoreError::NotFound)?;
        if state == "WRITING" {
            return Err(StoreError::Conflict("export is not ready".into()));
        }
        if state == "READY" {
            let now = self.now_ms() as i64;
            let creator_slot_key =
                effective_creator_slot_key(&idempotency_key, creator_download_key.as_deref());
            match input.idempotency_key.as_ref().map(IdempotencyKey::as_str) {
                Some(key) => {
                    // Prefer an existing alias row first so a keyed reader that
                    // attached with the prepare key after a keyless read started
                    // acknowledges its own alias instead of the creator slot.
                    let alias_matched = self.conn.execute(
                        "UPDATE export_aliases SET acknowledged_ms=COALESCE(acknowledged_ms,?5) WHERE export_id=?1 AND actor_key=?2 AND kb_id=?3 AND idempotency_key=?4",
                        (
                            input.transfer_id.as_str(),
                            p.actor_key(),
                            input.kb_id.as_str(),
                            key,
                            now,
                        ),
                    )?;
                    if alias_matched == 0 && key == creator_slot_key {
                        self.conn.execute(
                            "UPDATE export_artifacts SET creator_acknowledged_ms=COALESCE(creator_acknowledged_ms,?2) WHERE id=?1",
                            (input.transfer_id.as_str(), now),
                        )?;
                    }
                }
                None => {
                    self.conn.execute(
                        "UPDATE export_artifacts SET creator_acknowledged_ms=COALESCE(creator_acknowledged_ms,?2) WHERE id=?1",
                        (input.transfer_id.as_str(), now),
                    )?;
                }
            }
            let remaining: i64 = self.conn.query_row(
                "SELECT (creator_acknowledged_ms IS NULL) OR EXISTS(SELECT 1 FROM export_aliases WHERE export_id=?1 AND acknowledged_ms IS NULL) FROM export_artifacts WHERE id=?1",
                [input.transfer_id.as_str()],
                |r| r.get(0),
            )?;
            if remaining != 0 {
                return Ok(ExportCompleteOutput {
                    transfer_id: input.transfer_id,
                    released: True,
                });
            }
            self.conn.execute(
                "UPDATE export_artifacts SET state=CASE WHEN completed_ms IS NULL THEN 'ABORTED' ELSE 'DOWNLOADED' END,failure_code='CANCELLED' WHERE id=?1 AND state='READY'",
                [input.transfer_id.as_str()],
            )?;
        }
        exports::sweep(&self.conn, &self.paths, self.now_ms(), false)?;
        Ok(ExportCompleteOutput {
            transfer_id: input.transfer_id,
            released: True,
        })
    }
}
