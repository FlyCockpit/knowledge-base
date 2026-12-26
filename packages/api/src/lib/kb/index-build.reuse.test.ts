import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { convertSource } from "./converter";
import { embeddingFingerprint } from "./fingerprint";
import type { HybridIndexBuildSnapshot } from "./generations";
import { kbBareRepoPath } from "./git-read";
import { buildAttempt } from "./index-build";
import {
  generationFilePath,
  INDEX_QUANTIZATIONS,
  type IndexQuantization,
  renderIndexDdl,
} from "./index-file/format";
import {
  closeIndexHandle,
  indexFileNeedsFormatUpgrade,
  openIndexReadOnly,
} from "./index-file/reader";
import { loadSqlite } from "./index-file/sqlite";
import {
  buildLegacyFormat1Index,
  readStoredVector,
  TEST_KB_ID,
  testVector,
} from "./index-file/testing";
import type { LockQuery } from "./lock";

vi.mock("@knowledge-base/db", async () => ({
  default: (await import("vitest-mock-extended")).mockDeep(),
}));
vi.mock("@knowledge-base/queue", () => ({}));
vi.mock("./authority-lock", () => ({
  runLockedOperation: async ({ run }: { run: (lease: unknown) => Promise<unknown> }) =>
    run({
      transaction: async (fn: (q: LockQuery) => Promise<unknown>) =>
        fn((async () => ({ rows: [], rowCount: 1 })) as LockQuery),
    }),
}));
vi.mock("./generations", async (actual) => {
  const mod = await actual<typeof import("./generations")>();
  return {
    ...mod,
    activateIndexBuild: vi.fn(async () => ({ activated: true })),
  };
});
vi.mock("./quota", () => ({
  reserveQuota: vi.fn(async () => ({ reservationIds: ["res-1"] })),
  releaseQuota: vi.fn(async () => {}),
  statfsDiskMeter: vi.fn(),
}));

const dirs: string[] = [];
const tempDir = () => {
  const dir = mkdtempSync(join(tmpdir(), "kb-index-build-reuse-"));
  dirs.push(dir);
  return dir;
};
afterEach(() => {
  vi.clearAllMocks();
  for (const dir of dirs.splice(0)) {
    try {
      chmodSync(dir, 0o700);
    } catch {
      /* gone */
    }
    rmSync(dir, { recursive: true, force: true });
  }
});

/** Creates a real bare Git repository at `kbBareRepoPath(reposDir, kbId)` with one commit. */
function createBareRepo(
  reposDir: string,
  kbId: string,
  files: Record<string, string>,
): { commitSha: string; commitTimestamp: string } {
  const work = tempDir();
  const bare = kbBareRepoPath(reposDir, kbId);
  mkdirSync(dirname(bare), { recursive: true });
  const git = (cwd: string, args: string[]) =>
    execFileSync("git", args, {
      cwd,
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: "Test",
        GIT_AUTHOR_EMAIL: "test@example.invalid",
        GIT_COMMITTER_NAME: "Test",
        GIT_COMMITTER_EMAIL: "test@example.invalid",
        GIT_AUTHOR_DATE: "2026-01-15T12:00:00Z",
        GIT_COMMITTER_DATE: "2026-01-15T12:00:00Z",
      },
      encoding: "utf8",
    }).trim();
  git(work, ["init", "-b", "main"]);
  for (const [relPath, content] of Object.entries({
    ".assets/manifest.json": '{"version":1,"entries":[]}',
    ...files,
  })) {
    const abs = join(work, relPath);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content, "utf8");
  }
  git(work, ["add", "."]);
  git(work, ["commit", "-m", "initial"]);
  const commitSha = git(work, ["rev-parse", "HEAD"]);
  const commitTimestamp = new Date(
    git(work, ["show", "-s", "--format=%cI", commitSha]),
  ).toISOString();
  execFileSync("git", ["clone", "--bare", work, bare], { stdio: "pipe" });
  return { commitSha, commitTimestamp };
}

function makeBuildLedger(activeSource: {
  id: string;
  commitSha: string;
  documentCount: number;
  chunkCount: number;
  providerId: string;
  dimensions: number;
  fingerprint: string;
}) {
  let documentCount = 0;
  let chunkCount = 0;
  const query = vi.fn(async (sql: string, values: unknown[] = []) => {
    if (sql.includes('SELECT "quotaReservationIds" AS ids FROM index_generation')) {
      return { rows: [{ ids: [] }], rowCount: 1 };
    }
    if (sql.includes('SELECT "indexChunkLimit" FROM knowledge_base')) {
      return { rows: [{ indexChunkLimit: null }], rowCount: 1 };
    }
    if (sql.includes("FROM app_setting")) {
      return { rows: [], rowCount: 0 };
    }
    if (sql.includes('FROM "user" u')) {
      return {
        rows: [
          {
            banned: false,
            banExpires: null,
            twoFactorEnabled: true,
            role: "user",
            createdAt: new Date("2026-01-01T00:00:00Z"),
            twoFactorGraceStartedAt: null,
            forcePublic: null,
            forceInternal: null,
          },
        ],
        rowCount: 1,
      };
    }
    if (sql.includes("FROM embedding_provider p")) {
      return {
        rows: [
          {
            providerId: activeSource.providerId,
            revision: 1,
            ownerId: "owner-1",
            dimensions: activeSource.dimensions,
            fingerprint: activeSource.fingerprint,
            modelIdentity: null,
            name: "Test Provider",
            kind: "OPENAI_COMPAT",
            model: "test-embed",
            endpointUrl: "https://example.invalid/embeddings",
            currentContextTokens: null,
            currentKvKeyType: null,
            currentKvValueType: null,
          },
        ],
        rowCount: 1,
      };
    }
    if (sql.includes('UPDATE index_generation SET "documentCount"=')) {
      documentCount = Number(values[1]);
      chunkCount = Number(values[2]);
      return { rows: [], rowCount: 1 };
    }
    if (sql.includes('FROM index_generation g JOIN knowledge_base k ON k.id=g."kbId"')) {
      if (sql.includes('g.id=k."activeGenerationId"')) {
        return {
          rows: [
            {
              id: activeSource.id,
              epoch: "1",
              commitSha: activeSource.commitSha,
              chunkCount: activeSource.chunkCount,
              documentCount: activeSource.documentCount,
            },
          ],
          rowCount: 1,
        };
      }
      return { rows: [], rowCount: 0 };
    }
    if (sql.includes('SELECT "documentCount","chunkCount","quotaReservationIds" AS ids')) {
      return { rows: [{ documentCount, chunkCount, ids: ["res-1"] }], rowCount: 1 };
    }
    return { rows: [], rowCount: 1 };
  });
  const fenced = async <T>(run: (q: LockQuery) => Promise<T>): Promise<T> =>
    run(query as LockQuery);
  return { fenced, query };
}

describe("production buildAttempt vector reuse across format 1 -> format 2 upgrade", () => {
  it.each(INDEX_QUANTIZATIONS)(
    "reuses exact sentinel vectors and int8_scale from a real format 1 %s file with zero embedder calls",
    async (quantization: IndexQuantization) => {
      const root = tempDir();
      const reposDir = join(root, "repos");
      const indexDir = join(root, "index");
      const providerId = "p".repeat(24);
      const dimensions = 8;
      const fingerprint = embeddingFingerprint({
        endpointUrl: "https://example.invalid/embeddings",
        model: "test-embed",
        dimensions,
      });
      const legacyGenId = "legacyv1genlegacyv1gen01";
      const upgradedGenId = "upgradedv2genupgraded002";
      const sentinelScale = 0.421337;

      const files = {
        "guides/repeat.md": "# Repeating edits\n\nRepeating edits body one for format upgrade.\n",
        "notes/plain.md": "Unrelated body text for format two vector reuse.\n",
      };
      const { commitSha, commitTimestamp } = createBareRepo(reposDir, TEST_KB_ID, files);

      // Convert the exact repo markdown blobs through production `convertSource` so the v1 file
      // carries the exact chunk texts and hashes the production build produces in pass 1.
      const v1Documents = Object.entries(files)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([path, body]) => {
          const converted = convertSource({
            mediaType: "text/markdown",
            bytes: Buffer.from(body, "utf8"),
            path,
            commitSha,
            commitTimestamp,
            manifest: { commitSha, entries: [] },
          });
          return {
            path,
            state: converted.state,
            chunks: converted.chunks.map((c) => ({
              text: c.text,
              span: { startByte: c.span.startByte, endByte: c.span.endByte },
            })),
            metadata: {
              type: converted.structured.type,
              title: converted.structured.title,
              titleFolded: converted.structured.titleFolded,
              tags: converted.structured.tags,
              timestamp: converted.structured.timestamp,
            },
            source: { commitSha, documentCitations: [], assetRefs: [] },
          };
        });

      // Distinct non-default sentinel vectors and bit patterns that no embedder returns.
      const sentinelVectors = [
        {
          int8: Buffer.from(new Int8Array([17, -29, 43, -61, 73, -89, 101, -113]).buffer),
          bits: Buffer.from([0x5a]),
        },
        {
          int8: Buffer.from(new Int8Array([-19, 31, -47, 67, -79, 97, -107, 121]).buffer),
          bits: Buffer.from([0xa5]),
        },
      ];

      const legacy = buildLegacyFormat1Index({
        indexDir,
        kbId: TEST_KB_ID,
        generationId: legacyGenId,
        commitSha,
        fingerprint,
        quantization,
        dimensions,
        vectorFor: testVector,
        int8Scale: sentinelScale,
        storedVectorFor: (id) => ({
          int8: sentinelVectors[id - 1]!.int8,
          bits: quantization === "binary_int8_rescore" ? sentinelVectors[id - 1]!.bits : null,
        }),
        documents: v1Documents,
      });
      chmodSync(legacy.path, 0o444);

      expect(indexFileNeedsFormatUpgrade(legacy.path)).toBe(true);
      const legacyVectors = [1, 2].map((id) => readStoredVector(legacy.path, id));

      // Inject an embedder that throws if ever called: zero re-embedding must occur.
      const embedder = {
        embed: vi.fn(async () => {
          throw new Error("embedder must not be called when reusing v1 vectors");
        }),
      };

      const ledger = makeBuildLedger({
        id: legacyGenId,
        commitSha,
        documentCount: legacy.expected.documentCount,
        chunkCount: legacy.expected.chunkCount,
        providerId,
        dimensions,
        fingerprint,
      });

      const snapshot: HybridIndexBuildSnapshot = {
        mode: "hybrid",
        generationId: upgradedGenId,
        kbId: TEST_KB_ID,
        epoch: "2",
        commitSha,
        providerId,
        revision: 1,
        ownerId: "owner-1",
        fingerprint,
        dimensions,
        quantization,
      };

      await buildAttempt(
        {
          connectionString: "postgres://unused",
          reposDir,
          indexDir,
          masterKey: undefined,
          workerId: "test-worker",
          durableJobId: "job-upgrade-1",
          embedder,
        },
        snapshot,
        { jobId: "job-upgrade-1", workerId: "test-worker", epoch: 1 },
        ledger.fenced,
        new AbortController().signal,
        async () => {},
      );

      expect(embedder.embed).not.toHaveBeenCalled();

      const upgradedPath = generationFilePath(indexDir, TEST_KB_ID, upgradedGenId);
      expect(indexFileNeedsFormatUpgrade(upgradedPath)).toBe(false);

      const handle = openIndexReadOnly(indexDir, {
        ...legacy.expected,
        generationId: upgradedGenId,
      });
      try {
        expect(handle.meta.format).toBe(2);
        expect(handle.meta.int8Scale).toBe(sentinelScale);
        expect(handle.meta.quantization).toBe(quantization);

        // Exact byte-for-byte sentinel vector retention.
        const upgradedVectors = [1, 2].map((id) => readStoredVector(upgradedPath, id));
        expect(upgradedVectors).toEqual(legacyVectors);

        // Format 2 structural context is now populated on the upgraded generation.
        const contexts = (
          handle.db.prepare("SELECT context FROM chunks ORDER BY id").all() as Array<{
            context: string;
          }>
        ).map((row) => row.context);
        expect(contexts).toEqual([
          "Repeating edits guides repeat md Repeating edits",
          "notes plain md",
        ]);

        // Schema matches format 2 DDL exactly.
        const db = new (loadSqlite())(upgradedPath, { readonly: true });
        try {
          const schema = (
            db
              .prepare(
                "SELECT sql FROM sqlite_master WHERE sql IS NOT NULL AND name NOT LIKE 'chunk_fts_%' AND name NOT LIKE 'chunk_vec_%' AND name != 'sqlite_sequence' ORDER BY rowid",
              )
              .all() as Array<{ sql: string }>
          ).map((row) => row.sql);
          expect(schema.sort()).toEqual(renderIndexDdl(quantization, dimensions).sort());
        } finally {
          db.close();
        }
      } finally {
        closeIndexHandle(handle);
      }
    },
  );
});
