import type { PrismaClient } from "@knowledge-base/db/client";
import { describe, expect, it, vi } from "vitest";
import { mockDeep } from "vitest-mock-extended";
import { UnsupportedMediaError } from "./converter";
import { EmbeddingInputTooLongError } from "./embed-client";
import { KbDomainError } from "./errors";
import {
  ChunkLimitError,
  DeterministicBuildError,
  INDEX_TEXT_RESERVATION_BYTES,
  IndexBuildFailedError,
  isRetryableBuildFailure,
  runIndexBuildDelivery,
} from "./index-build";
import { KB_TREE_LIMITS } from "./limits";

vi.mock("@knowledge-base/db", async () => ({
  default: (await import("vitest-mock-extended")).mockDeep(),
}));

describe("index build delivery", () => {
  it("ignores absent or wrong-kind delivery without opening Git, a file or a database connection", async () => {
    const db = mockDeep<PrismaClient>();
    db.durableJob.findUnique.mockResolvedValue(null);
    expect(
      await runIndexBuildDelivery(db, {
        connectionString: "must-not-connect",
        reposDir: "must-not-read",
        indexDir: "must-not-write",
        masterKey: undefined,
        workerId: "test",
        durableJobId: "00000000-0000-4000-8000-000000000001",
      }),
    ).toEqual({ skipped: true });
  });

  it("starts pass 1 with four times the largest admitted Markdown tree reserved", () => {
    expect(INDEX_TEXT_RESERVATION_BYTES).toBe(4 * KB_TREE_LIMITS.maxTreeBytes);
  });

  it("does not retry deterministic build failures and keeps retrying anything else", () => {
    for (const deterministic of [
      new ChunkLimitError(),
      new DeterministicBuildError("Tree budget"),
      new EmbeddingInputTooLongError(),
      new UnsupportedMediaError(),
      new IndexBuildFailedError(false),
    ])
      expect(isRetryableBuildFailure(deterministic), deterministic.name).toBe(false);
    for (const retryable of [
      new Error("storage blip"),
      new KbDomainError("STORAGE_UNAVAILABLE", "disk"),
      new IndexBuildFailedError(true),
    ])
      expect(isRetryableBuildFailure(retryable)).toBe(true);
    // An unwrapped build failure keeps its stable code and message.
    expect(new IndexBuildFailedError(false)).toMatchObject({
      code: "INDEX_UNAVAILABLE",
      message: "Index build failed",
    });
  });
});
