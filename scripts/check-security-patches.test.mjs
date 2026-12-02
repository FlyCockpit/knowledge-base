import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { gzipSync } from "node:zlib";
import { checkPatchConfiguration, checkSecurityPatches } from "./check-security-patches.mjs";

test("every installed braces API rejects excessive depth and retains legitimate patterns", () => {
  checkSecurityPatches();
});

test("audit exemption cannot survive a missing patch, altered patch, new version or unpatched edge", () => {
  const workspace = readFileSync(new URL("../pnpm-workspace.yaml", import.meta.url), "utf8");
  const lock = readFileSync(new URL("../pnpm-lock.yaml", import.meta.url), "utf8");
  const patch = readFileSync(new URL("../patches/braces@3.0.3.patch", import.meta.url), "utf8");
  for (const [w, l, p] of [
    [workspace.replace("braces@3.0.3: patches/braces@3.0.3.patch", ""), lock, patch],
    [workspace, lock, `${patch}\n`],
    [workspace, `${lock}\n  braces@3.0.2:\n`, patch],
    [workspace, lock.replace(/braces: 3\.0\.3\(patch_hash=[a-f0-9]+\)/g, "braces: 3.0.3"), patch],
  ])
    assert.throws(() => checkPatchConfiguration(w, l, p));
});

test("patched cmake-js unpacks headers with tar 8 and rejects bad downloads", {
  timeout: 60_000,
}, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "kb-cmake-js-tar-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, "src/node-v1/include"), { recursive: true });
  writeFileSync(join(dir, "src/node-v1/include/node.h"), "#define NODE 1\n");
  writeFileSync(join(dir, "src/node-v1/README.md"), "skipped\n");
  execFileSync("tar", ["-czf", join(dir, "h.tgz"), "-C", join(dir, "src"), "node-v1"]);
  execFileSync("tar", ["-cf", join(dir, "h.tar"), "-C", join(dir, "src"), "node-v1"]);
  const tgz = readFileSync(join(dir, "h.tgz"));
  const digest = createHash("sha256").update(tgz).digest("hex");
  // An extra gzip member makes the archive end long before the download does.
  const padded = Buffer.concat([tgz, gzipSync(randomBytes(400_000))]);
  const bodies = {
    "/ok": [tgz],
    // The end-of-archive marker arrives before the gzip trailer and the padding.
    "/slow": [padded.subarray(0, tgz.length - 12), padded.subarray(tgz.length - 12)],
    "/truncated": [tgz.subarray(0, tgz.length >> 1)],
    "/no-trailer": [tgz.subarray(0, tgz.length - 4)],
    "/not-gzip": [readFileSync(join(dir, "h.tar"))],
    "/not-tar": [gzipSync(Buffer.alloc(5000, 7))],
    "/reset": [tgz.subarray(0, 40)],
  };
  const server = createServer(async (req, res) => {
    if (!bodies[req.url]) return res.writeHead(500).end();
    if (req.url === "/reset") res.writeHead(200, { "content-length": tgz.length });
    for (const [index, chunk] of bodies[req.url].entries()) {
      if (index) await delay(150);
      res.write(chunk);
    }
    if (req.url === "/reset") return setTimeout(() => res.destroy(), 100);
    res.end();
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());

  const worker = createRequire(new URL("../apps/worker/package.json", import.meta.url));
  const llama = createRequire(worker.resolve("node-llama-cpp"));
  const cmakeJs = createRequire(llama.resolve("cmake-js/package.json"));
  assert.equal(cmakeJs("tar/package.json").version, "8.0.2");
  const Downloader = cmakeJs("./lib/downloader.js");
  let run = 0;
  const download = (path, options = {}) => {
    const cwd = join(dir, `out-${run++}`);
    mkdirSync(cwd);
    const url = `http://127.0.0.1:${server.address().port}${path}`;
    const strip = { hash: "sha256", cwd, strip: 1, filter: (name) => name.endsWith(".h") };
    return { cwd, sum: new Downloader({}).downloadTgz(url, { ...strip, ...options }) };
  };
  const unpack = async (path, options) => {
    const { cwd, sum } = download(path, options);
    const digest = await sum;
    assert.deepEqual(readdirSync(cwd, { recursive: true }).sort(), ["include", "include/node.h"]);
    assert.equal(readFileSync(join(cwd, "include/node.h"), "utf8"), "#define NODE 1\n");
    return digest;
  };
  assert.equal(await unpack("/ok", { sum: digest }), digest);
  assert.match(await unpack("/slow"), /^[0-9a-f]{64}$/);
  await assert.rejects(download("/ok", { sum: "0".repeat(64) }).sum, /mismatch/);
  await assert.rejects(
    download("/ok", { cwd: join(dir, "missing") }).sum,
    /ENOENT|CwdError|cwd|chdir/i,
  );
  for (const [path, error] of [
    ["/truncated", /unexpected end of file/],
    ["/no-trailer", /unexpected end of file/],
    ["/not-gzip", /incorrect header check/],
    ["/not-tar", /TAR_BAD_ARCHIVE/],
    ["/reset", /terminated|aborted|reset/i],
    ["/missing", /Internal Server Error|Request failed/],
  ])
    await assert.rejects(download(path).sum, error, path);
});
