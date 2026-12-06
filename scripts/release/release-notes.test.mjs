import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  absolutizeLinks,
  changelogSection,
  releaseNotes,
  withReferenceDefinitions,
} from "./release-notes.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const fixture = (name) => readFileSync(path.join(here, "fixtures", name), "utf8");
const script = path.join(here, "release-notes.mjs");
const repository = "FlyCockpit/knowledge-base";
const blob = "https://github.com/FlyCockpit/knowledge-base/blob/v1.0.0";

test("rebuilds the published v1.0.0 Release body from CHANGELOG.md and cargo-dist's tables", () => {
  // The fixtures are the live v1.0.0 body (hand-fixed by the maintainers) and
  // the cargo-dist announcement it was built from. A released section is
  // history: if this fails after an edit to CHANGELOG.md's 1.0.0 section,
  // revert that edit. The only difference is the blank lines around the body,
  // which GitHub does not render.
  const changelog = readFileSync(path.join(here, "../../CHANGELOG.md"), "utf8");
  const notes = releaseNotes({
    changelog,
    version: "1.0.0",
    repository,
    announcement: fixture("v1.0.0-dist-announcement.md"),
  });
  assert.ok(
    notes.startsWith(
      `${fixture("v1.0.0-release-body.md").trim()}\n\n## Container images & release assets\n`,
    ),
  );
  assert.match(notes, /ghcr\.io\/flycockpit\/knowledge-base:v1\.0\.0/);
  assert.match(notes, /ghcr\.io\/flycockpit\/knowledge-base-worker:v1\.0\.0/);
  assert.match(
    notes,
    /`source\.tar\.gz` contains the `kb` Rust CLI workspace \(`apps\/cli`\) only/,
  );
  assert.doesNotMatch(notes, /\]\((?!https:\/\/)/);
});

const changelog = `# Changelog

Intro with [a link](docs/intro.md).

## 1.1.0 — Unreleased

- Next.

## 1.0.1 - 2027-01-02

- Fix [a](docs/a.md#part), [b](./docs/b.md "Title"), [c](/docs/c.md), [d](<docs/d e.md>).
- Keep [web](https://example.com/x), [mail](mailto:a@b.c), [anchor](#here) and \`[code](docs/code.md)\`.
- ![image](docs/img.png) and [ref][r].

\`\`\`md
## 1.0.0 — 2026-12-03
[fenced](docs/fenced.md)
\`\`\`

[r]: docs/ref.md

## 1.0.0 — 2026-12-03

First.

### Notes

- Old.

## 0.9.0

- Older.
`;

test("cuts exactly the version's section, ignoring headings in fenced code", () => {
  assert.equal(changelogSection(changelog, "1.0.0"), "First.\n\n### Notes\n\n- Old.");
  assert.match(changelogSection(changelog, "1.0.1"), /^- Fix .*\n[\s\S]*\[r\]: docs\/ref\.md$/);
  assert.doesNotMatch(changelogSection(changelog, "1.0.1"), /First\./);
  // "1.0.0" must not match a "1.0.00" or "1.0.0-rc.1" heading.
  assert.throws(
    () => changelogSection("## 1.0.0-rc.1 — 2026-01-01\n\nx\n", "1.0.0"),
    /no "## 1\.0\.0/,
  );
});

test("refuses a missing, undated, duplicated or empty section", () => {
  assert.throws(
    () => changelogSection(changelog, "2.0.0"),
    /no "## 2\.0\.0 — <YYYY-MM-DD>" section/,
  );
  assert.throws(() => changelogSection(changelog, "1.1.0"), /not dated \("— Unreleased"\)/);
  assert.throws(() => changelogSection(changelog, "0.9.0"), /not dated \("no date"\)/);
  assert.throws(() => changelogSection("## 1.0.0 — 2026-12-03\n\n## 0.1.0\n", "1.0.0"), /empty/);
  assert.throws(
    () => changelogSection("## 1.0.0 — 2026-12-03\nx\n## 1.0.0 — 2026-12-04\ny\n", "1.0.0"),
    /2 "## 1\.0\.0" sections/,
  );
});

test("makes relative links absolute at the release tag and leaves the rest as written", () => {
  const out = absolutizeLinks(changelogSection(changelog, "1.0.1"), blob);
  for (const expected of [
    `[a](${blob}/docs/a.md#part)`,
    `[b](${blob}/docs/b.md "Title")`,
    `[c](${blob}/docs/c.md)`,
    `[d](<${blob}/docs/d e.md>)`,
    "[web](https://example.com/x)",
    "[mail](mailto:a@b.c)",
    "[anchor](#here)",
    "`[code](docs/code.md)`",
    `![image](${blob}/docs/img.png)`,
    `[r]: ${blob}/docs/ref.md`,
    "[fenced](docs/fenced.md)",
  ])
    assert.ok(out.includes(expected), expected);
  assert.throws(() => absolutizeLinks("[x](../outside.md)", blob), /outside the repository/);
});

test("a longer fence may contain shorter ones: its headings and links stay code", () => {
  const nested = [
    "## 1.0.0 — 2026-12-03",
    "",
    "````md",
    "```",
    "## 0.9.0 — 2026-01-01",
    "[x](docs/x.md)",
    "```",
    "````",
    "",
    "~~~~",
    "~~~",
    "## 0.8.0",
    "~~~~",
    "[y](docs/y.md)",
    "",
    "## 0.9.0 — 2026-01-01",
    "",
    "- Older.",
  ].join("\n");
  const section = changelogSection(nested, "1.0.0");
  assert.match(section, /^````md\n```\n## 0\.9\.0[\s\S]*\[y\]\(docs\/y\.md\)$/);
  assert.equal(changelogSection(nested, "0.9.0"), "- Older.");
  const out = absolutizeLinks(section, blob);
  assert.ok(out.includes("[x](docs/x.md)"));
  assert.ok(out.includes(`[y](${blob}/docs/y.md)`));
});

test("carries over reference definitions the section uses but defines elsewhere", () => {
  const withRefs = [
    "## 1.0.0 — 2026-12-03",
    "",
    "- See [the guide][Migration  Guide], [faq][] and [shortcut].",
    "- Not a link: `[code][unused]`.",
    "",
    "[faq]: docs/faq.md",
    "",
    "## 0.9.0 — 2026-01-01",
    "",
    "- Older [ref][old].",
    "",
    "[migration guide]: docs/migrate.md",
    "[shortcut]: <docs/short cut.md>",
    "[faq]: docs/other-faq.md",
    "[old]: docs/old.md",
    "[unused]: docs/unused.md",
    "```",
    "[shortcut]: docs/fenced.md",
    "```",
  ].join("\n");
  const section = withReferenceDefinitions(changelogSection(withRefs, "1.0.0"), withRefs);
  assert.ok(
    section.endsWith(
      "[faq]: docs/faq.md\n\n[migration guide]: docs/migrate.md\n[shortcut]: <docs/short cut.md>",
    ),
    section,
  );
  const notes = releaseNotes({ changelog: withRefs, version: "1.0.0", repository });
  assert.ok(notes.includes(`[migration guide]: ${blob}/docs/migrate.md\n`));
  assert.ok(notes.includes(`[shortcut]: <${blob}/docs/short cut.md>\n`));
  assert.doesNotMatch(notes, /old\.md|unused\.md|other-faq|fenced\.md/);
  // A section without references comes back unchanged.
  assert.equal(withReferenceDefinitions("- Plain [text].", "[other]: x.md"), "- Plain [text].");
});

test("code spans close only on a backtick run of their own length", () => {
  const line = "Use ``a`[x](../outside.md)`` and `[y](docs/y.md)` but [z](docs/z.md) ``` x";
  assert.equal(
    absolutizeLinks(line, blob),
    `Use \`\`a\`[x](../outside.md)\`\` and \`[y](docs/y.md)\` but [z](${blob}/docs/z.md) \`\`\` x`,
  );
  // An unmatched run is prose: its links are rewritten.
  assert.equal(absolutizeLinks("`` [a](docs/a.md)", blob), `\`\` [a](${blob}/docs/a.md)`);
  // A reference used only inside a code span is not carried over.
  const changelog =
    "## 1.0.0 — 2026-12-03\n\n- ``a`[x][ref]`` only.\n\n## 0.1.0 — 2026-01-01\n\n- x\n\n[ref]: docs/ref.md\n";
  const notes = releaseNotes({ changelog, version: "1.0.0", repository });
  assert.doesNotMatch(notes, /\[ref\]:/);
});

test("a reference definition with its destination on the next line keeps it", () => {
  const changelog = [
    "## 1.0.0 — 2026-12-03",
    "",
    "- See [the guide][migration] and [local][here].",
    "",
    "[here]:",
    "  docs/here.md",
    "",
    "## 0.9.0 — 2026-01-01",
    "",
    "- Older.",
    "",
    "[migration]:",
    "   <docs/migrate.md>",
    '   "Title"',
  ].join("\n");
  const notes = releaseNotes({ changelog, version: "1.0.0", repository });
  assert.ok(notes.includes(`[here]: ${blob}/docs/here.md\n`), notes);
  assert.ok(notes.endsWith(`[migration]: <${blob}/docs/migrate.md>\n`), notes);
});

test("the CLI prints the body, or fails before anything is published", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "kb-release-notes-"));
  try {
    const changelogPath = path.join(dir, "CHANGELOG.md");
    const manifestPath = path.join(dir, "dist-manifest.json");
    writeFileSync(changelogPath, changelog);
    writeFileSync(manifestPath, JSON.stringify({ announcement_github_body: "## Install\n\n" }));
    const run = (...args) => spawnSync(process.execPath, [script, ...args], { encoding: "utf8" });

    const full = run("1.0.0", changelogPath, repository, manifestPath);
    assert.equal(full.status, 0, full.stderr);
    assert.ok(
      full.stdout.startsWith(
        "First.\n\n### Notes\n\n- Old.\n\n## Install\n\n## Container images & release assets\n",
      ),
      full.stdout,
    );
    assert.ok(
      full.stdout.includes(
        "`source.tar.gz` contains the `kb` Rust CLI workspace (`apps/cli`) only",
      ),
    );
    assert.equal(run("1.0.0", changelogPath, repository).stdout, "First.\n\n### Notes\n\n- Old.\n");

    const unreleased = run("1.1.0", changelogPath, repository);
    assert.equal(unreleased.status, 1);
    assert.equal(unreleased.stdout, "");
    assert.match(unreleased.stderr, /^release-notes: CHANGELOG\.md "## 1\.1\.0" is not dated/);

    writeFileSync(manifestPath, "{}");
    assert.match(
      run("1.0.0", changelogPath, repository, manifestPath).stderr,
      /no announcement_github_body/,
    );
    assert.equal(run("v1.0.0", changelogPath, repository).status, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
