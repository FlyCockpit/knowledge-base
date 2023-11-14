/**
 * Reader-pool start probe fixture: a format-1 index file (binary_int8_rescore, 8 dims, one
 * document with the chunk "index probe"), built by the real writer and stored gzip + base64 so
 * the server can probe a file open without ever reaching the writer. `writer.test.ts` checks
 * that it still opens, probes and matches the rendered DDL.
 */
import type { ExpectedIndexMeta } from "./reader";

export const PROBE_EXPECTED: ExpectedIndexMeta = {
  generationId: "probegenprobegenprobegen",
  kbId: "probekbprobekbprobekbpro",
  commitSha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  fingerprint: "fp-test",
  dimensions: 8,
  chunkCount: 1,
  documentCount: 1,
};

export const PROBE_FTS_TERM = "probe";

export const PROBE_INDEX_GZIP_BASE64 = [
  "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",
].join("");
