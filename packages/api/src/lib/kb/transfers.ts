import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import type { Prisma } from "@knowledge-base/db/client";
import { type AuthorizedFrame, authorizedFrameStream } from "./authorized-stream";
import { authorizeDocumentRead } from "./documents-read";
import { KbDomainError } from "./errors";
import {
  EXPORT_LIMITS,
  type ExportActor,
  exportAuthority,
  fileIdentity,
  reclaimExports,
  trackExportDownload,
  withExportFile,
} from "./exports";
import type { LockQuery } from "./lock";
import { sqlAuthorityStore } from "./permissions";
import { actorKeyFor } from "./principal";
import { kbReadToolSchemas } from "./protocol/reads";
import type { KbRuntimeConfig } from "./runtime";

const notFound = () => new KbDomainError("NOT_FOUND", "Transfer not found");
type TransferInput = {
  kbId: string;
  transferId: string;
  offset: number;
  maxBytes?: number;
  idempotencyKey?: string;
};

/**
 * Admission never loads `frameHashes`: that array grows with the artifact
 * (one hash per 192 KiB frame), and loading it on every frame made each read
 * O(artifact size) and churned the heap. A read fetches only its own slice.
 */
const admissionSelect = {
  id: true,
  kbId: true,
  actorKey: true,
  idempotencyKey: true,
  creatorDownloadKey: true,
  state: true,
  expiresAt: true,
  size: true,
  contentHash: true,
  fileIdentity: true,
} satisfies Prisma.ExportArtifactSelect;

async function admitted(runtime: KbRuntimeConfig, actor: ExportActor, kbId: string, id: string) {
  await authorizeDocumentRead(exportAuthority(runtime, actor, kbId));
  const row = await runtime.prisma.exportArtifact.findUnique({
    where: { id },
    select: admissionSelect,
  });
  if (
    !row ||
    row.kbId !== kbId ||
    row.actorKey !== actorKeyFor(actor.principal) ||
    row.state !== "READY" ||
    row.expiresAt.getTime() <= Date.now()
  )
    throw notFound();
  if (row.size === null || row.contentHash === null || row.fileIdentity === null) throw notFound();
  return { ...row, size: row.size, contentHash: row.contentHash, fileIdentity: row.fileIdentity };
}

/**
 * The frame carrying EOF starts the grace window, once: the artifact
 * stays READY (slot held, frames readable, so a lost last reply is retryable)
 * and its expiry becomes EOF-time + `graceMs`. It is never deleted here; the
 * client's acknowledgement (`completeExport`) or the expiry sweep releases it.
 * Fenced on READY and unexpired; CASE preserves an existing grace on retries.
 */
async function startDownloadGrace(query: LockQuery, id: string): Promise<void> {
  const { rowCount: changed } = await query(
    `UPDATE "export_artifact" SET "downloadCompletedAt"=COALESCE("downloadCompletedAt",now()), "expiresAt"=CASE WHEN "downloadCompletedAt" IS NULL THEN now() + ($2::int * interval '1 millisecond') ELSE "expiresAt" END WHERE id=$1::uuid AND state='READY' AND "expiresAt">now()`,
    [id, EXPORT_LIMITS.graceMs],
  );
  if (changed !== 1) throw notFound();
}

/**
 * Internal marker written to `export_artifact.creatorDownloadKey` when the
 * creator begins reading without an explicit `idempotencyKey`. Shorter than
 * `keySchema` (`min(16)`), so no caller can ever supply it as a reader key,
 * and non-null so a concurrent keyed `--transfer` resumption attaches as its
 * own alias instead of claiming the active keyless creator's slot.
 */
const KEYLESS_CREATOR_SENTINEL = "keyless";

function effectiveCreatorSlotKey(row: {
  idempotencyKey: string;
  creatorDownloadKey: string | null;
}): string {
  return row.creatorDownloadKey === null || row.creatorDownloadKey === KEYLESS_CREATOR_SENTINEL
    ? row.idempotencyKey
    : row.creatorDownloadKey;
}

/**
 * A failed read owns only unfinished artifacts where the failing reader is the
 * sole remaining unacknowledged owner; a sibling's delivered EOF or any other
 * unacknowledged downloader keeps the artifact alive (even if the failing
 * reader already acknowledged). Serialized on the artifact row (`FOR UPDATE`)
 * inside a direct Prisma transaction so concurrently committing attachments are
 * never missed and cleanup still completes on MCP aborts and during server
 * shutdown after write admission closes.
 */
async function discardUnfinishedExport(runtime: KbRuntimeConfig, id: string, readerKey?: string) {
  const aborted = await runtime.prisma.$transaction(async (tx) => {
    const [row] = await tx.$queryRawUnsafe<
      {
        id: string;
        state: string;
        downloadCompletedAt: Date | null;
        idempotencyKey: string;
        creatorDownloadKey: string | null;
        creatorAcknowledgedAt: Date | null;
      }[]
    >(
      `SELECT id, state, "downloadCompletedAt", "idempotencyKey", "creatorDownloadKey", "creatorAcknowledgedAt" FROM "export_artifact" WHERE id=$1::uuid FOR UPDATE`,
      id,
    );
    if (row?.state !== "READY" || row.downloadCompletedAt !== null) return false;
    const creatorSlotKey = effectiveCreatorSlotKey(row);
    const aliasRow =
      readerKey !== undefined
        ? (
            await tx.$queryRawUnsafe<{ acknowledgedAt: Date | null }[]>(
              `SELECT "acknowledgedAt" FROM "export_request_key" WHERE "exportId"=$1::uuid AND "idempotencyKey"=$2 LIMIT 1`,
              row.id,
              readerKey,
            )
          )[0]
        : undefined;
    if (aliasRow) {
      if (row.creatorAcknowledgedAt === null || aliasRow.acknowledgedAt !== null) return false;
      const [others] = await tx.$queryRawUnsafe<{ count: number }[]>(
        `SELECT count(*)::int AS count FROM "export_request_key" WHERE "exportId"=$1::uuid AND "acknowledgedAt" IS NULL AND "idempotencyKey"<>$2`,
        row.id,
        readerKey,
      );
      if ((others?.count ?? 0) > 0) return false;
    } else if (readerKey === undefined || readerKey === creatorSlotKey) {
      if (row.creatorAcknowledgedAt !== null) return false;
      const [aliases] = await tx.$queryRawUnsafe<{ count: number }[]>(
        `SELECT count(*)::int AS count FROM "export_request_key" WHERE "exportId"=$1::uuid AND "acknowledgedAt" IS NULL`,
        row.id,
      );
      if ((aliases?.count ?? 0) > 0) return false;
    } else {
      // Unknown reader key: never abort an artifact it does not own.
      return false;
    }
    const { count } = await tx.exportArtifact.updateMany({
      where: { id: row.id, state: "READY", downloadCompletedAt: null },
      data: { state: "ABORTED" },
    });
    return count === 1;
  });
  if (aborted) await reclaimExports(runtime);
}

/**
 * Registers an independent downloader key (such as a second browser tab
 * resuming a READY export via `latest`) so another downloader's completion
 * does not delete the artifact before this reader acknowledges.
 */
async function attachExportReader(
  runtime: KbRuntimeConfig,
  actor: ExportActor,
  kbId: string,
  transferId: string,
  readerKey: string,
): Promise<void> {
  const actorKey = actorKeyFor(actor.principal);
  await runtime.coordinator.run({
    opId: randomUUID(),
    kind: "authority",
    run: ({ lease }) =>
      lease.transaction(async (query) => {
        await authorizeDocumentRead({
          ...exportAuthority(runtime, actor, kbId),
          store: sqlAuthorityStore(query),
          query,
        });
        const {
          rows: [row],
        } = await query<{
          id: string;
          kbId: string;
          actorKey: string;
          state: string;
          expiresAt: Date;
          idempotencyKey: string;
          requestHash: string;
          creatorDownloadKey: string | null;
          creatorAcknowledgedAt: Date | null;
        }>(
          `SELECT id, "kbId", "actorKey", state, "expiresAt", "idempotencyKey", "requestHash", "creatorDownloadKey", "creatorAcknowledgedAt" FROM "export_artifact" WHERE id=$1::uuid FOR UPDATE`,
          [transferId],
        );
        if (
          !row ||
          row.kbId !== kbId ||
          row.actorKey !== actorKey ||
          row.state !== "READY" ||
          new Date(row.expiresAt).getTime() <= Date.now()
        )
          throw notFound();
        if (readerKey === KEYLESS_CREATOR_SENTINEL) {
          if (row.creatorDownloadKey === null && row.creatorAcknowledgedAt === null) {
            await query(`UPDATE "export_artifact" SET "creatorDownloadKey"=$2 WHERE id=$1::uuid`, [
              row.id,
              KEYLESS_CREATOR_SENTINEL,
            ]);
          }
          return;
        }
        // Check existing alias attachment first so a second prepare-attached
        // downloader never steals the creator's slot if it reads first.
        const {
          rows: [existing],
        } = await query<{ exportId: string }>(
          `SELECT "exportId" FROM "export_request_key" WHERE "actorKey"=$1 AND "kbId"=$2 AND "idempotencyKey"=$3 LIMIT 1`,
          [actorKey, kbId, readerKey],
        );
        if (existing) {
          if (existing.exportId !== row.id)
            throw new KbDomainError("IDEMPOTENCY_MISMATCH", "Idempotency mismatch");
          return;
        }
        const {
          rows: [otherCreator],
        } = await query<{ id: string }>(
          `SELECT id FROM "export_artifact" WHERE "actorKey"=$1 AND "kbId"=$2 AND "idempotencyKey"=$3 AND id<>$4::uuid LIMIT 1`,
          [actorKey, kbId, readerKey, row.id],
        );
        if (otherCreator) throw new KbDomainError("IDEMPOTENCY_MISMATCH", "Idempotency mismatch");
        if (row.creatorDownloadKey === readerKey) return;
        if (row.creatorDownloadKey === null && row.creatorAcknowledgedAt === null) {
          // Claim the creator's download slot (covers both the creator itself
          // and a single reopened-tab / `--transfer` resumption after the
          // preparing client closed without starting a keyless download).
          await query(`UPDATE "export_artifact" SET "creatorDownloadKey"=$2 WHERE id=$1::uuid`, [
            row.id,
            readerKey,
          ]);
          return;
        }
        await query(
          `INSERT INTO "export_request_key" (id, "actorKey", "kbId", "idempotencyKey", "requestHash", "exportId", "createdAt") VALUES ($1::uuid,$2,$3,$4,$5,$6::uuid,now())`,
          [randomUUID(), actorKey, kbId, readerKey, row.requestHash, row.id],
        );
      }),
  });
}

/** Random-access frames allow identical retries until the export is released; persisted offset is the high-water mark only.
 * EOF is attached to the final nonempty frame (offset==size is outside the artifact). */
export async function readTransfer(
  runtime: KbRuntimeConfig,
  actor: ExportActor,
  raw: TransferInput,
  delivery?: {
    signal?: AbortSignal;
    /** Cancellation-independent process runtime used for failed-read cleanup. */
    cleanupRuntime?: KbRuntimeConfig;
    emit?: (frame: AuthorizedFrame) => void;
    finalize?: (
      frame: AuthorizedFrame & { transferId: string; offset: number; contentHash: string },
    ) => Promise<void>;
  },
) {
  const input = kbReadToolSchemas.knowledge_transfer_read.input.parse(raw);
  const row = await admitted(runtime, actor, input.kbId, input.transferId);
  if (input.idempotencyKey && row.creatorDownloadKey !== input.idempotencyKey) {
    const existing = await runtime.prisma.exportRequestKey.findUnique({
      where: {
        actorKey_kbId_idempotencyKey: {
          actorKey: row.actorKey,
          kbId: input.kbId,
          idempotencyKey: input.idempotencyKey,
        },
      },
      select: { exportId: true },
    });
    if (!existing || existing.exportId !== row.id) {
      await attachExportReader(runtime, actor, input.kbId, input.transferId, input.idempotencyKey);
    }
  } else if (!input.idempotencyKey && row.creatorDownloadKey === null) {
    // Record keyless creator activity so a concurrent keyed resumption attaches
    // as its own alias rather than sharing the creator slot.
    await attachExportReader(
      runtime,
      actor,
      input.kbId,
      input.transferId,
      KEYLESS_CREATOR_SENTINEL,
    );
  }
  if (input.offset >= row.size)
    throw new KbDomainError("INVALID_ARGUMENT", "Invalid transfer offset");
  const start = Math.floor(input.offset / 196608) * 196608;
  const end = Math.min(input.offset + (input.maxBytes ?? 196608), row.size);
  const length = Math.min(Math.ceil(end / 196608) * 196608, row.size) - start;
  // Postgres arrays are 1-based; the slice is exactly this read's sealed frames.
  const [slice] = await runtime.prisma.$queryRawUnsafe<{ hashes: string[] | null }[]>(
    `SELECT "frameHashes"[$2::int:$3::int] AS hashes FROM "export_artifact" WHERE id=$1::uuid`,
    row.id,
    start / 196608 + 1,
    Math.ceil((start + length) / 196608),
  );
  const frameHashes = slice?.hashes ?? [];
  const bytes = await withExportFile(runtime.assetsDir, row.id, async (path) => {
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const check = async () => {
        const stat = await file.stat({ bigint: true });
        if (!stat.isFile() || stat.nlink !== 1n || fileIdentity(stat) !== row.fileIdentity)
          throw new KbDomainError("STORAGE_UNAVAILABLE", "Export unavailable");
      };
      await check();
      if (frameHashes.length !== Math.ceil(length / 196608))
        throw new KbDomainError("STORAGE_UNAVAILABLE", "Export unavailable");
      const buffer = Buffer.alloc(length);
      let at = 0;
      while (at < buffer.length) {
        const { bytesRead } = await file.read(buffer, at, buffer.length - at, start + at);
        if (!bytesRead) throw new KbDomainError("STORAGE_UNAVAILABLE", "Export unavailable");
        at += bytesRead;
      }
      await check();
      for (let at = 0; at < buffer.length; at += 196608) {
        const digest = createHash("sha256")
          .update(buffer.subarray(at, at + 196608))
          .digest("hex");
        if (digest !== frameHashes[at / 196608])
          throw new KbDomainError("STORAGE_UNAVAILABLE", "Export unavailable");
      }
      return buffer.subarray(input.offset - start, end - start);
    } finally {
      await file.close();
    }
  }).catch(async () => {
    await runtime.prisma.exportArtifact.updateMany({
      where: { id: row.id, state: "READY" },
      data: { state: "ABORTED" },
    });
    await reclaimExports(runtime);
    throw new KbDomainError("STORAGE_UNAVAILABLE", "Export unavailable");
  });
  const nextOffset = input.offset + bytes.length;
  // State/expiry predicate also fences a concurrent cancel. Reads never update expiresAt.
  const changed = await runtime.prisma.$executeRawUnsafe(
    `UPDATE "export_artifact" SET "offset"=GREATEST("offset",$2::int) WHERE id=$1::uuid AND state='READY' AND "expiresAt">now()`,
    row.id,
    nextOffset,
  );
  if (changed !== 1) throw notFound();
  const frame = {
    transferId: row.id,
    offset: input.offset,
    nextOffset,
    bytesBase64: bytes.toString("base64"),
    eof: nextOffset === row.size,
    contentHash: row.contentHash,
  };
  if (frame.eof) {
    // Lock order: authority -> artifact row, held through final transport checks
    // and synchronous ZIP emission. The lease also rebinds PAT/OAuth verification
    // to this SQL connection; no nested authority acquisition can deadlock cleanup.
    // Use try/await/catch (not `.catch()`) so a synchronous AbortError from
    // `requestRuntime.coordinator.run()` still runs cancellation-independent cleanup.
    try {
      return await runtime.coordinator.run({
        opId: randomUUID(),
        kind: "authority",
        run: ({ lease }) =>
          lease.transaction(async (query) => {
            delivery?.signal?.throwIfAborted();
            await startDownloadGrace(query, row.id);
            await authorizeDocumentRead({
              ...exportAuthority(runtime, actor, input.kbId),
              store: sqlAuthorityStore(query),
              query,
            });
            await delivery?.finalize?.(frame);
            delivery?.signal?.throwIfAborted();
            delivery?.emit?.(frame);
            return frame;
          }),
      });
    } catch (error: unknown) {
      await discardUnfinishedExport(
        delivery?.cleanupRuntime ?? runtime,
        row.id,
        input.idempotencyKey,
      );
      throw error;
    }
  }
  const final = await admitted(runtime, actor, input.kbId, row.id);
  await authorizeDocumentRead(exportAuthority(runtime, actor, input.kbId));
  if (final.expiresAt.getTime() <= Date.now()) throw notFound();
  await delivery?.finalize?.(frame);
  delivery?.signal?.throwIfAborted();
  delivery?.emit?.(frame);
  return frame;
}

export async function downloadExport(
  runtime: KbRuntimeConfig,
  actor: ExportActor,
  input: {
    kbId: string;
    transferId: string;
    signal: AbortSignal;
    readerKey?: string;
    isShuttingDown?: () => boolean;
  },
) {
  if (input.isShuttingDown?.()) throw new DOMException("Transfer closed", "AbortError");
  const abort = new AbortController();
  const settled = Promise.withResolvers<void>();
  // Register before admission's first await: shutdown also owns downloads still
  // waiting for authority/row I/O, rather than only already-created response bodies.
  trackExportDownload({
    done: settled.promise,
    stop() {
      abort.abort();
      return settled.promise;
    },
  });
  try {
    if (input.readerKey) {
      await attachExportReader(runtime, actor, input.kbId, input.transferId, input.readerKey);
    } else {
      await attachExportReader(
        runtime,
        actor,
        input.kbId,
        input.transferId,
        KEYLESS_CREATOR_SENTINEL,
      );
    }
    const row = await admitted(runtime, actor, input.kbId, input.transferId);
    const download = authorizedFrameStream({
      signal: AbortSignal.any([input.signal, abort.signal]),
      isShuttingDown: input.isShuttingDown,
      read: (offset, deliver) =>
        readTransfer(
          runtime,
          actor,
          {
            kbId: input.kbId,
            transferId: input.transferId,
            offset,
            ...(input.readerKey ? { idempotencyKey: input.readerKey } : {}),
          },
          { emit: deliver, signal: AbortSignal.any([input.signal, abort.signal]) },
        ),
      async discard() {
        await discardUnfinishedExport(runtime, row.id, input.readerKey);
      },
    });
    void download.done.then(settled.resolve, settled.reject);
    return { body: download.body, size: row.size };
  } catch (error) {
    settled.resolve();
    throw error;
  }
}

/**
 * The client's "download complete" acknowledgement. Only the actor
 * that prepared the export (same actor key, same KB, still authorized to read
 * it) can acknowledge; anyone else gets NOT_FOUND and nothing changes. When
 * several parallel downloaders share the job, each attachment is acknowledged
 * once by its `idempotencyKey` (so retries never consume a sibling's
 * attachment), keeping the READY artifact alive until every attached downloader
 * acknowledges (or its expiry passes). On the final acknowledgement, a READY
 * artifact ends DOWNLOADED when its last frame was served, else ABORTED (the
 * client gave up); either way the slot is released and the file deleted before
 * this returns. Acknowledging an already released export is an idempotent
 * success; a still-writing one is a CONFLICT.
 */
export async function completeExport(
  runtime: KbRuntimeConfig,
  actor: ExportActor,
  raw: { kbId: string; transferId: string; idempotencyKey?: string },
) {
  const input = kbReadToolSchemas.knowledge_export_complete.input.parse(raw);
  const actorKey = actorKeyFor(actor.principal);
  // Lock order: authority -> artifact row. All identity/share/credential writers
  // use this authority key; reclamation happens only after the terminal commit.
  const outcome = await runtime.coordinator.run({
    opId: randomUUID(),
    kind: "authority",
    run: ({ lease }) =>
      lease.transaction(async (query) => {
        await authorizeDocumentRead({
          ...exportAuthority(runtime, actor, input.kbId),
          store: sqlAuthorityStore(query),
          query,
        });
        const {
          rows: [row],
        } = await query<{
          id: string;
          kbId: string;
          actorKey: string;
          state: string;
          idempotencyKey: string;
          creatorDownloadKey: string | null;
          creatorAcknowledgedAt: Date | null;
        }>(
          `SELECT id, "kbId", "actorKey", state, "idempotencyKey", "creatorDownloadKey", "creatorAcknowledgedAt" FROM "export_artifact" WHERE id=$1::uuid FOR UPDATE`,
          [input.transferId],
        );
        if (!row || row.kbId !== input.kbId || row.actorKey !== actorKey) throw notFound();
        if (row.state === "PENDING" || row.state === "WRITING")
          throw new KbDomainError("CONFLICT", "Export is not ready");
        if (row.state !== "READY") return { id: row.id, reclaim: true };
        const creatorSlotKey = effectiveCreatorSlotKey(row);
        if (input.idempotencyKey) {
          // Prefer an existing alias row first: if the creator started reading
          // keylessly (`creatorDownloadKey = 'keyless'`) and a keyed reader
          // later attached under `row.idempotencyKey`, that key owns the alias
          // rather than the keyless creator's slot.
          const { rowCount: aliasMatched } = await query(
            `UPDATE "export_request_key" SET "acknowledgedAt"=COALESCE("acknowledgedAt",now()) WHERE "exportId"=$1::uuid AND "actorKey"=$2 AND "kbId"=$3 AND "idempotencyKey"=$4`,
            [row.id, actorKey, input.kbId, input.idempotencyKey],
          );
          if ((aliasMatched ?? 0) === 0 && input.idempotencyKey === creatorSlotKey) {
            await query(
              `UPDATE "export_artifact" SET "creatorAcknowledgedAt"=COALESCE("creatorAcknowledgedAt",now()) WHERE id=$1::uuid`,
              [row.id],
            );
          }
        } else {
          // Keyless completion is conservative and idempotent: it acknowledges
          // only the creator slot, never consuming another reader's alias.
          await query(
            `UPDATE "export_artifact" SET "creatorAcknowledgedAt"=COALESCE("creatorAcknowledgedAt",now()) WHERE id=$1::uuid`,
            [row.id],
          );
        }
        const {
          rows: [status],
        } = await query<{ remaining: boolean }>(
          `SELECT ("creatorAcknowledgedAt" IS NULL) OR EXISTS (SELECT 1 FROM "export_request_key" WHERE "exportId"=$1::uuid AND "acknowledgedAt" IS NULL) AS remaining FROM "export_artifact" WHERE id=$1::uuid`,
          [row.id],
        );
        if (status?.remaining) return { id: row.id, reclaim: false };
        await query(
          `UPDATE "export_artifact" SET state=CASE WHEN "downloadCompletedAt" IS NOT NULL THEN 'DOWNLOADED'::"ExportArtifactState" ELSE 'ABORTED'::"ExportArtifactState" END WHERE id=$1::uuid AND state='READY'`,
          [row.id],
        );
        return { id: row.id, reclaim: true };
      }),
  });
  if (outcome.reclaim) await reclaimExports(runtime);
  return { transferId: outcome.id, released: true as const };
}
