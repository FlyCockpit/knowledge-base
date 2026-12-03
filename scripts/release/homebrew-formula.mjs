#!/usr/bin/env node
/**
 * Prints the Homebrew formula (`kb.rb`) for `kb` release <version>, pinning
 * each macOS and Linux archive's SHA-256 from that release's sha256.sum:
 *
 *   node scripts/release/homebrew-formula.mjs <version> <sha256.sum> <repository> > kb.rb
 *   node scripts/release/homebrew-formula.mjs --check <kb.rb> <version> <sha256.sum> <repository>
 *   node scripts/release/homebrew-formula.mjs --is-newer <tap kb.rb> <version>
 *
 * <version> has no leading "v"; <repository> is `owner/name` on GitHub.
 * `--check` refuses a formula whose version, archive URLs or checksums differ
 * from the release's. The Release workflow (.github/workflows/release.yml)
 * generates and checks the formula on every run, dry runs included, attaches
 * it to the GitHub Release and commits it to FlyCockpit/homebrew-tap as
 * Formula/kb.rb. Windows is not in the formula (Homebrew has no Windows).
 * `--is-newer` prints `true` when the tap's formula already installs a newer
 * SemVer version than <version> (so a re-run of an older release leaves it),
 * otherwise `false` (also for a missing or unversioned formula).
 */
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

/** The archives the formula installs, by Homebrew OS and CPU block. */
export const FORMULA_TARGETS = [
  { os: "macos", cpu: "arm", target: "aarch64-apple-darwin" },
  { os: "macos", cpu: "intel", target: "x86_64-apple-darwin" },
  { os: "linux", cpu: "arm", target: "aarch64-unknown-linux-musl" },
  { os: "linux", cpu: "intel", target: "x86_64-unknown-linux-musl" },
];

const VERSION = /^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?(\+[0-9A-Za-z.-]+)?$/;
const REPOSITORY = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const SHA256 = /^[0-9a-f]{64}$/;

/**
 * The archive checksums of a sha256.sum (`<hex>  <file>` or `<hex> *<file>`).
 * @param {string} sums
 * @returns {Map<string, string>}
 */
export function parseSums(sums) {
  const byFile = new Map();
  for (const line of sums.split("\n")) {
    if (line.trim() === "") continue;
    const match = /^([0-9a-f]{64}) [ *](.+)$/.exec(line.replace(/\r$/, ""));
    if (!match) throw new Error(`sha256.sum has a malformed line: ${JSON.stringify(line)}`);
    const [, hash = "", file = ""] = match;
    if (byFile.has(file)) throw new Error(`sha256.sum lists ${file} twice`);
    byFile.set(file, hash);
  }
  return byFile;
}

/** @param {string} version @param {string} repository */
function checkInputs(version, repository) {
  if (!VERSION.test(version)) throw new Error(`version must be SemVer without "v": ${version}`);
  if (!REPOSITORY.test(repository)) throw new Error(`repository must be owner/name: ${repository}`);
}

/** @param {string} target */
const archive = (target) => `kb-${target}.tar.xz`;

/**
 * @param {{ version: string, sums: string, repository: string }} release
 * @returns {string}
 */
export function homebrewFormula({ version, sums, repository }) {
  checkInputs(version, repository);
  const byFile = parseSums(sums);
  const base = `https://github.com/${repository}/releases/download/v${version}`;
  /** @param {string} os */
  const block = (os) =>
    FORMULA_TARGETS.filter((entry) => entry.os === os)
      .map(({ cpu, target }) => {
        const hash = byFile.get(archive(target));
        if (!hash) throw new Error(`sha256.sum has no entry for ${archive(target)}`);
        return [
          `    on_${cpu} do`,
          `      url "${base}/${archive(target)}"`,
          `      sha256 "${hash}"`,
          "    end",
        ].join("\n");
      })
      .join("\n");

  return `class Kb < Formula
  desc "Knowledge-base CLI and local MCP server"
  homepage "https://github.com/${repository}"
  version "${version}"
  license "Apache-2.0"

  on_macos do
${block("macos")}
  end

  on_linux do
${block("linux")}
  end

  def install
    bin.install "kb"
  end

  def caveats
    <<~EOS
      Sign this machine in to your knowledge-base server (you approve it in the browser):
        kb login --server https://<your kb server>
      Your server's Settings -> MCP access also shows an installer for the
      kb release that matches that server.
    EOS
  end

  test do
    assert_match version.to_s, shell_output("#{bin}/kb --version")
  end
end
`;
}

/**
 * SemVer precedence: <0 when a is older than b, 0 when equal, >0 when newer.
 * Build metadata is ignored; a prerelease is older than its release.
 * @param {string} a
 * @param {string} b
 * @returns {number}
 */
export function compareVersions(a, b) {
  for (const version of [a, b])
    if (!VERSION.test(version)) throw new Error(`not a SemVer version: ${version}`);
  /** @param {string} version */
  const parse = (version) => {
    const [core = "", pre] = version.split("+")[0]?.split(/-(.*)/s) ?? [];
    return { core: core.split(".").map(Number), pre: pre ? pre.split(".") : [] };
  };
  const left = parse(a);
  const right = parse(b);
  for (let i = 0; i < 3; i++) {
    const diff = (left.core[i] ?? 0) - (right.core[i] ?? 0);
    if (diff !== 0) return Math.sign(diff);
  }
  if (left.pre.length === 0 || right.pre.length === 0)
    return Math.sign(right.pre.length - left.pre.length);
  for (let i = 0; i < Math.max(left.pre.length, right.pre.length); i++) {
    const x = left.pre[i];
    const y = right.pre[i];
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    if (x === y) continue;
    const xNum = /^[0-9]+$/.test(x);
    const yNum = /^[0-9]+$/.test(y);
    if (xNum && yNum) return Math.sign(Number(x) - Number(y));
    if (xNum !== yNum) return xNum ? -1 : 1;
    return x < y ? -1 : 1;
  }
  return 0;
}

/**
 * Whether the tap's formula text already installs a newer version.
 * @param {string} tapFormula
 * @param {string} version
 * @returns {boolean}
 */
export function tapIsNewer(tapFormula, version) {
  const current = /^ {2}version "([^"]*)"$/m.exec(tapFormula)?.[1];
  if (!current || !VERSION.test(current)) return false;
  return compareVersions(current, version) > 0;
}

/**
 * Throws unless `formula` installs exactly release <version>'s four archives
 * with the checksums sha256.sum lists. Reads the formula's own `version`,
 * `url` and `sha256` lines, so it does not trust the generator.
 * @param {string} formula
 * @param {{ version: string, sums: string, repository: string }} release
 */
export function checkFormula(formula, { version, sums, repository }) {
  checkInputs(version, repository);
  const byFile = parseSums(sums);
  const versions = [...formula.matchAll(/^ {2}version "([^"]*)"$/gm)].map((m) => m[1]);
  if (versions.length !== 1 || versions[0] !== version)
    throw new Error(`formula version is ${JSON.stringify(versions)}, expected ${version}`);

  const pairs = [...formula.matchAll(/^ {6}url "([^"]*)"\n {6}sha256 "([^"]*)"$/gm)];
  const urls = formula.match(/^\s*url /gm) ?? [];
  const hashes = formula.match(/^\s*sha256 /gm) ?? [];
  if (pairs.length !== FORMULA_TARGETS.length || urls.length !== pairs.length)
    throw new Error(`formula has ${urls.length} urls, expected ${FORMULA_TARGETS.length}`);
  if (hashes.length !== pairs.length)
    throw new Error(`formula has ${hashes.length} sha256 lines, expected ${pairs.length}`);

  const base = `https://github.com/${repository}/releases/download/v${version}/`;
  const seen = new Set();
  for (const [, url = "", hash = ""] of pairs) {
    if (!url.startsWith(base)) throw new Error(`formula url ${url} is not under ${base}`);
    const file = url.slice(base.length);
    if (!FORMULA_TARGETS.some(({ target }) => archive(target) === file))
      throw new Error(`formula installs ${file}, which is not a formula target`);
    if (seen.has(file)) throw new Error(`formula lists ${file} twice`);
    seen.add(file);
    if (!SHA256.test(hash)) throw new Error(`formula sha256 for ${file} is not 64 hex digits`);
    if (byFile.get(file) !== hash)
      throw new Error(`formula sha256 for ${file} is ${hash}, sha256.sum has ${byFile.get(file)}`);
  }
}

function main() {
  const args = process.argv.slice(2);
  const usage =
    "usage: homebrew-formula.mjs <version> <sha256.sum> <repository>\n" +
    "       homebrew-formula.mjs --check <kb.rb> <version> <sha256.sum> <repository>\n" +
    "       homebrew-formula.mjs --is-newer <tap kb.rb> <version>";
  try {
    if (args[0] === "--is-newer") {
      const [, tapPath, version] = args;
      if (args.length !== 3 || !tapPath || !version) throw new Error(usage);
      if (!VERSION.test(version)) throw new Error(`version must be SemVer without "v": ${version}`);
      const tap = existsSync(tapPath) ? readFileSync(tapPath, "utf8") : "";
      process.stdout.write(`${tapIsNewer(tap, version)}\n`);
      return;
    }
    if (args[0] === "--check") {
      const [, formulaPath, version, sumsPath, repository] = args;
      if (args.length !== 5 || !formulaPath || !version || !sumsPath || !repository)
        throw new Error(usage);
      const sums = readFileSync(sumsPath, "utf8");
      checkFormula(readFileSync(formulaPath, "utf8"), { version, sums, repository });
      process.stderr.write(`${formulaPath}: version ${version}, checksums match ${sumsPath}\n`);
      return;
    }
    const [version, sumsPath, repository] = args;
    if (args.length !== 3 || !version || !sumsPath || !repository) throw new Error(usage);
    const sums = readFileSync(sumsPath, "utf8");
    process.stdout.write(homebrewFormula({ version, sums, repository }));
  } catch (error) {
    process.stderr.write(`homebrew-formula: ${error instanceof Error ? error.message : error}\n`);
    process.exit(1);
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main();
