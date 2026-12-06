#!/usr/bin/env node
/**
 * Prints the GitHub Release body for release <version>: the CHANGELOG.md
 * section of that version, with its relative links made absolute
 * (`https://github.com/<repository>/blob/v<version>/<path>`, so they resolve
 * from the release page), then cargo-dist's install and download tables
 * (`announcement_github_body` of a `dist host` manifest):
 *
 *   node scripts/release/release-notes.mjs <version> <CHANGELOG.md> <repository> [<dist-manifest.json>]
 *
 * Without a manifest it prints the section alone; the Release workflow's
 * validate job runs it that way to refuse a release before anything is
 * published. It fails when the version has no section, when the section is
 * still undated ("Unreleased") or empty. <version> has no leading "v";
 * <repository> is `owner/name`.
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const VERSION = /^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?(\+[0-9A-Za-z.-]+)?$/;
const REPOSITORY = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})/;
const DEFINITION = /^ {0,3}\[([^\]]+)\]:/;
const SCHEME = /^[A-Za-z][A-Za-z0-9+.-]*:/;

/** @param {string} text */
const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * Which lines belong to fenced code, delimiters included. A fence closes only
 * on the same character repeated at least as often as it opened (CommonMark),
 * so a ```` block may contain ``` lines.
 * @param {string[]} lines
 * @returns {boolean[]}
 */
function fencedLines(lines) {
  /** @type {string | null} */
  let open = null;
  return lines.map((line) => {
    if (open === null) {
      const fence = FENCE_OPEN.exec(line)?.[1];
      // A backtick fence's info string may not contain a backtick.
      if (
        fence &&
        !(fence[0] === "`" && line.slice(line.indexOf(fence) + fence.length).includes("`"))
      )
        open = fence;
      return open !== null;
    }
    const close = new RegExp(`^ {0,3}${open[0] === "`" ? "`" : "~"}{${open.length},}\\s*$`);
    if (close.test(line)) open = null;
    return true;
  });
}

/**
 * Splits a line into prose and inline code: odd entries are code spans. A
 * span closes only on a backtick run of its opening length (CommonMark); an
 * unmatched run is prose.
 * @param {string} line
 * @returns {string[]}
 */
function splitCodeSpans(line) {
  const parts = [];
  let prose = "";
  let i = 0;
  while (i < line.length) {
    if (line[i] !== "`") {
      prose += line[i];
      i++;
      continue;
    }
    let run = 1;
    while (line[i + run] === "`") run++;
    let close = -1;
    for (let j = i + run; j < line.length; ) {
      if (line[j] !== "`") {
        j++;
        continue;
      }
      let length = 1;
      while (line[j + length] === "`") length++;
      if (length === run) {
        close = j;
        break;
      }
      j += length;
    }
    if (close === -1) {
      prose += line.slice(i, i + run);
      i += run;
      continue;
    }
    parts.push(prose, line.slice(i, close + run));
    prose = "";
    i = close + run;
  }
  parts.push(prose);
  return parts;
}

/**
 * Joins a reference definition whose destination is on the next line
 * (`[label]:` alone, then the target) into one line, outside fenced code.
 * @param {string} markdown
 * @returns {string}
 */
function joinDefinitions(markdown) {
  const lines = markdown.replace(/\r\n/g, "\n").split("\n");
  const fenced = fencedLines(lines);
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    const next = lines[i + 1];
    if (
      !fenced[i] &&
      /^ {0,3}\[[^\]]+\]:[ \t]*$/.test(line) &&
      next !== undefined &&
      next.trim() !== "" &&
      !fenced[i + 1]
    ) {
      out.push(`${line.trimEnd()} ${next.trim()}`);
      i++;
      continue;
    }
    out.push(line);
  }
  return out.join("\n");
}

/** @param {string} label */
const normalizeLabel = (label) => label.trim().replace(/\s+/g, " ").toLowerCase();

/**
 * The body of the `## <version> — <YYYY-MM-DD>` section (headings inside
 * fenced code do not count), without its heading and surrounding blank lines.
 * @param {string} changelog
 * @param {string} version
 * @returns {string}
 */
export function changelogSection(changelog, version) {
  const lines = changelog.replace(/\r\n/g, "\n").split("\n");
  const heading = new RegExp(`^## \\[?${escapeRegExp(version)}\\]?(?=\\s|$)(.*)$`);
  /** @type {number[]} */
  const starts = [];
  /** @type {number[]} */
  const h2 = [];
  const fenced = fencedLines(lines);
  lines.forEach((line, index) => {
    if (fenced[index] || !/^## /.test(line)) return;
    h2.push(index);
    if (heading.test(line)) starts.push(index);
  });
  if (starts.length === 0)
    throw new Error(`CHANGELOG.md has no "## ${version} — <YYYY-MM-DD>" section`);
  if (starts.length > 1)
    throw new Error(`CHANGELOG.md has ${starts.length} "## ${version}" sections`);
  const start = starts[0] ?? 0;
  const rest = (heading.exec(lines[start] ?? "")?.[1] ?? "").trim();
  if (!/^[—–-] [0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(rest))
    throw new Error(
      `CHANGELOG.md "## ${version}" is not dated (${JSON.stringify(rest || "no date")}); ` +
        `release it as "## ${version} — <YYYY-MM-DD>", not "Unreleased"`,
    );
  const end = h2.find((index) => index > start) ?? lines.length;
  const body = lines
    .slice(start + 1, end)
    .join("\n")
    .replace(/^\s*\n/, "")
    .trimEnd();
  if (body.trim() === "") throw new Error(`CHANGELOG.md "## ${version}" section is empty`);
  return body;
}

/**
 * Appends the changelog's reference definitions (`[label]: target`) that the
 * section uses but defines elsewhere, such as at the end of the file, so its
 * `[text][label]` links still resolve in the release body.
 * @param {string} section
 * @param {string} changelog
 * @returns {string}
 */
export function withReferenceDefinitions(section, changelog) {
  /** @param {string} markdown */
  const prose = (markdown) => {
    const lines = markdown.replace(/\r\n/g, "\n").split("\n");
    const fenced = fencedLines(lines);
    return lines.filter((_line, index) => !fenced[index]);
  };
  const own = new Set();
  const used = new Set();
  for (const line of prose(section)) {
    const definition = DEFINITION.exec(line);
    if (definition) {
      own.add(normalizeLabel(definition[1] ?? ""));
      continue;
    }
    const text = splitCodeSpans(line)
      .filter((_part, index) => index % 2 === 0)
      .join("");
    for (const [, first = "", second] of text.matchAll(/\[([^\]]+)\](?:\[([^\]]*)\])?/g))
      used.add(normalizeLabel(second || first));
  }
  const extra = [];
  for (const line of prose(changelog)) {
    const label = normalizeLabel(DEFINITION.exec(line)?.[1] ?? "");
    if (label && used.has(label) && !own.has(label)) {
      own.add(label);
      extra.push(line);
    }
  }
  return extra.length === 0 ? section : `${section}\n\n${extra.join("\n")}`;
}

/**
 * @param {string} target
 * @param {string} blobBase
 */
function absoluteTarget(target, blobBase) {
  if (target === "" || target.startsWith("#") || target.startsWith("//") || SCHEME.test(target))
    return target;
  const path = target.replace(/^(?:\.\/)+/, "").replace(/^\/+/, "");
  if (path === ".." || path.startsWith("../"))
    throw new Error(`CHANGELOG.md link ${target} points outside the repository`);
  return `${blobBase}/${path}`;
}

/**
 * Rewrites relative inline links/images and reference definitions to
 * `<blobBase>/<path>`. Fenced code and inline code spans are left as written.
 * @param {string} markdown
 * @param {string} blobBase
 * @returns {string}
 */
export function absolutizeLinks(markdown, blobBase) {
  const lines = markdown.split("\n");
  const fenced = fencedLines(lines);
  return lines
    .map((line, index) => {
      if (fenced[index]) return line;
      const definition = /^( {0,3}\[[^\]]+\]:[ \t]*)(<[^>]*>|\S+)(.*)$/.exec(line);
      if (definition) {
        const [, lead = "", raw = "", tail = ""] = definition;
        const angled = raw.startsWith("<");
        const target = absoluteTarget(angled ? raw.slice(1, -1) : raw, blobBase);
        return `${lead}${angled ? `<${target}>` : target}${tail}`;
      }
      // Odd segments are inline code spans.
      return splitCodeSpans(line)
        .map((part, index) =>
          index % 2 === 1
            ? part
            : part.replace(
                /\]\((<[^>]*>|[^)\s]+)((?:\s+(?:"[^"]*"|'[^']*'))?\s*)\)/g,
                (_whole, raw, title) => {
                  const angled = raw.startsWith("<");
                  const target = absoluteTarget(angled ? raw.slice(1, -1) : raw, blobBase);
                  return `](${angled ? `<${target}>` : target}${title})`;
                },
              ),
        )
        .join("");
    })
    .join("\n");
}

/**
 * @param {{ changelog: string, version: string, repository: string, announcement?: string }} release
 * @returns {string}
 */
export function releaseNotes({ changelog, version, repository, announcement }) {
  if (!VERSION.test(version)) throw new Error(`version must be SemVer without "v": ${version}`);
  if (!REPOSITORY.test(repository)) throw new Error(`repository must be owner/name: ${repository}`);
  const blobBase = `https://github.com/${repository}/blob/v${version}`;
  const source = joinDefinitions(changelog);
  const section = withReferenceDefinitions(changelogSection(source, version), source);
  const notes = absolutizeLinks(section, blobBase);
  if (announcement === undefined) return `${notes}\n`;
  if (announcement.trim() === "") throw new Error("the cargo-dist announcement body is empty");
  const owner = repository.split("/")[0];
  const imageBase = `ghcr.io/${repository.toLowerCase()}`;
  const artifactsNote = [
    "## Container images & release assets",
    "",
    `- Multi-arch (\`linux/amd64\`, \`linux/arm64\`) images: \`${imageBase}:v${version}\` and \`${imageBase}-worker:v${version}\` ([self-hosting Compose recipe](${blobBase}/docs/deploy.md#self-hosting-with-published-images)). Verify provenance with \`gh attestation verify oci://${imageBase}:v${version} --owner ${owner}\`.`,
    `- \`source.tar.gz\` contains the \`kb\` Rust CLI workspace (\`apps/cli\`) only; for the full repository source, use GitHub's \`v${version}\` source archive.`,
    `- Verify any attached release file with \`gh attestation verify <file> --repo ${repository}\`.`,
  ].join("\n");
  return `${notes}\n\n${announcement.replace(/^\s*\n/, "").trimEnd()}\n\n${artifactsNote}\n`;
}

function main() {
  const args = process.argv.slice(2);
  try {
    const [version, changelogPath, repository, manifestPath] = args;
    if (args.length < 3 || args.length > 4 || !version || !changelogPath || !repository)
      throw new Error(
        "usage: release-notes.mjs <version> <CHANGELOG.md> <repository> [<dist-manifest.json>]",
      );
    /** @type {string | undefined} */
    let announcement;
    if (manifestPath) {
      const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
      announcement = manifest?.announcement_github_body;
      if (typeof announcement !== "string")
        throw new Error(`${manifestPath} has no announcement_github_body`);
    }
    const changelog = readFileSync(changelogPath, "utf8");
    process.stdout.write(releaseNotes({ changelog, version, repository, announcement }));
  } catch (error) {
    process.stderr.write(`release-notes: ${error instanceof Error ? error.message : error}\n`);
    process.exit(1);
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main();
