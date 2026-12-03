import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  checkFormula,
  compareVersions,
  homebrewFormula,
  parseSums,
  tapIsNewer,
} from "./homebrew-formula.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const fixture = (name) => readFileSync(path.join(here, "fixtures", name), "utf8");
const script = path.join(here, "homebrew-formula.mjs");
const repository = "FlyCockpit/knowledge-base";
// The v1.0.0 release's own sha256.sum, and the formula hand-written for it and
// verified with `brew style`, `brew audit --strict`, install and `brew test`
// (FlyCockpit/homebrew-tap 4f1ae35).
const sums = fixture("v1.0.0-sha256.sum.txt");
const handWritten = fixture("kb-1.0.0.rb.txt");

test("generates the published 1.0.0 formula byte for byte", () => {
  assert.equal(homebrewFormula({ version: "1.0.0", sums, repository }), handWritten);
  checkFormula(handWritten, { version: "1.0.0", sums, repository });
});

test("pins every archive of the requested version, and no Windows archive", () => {
  const formula = homebrewFormula({ version: "1.2.3-rc.1", sums, repository });
  assert.match(formula, /^ {2}version "1\.2\.3-rc\.1"$/m);
  const urls = [...formula.matchAll(/url "([^"]+)"/g)].map((m) => m[1]);
  assert.deepEqual(urls, [
    "https://github.com/FlyCockpit/knowledge-base/releases/download/v1.2.3-rc.1/kb-aarch64-apple-darwin.tar.xz",
    "https://github.com/FlyCockpit/knowledge-base/releases/download/v1.2.3-rc.1/kb-x86_64-apple-darwin.tar.xz",
    "https://github.com/FlyCockpit/knowledge-base/releases/download/v1.2.3-rc.1/kb-aarch64-unknown-linux-musl.tar.xz",
    "https://github.com/FlyCockpit/knowledge-base/releases/download/v1.2.3-rc.1/kb-x86_64-unknown-linux-musl.tar.xz",
  ]);
  assert.doesNotMatch(formula, /windows|\.zip/);
});

test("accepts both sha256sum line forms and refuses a malformed or ambiguous file", () => {
  const hash = "a".repeat(64);
  assert.equal(parseSums(`${hash}  kb-x.tar.xz\n\n`).get("kb-x.tar.xz"), hash);
  assert.equal(parseSums(`${hash} *kb-x.tar.xz\r\n`).get("kb-x.tar.xz"), hash);
  assert.throws(() => parseSums(`${hash.slice(1)}  kb-x.tar.xz\n`), /malformed/);
  assert.throws(() => parseSums(`${hash}  a\n${hash}  a\n`), /twice/);
});

test("refuses a release that lacks an archive's checksum, or bad inputs", () => {
  const missing = sums
    .split("\n")
    .filter((line) => !line.includes("aarch64-unknown-linux-musl"))
    .join("\n");
  assert.throws(
    () => homebrewFormula({ version: "1.0.0", sums: missing, repository }),
    /no entry for kb-aarch64-unknown-linux-musl\.tar\.xz/,
  );
  assert.throws(() => homebrewFormula({ version: "v1.0.0", sums, repository }), /SemVer/);
  assert.throws(() => homebrewFormula({ version: "1.0.0", sums, repository: "x" }), /owner\/name/);
});

test("the check refuses a formula that differs from the release", () => {
  const release = { version: "1.0.0", sums, repository };
  const wrongHash = handWritten.replace("570d9112", "670d9112");
  assert.throws(() => checkFormula(wrongHash, release), /sha256 for kb-aarch64-apple-darwin/);
  assert.throws(
    () => checkFormula(handWritten.replace('version "1.0.0"', 'version "1.0.1"'), release),
    /version/,
  );
  assert.throws(() => checkFormula(handWritten, { ...release, version: "1.0.1" }), /version/);
  const otherRepo = handWritten.replaceAll("FlyCockpit/knowledge-base/releases", "x/y/releases");
  assert.throws(() => checkFormula(otherRepo, release), /not under/);
  const swapped = handWritten.replace(
    "kb-x86_64-apple-darwin.tar.xz",
    "kb-aarch64-apple-darwin.tar.xz",
  );
  assert.throws(() => checkFormula(swapped, release), /sha256 for kb-aarch64-apple-darwin|twice/);
  const extra = handWritten.replace(
    "  def install",
    '  resource "x" do\n    url "https://example.com/x"\n  end\n\n  def install',
  );
  assert.throws(() => checkFormula(extra, release), /urls/);
});

test("the CLI writes the formula and checks it, failing closed", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "kb-formula-"));
  try {
    const sumsPath = path.join(dir, "sha256.sum");
    writeFileSync(sumsPath, sums);
    const made = spawnSync(process.execPath, [script, "1.0.0", sumsPath, repository], {
      encoding: "utf8",
    });
    assert.equal(made.status, 0, made.stderr);
    assert.equal(made.stdout, handWritten);

    const formulaPath = path.join(dir, "kb.rb");
    writeFileSync(formulaPath, made.stdout);
    const check = (version) =>
      spawnSync(process.execPath, [script, "--check", formulaPath, version, sumsPath, repository], {
        encoding: "utf8",
      });
    assert.equal(check("1.0.0").status, 0);
    const wrong = check("1.0.1");
    assert.equal(wrong.status, 1);
    assert.match(wrong.stderr, /^homebrew-formula: formula version/);

    writeFileSync(sumsPath, "");
    const empty = spawnSync(process.execPath, [script, "1.0.0", sumsPath, repository], {
      encoding: "utf8",
    });
    assert.equal(empty.status, 1);
    assert.equal(empty.stdout, "");
    assert.equal(spawnSync(process.execPath, [script, "1.0.0"]).status, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("orders versions by SemVer precedence", () => {
  const ordered = [
    "1.0.0-alpha",
    "1.0.0-alpha.1",
    "1.0.0-alpha.beta",
    "1.0.0-beta",
    "1.0.0-beta.2",
    "1.0.0-beta.11",
    "1.0.0-rc.1",
    "1.0.0",
    "1.0.1",
    "1.2.0",
    "1.10.0",
    "2.0.0",
  ];
  for (let i = 0; i < ordered.length; i++)
    for (let j = 0; j < ordered.length; j++)
      assert.equal(
        compareVersions(ordered[i], ordered[j]),
        Math.sign(i - j),
        `${ordered[i]} vs ${ordered[j]}`,
      );
  assert.equal(compareVersions("1.0.0+build.1", "1.0.0"), 0);
  assert.throws(() => compareVersions("v1.0.0", "1.0.0"), /SemVer/);
});

test("a re-run of an older release never replaces a newer tap formula", () => {
  assert.equal(tapIsNewer(handWritten, "0.9.0"), true);
  assert.equal(tapIsNewer(handWritten, "1.0.0-rc.1"), true);
  assert.equal(tapIsNewer(handWritten, "1.0.0"), false);
  assert.equal(tapIsNewer(handWritten, "1.1.0"), false);
  assert.equal(tapIsNewer("", "1.0.0"), false);
  assert.equal(tapIsNewer('  version "latest"\n', "1.0.0"), false);

  const dir = mkdtempSync(path.join(tmpdir(), "kb-formula-newer-"));
  try {
    const tapPath = path.join(dir, "kb.rb");
    const isNewer = (version) =>
      spawnSync(process.execPath, [script, "--is-newer", tapPath, version], { encoding: "utf8" });
    assert.equal(isNewer("1.0.0").stdout, "false\n");
    writeFileSync(tapPath, handWritten);
    assert.equal(isNewer("0.9.0").stdout, "true\n");
    assert.equal(isNewer("1.1.0").stdout, "false\n");
    assert.equal(isNewer("v1.1.0").status, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
