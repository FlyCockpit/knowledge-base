// All checks and CLI builds gate staging. All staging gates the public
// release, and that release gates the container tags and Homebrew formula.
//
// This test reads the job graph of .github/workflows/release.yml (`needs`,
// `if`, `permissions`, `environment`) and simulates GitHub's job scheduling:
// a job runs when its `if` holds (with the implicit `success()` when the
// expression calls no status function), and is skipped otherwise. A run is
// never dispatched; the simulation is deliberately conservative (`success()`
// looks only at direct needs, so it lets jobs run at least as often as
// GitHub does).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const workflowPath = path.join(here, "../../.github/workflows/release.yml");
const workflow = readFileSync(workflowPath, "utf8");

/** Job-level `needs`, `if`, `permissions` and `environment` of every job. */
function parseJobs(text) {
  const lines = text.split("\n");
  const start = lines.indexOf("jobs:");
  assert.notEqual(start, -1, "release.yml has no top-level jobs:");
  const jobs = new Map();
  let job = null;
  for (let i = start + 1; i < lines.length; i++) {
    const line = lines[i];
    if (/^\S/.test(line) && !line.startsWith("#")) break;
    const header = /^ {2}([A-Za-z0-9_-]+):\s*$/.exec(line);
    if (header) {
      job = { name: header[1], needs: [], if: null, writes: false };
      jobs.set(job.name, job);
      continue;
    }
    const key = /^ {4}([A-Za-z-]+):(.*)$/.exec(line);
    if (!job || !key) continue;
    const [, name, rest] = key;
    const value = rest.trim();
    // The indented lines of a block value (list items, folded scalars, maps).
    const block = () => {
      const body = [];
      while (i + 1 < lines.length && (/^ {6}/.test(lines[i + 1]) || lines[i + 1].trim() === "")) {
        i++;
        if (lines[i].trim() !== "" && !lines[i].trim().startsWith("#")) body.push(lines[i].trim());
      }
      return body;
    };
    if (name === "needs") {
      if (value === "") job.needs = block().map((item) => item.replace(/^- /, "").trim());
      else if (value.startsWith("["))
        job.needs = value
          .slice(1, -1)
          .split(",")
          .map((s) => s.trim());
      else job.needs = [value];
    } else if (name === "if") {
      const expression = value === ">-" || value === ">" ? block().join(" ") : value;
      job.if = expression.replace(/^\$\{\{\s*/, "").replace(/\s*\}\}$/, "");
    } else if (name === "permissions") {
      if (value === "") job.writes ||= block().some((entry) => /:\s*write$/.test(entry));
      else job.writes ||= /write/.test(value);
    } else if (name === "environment") {
      job.writes = true;
    }
  }
  for (const each of jobs.values()) {
    for (const need of each.needs)
      assert.ok(jobs.has(need), `${each.name} needs unknown job ${need}`);
  }
  // The simulation treats a job's result as the result of all its steps and
  // matrix legs. Settings that let a failed step or leg count as success are
  // not modelled, so they are refused anywhere in the workflow.
  assert.doesNotMatch(text, /^\s*continue-on-error:/m, "continue-on-error is not modelled");
  return jobs;
}

// ── GitHub expression subset ────────────────────────────────────────────────

function tokenize(source) {
  const tokens = [];
  const pattern =
    /\s*(?:(&&|\|\||==|!=|!|\(|\)|,)|'((?:[^']|'')*)'|(null|true|false)\b|([A-Za-z_][A-Za-z0-9_-]*(?:\.[A-Za-z_][A-Za-z0-9_-]*)*))/y;
  let at = 0;
  while (at < source.length) {
    if (/^\s*$/.test(source.slice(at))) break;
    pattern.lastIndex = at;
    const match = pattern.exec(source);
    if (!match)
      throw new Error(`unsupported expression syntax at ${JSON.stringify(source.slice(at))}`);
    at = pattern.lastIndex;
    if (match[1]) tokens.push({ op: match[1] });
    else if (match[2] !== undefined) tokens.push({ value: match[2].replaceAll("''", "'") });
    else if (match[3]) tokens.push({ value: JSON.parse(match[3]) });
    else tokens.push({ ref: match[4] });
  }
  return tokens;
}

const STATUS_FUNCTIONS = ["success", "failure", "always", "cancelled"];

/**
 * Evaluate a job-level `if`. `ref(path)` resolves a context path; `status`
 * the status functions; `opaque` maps whole sub-expressions the subset does
 * not model (fromJson(...)...) to their value, so an unknown construct fails
 * the test instead of being guessed.
 */
function evaluate(expression, { ref, status, opaque = {} }) {
  let source = expression;
  for (const [text, value] of Object.entries(opaque)) {
    source = source.split(text).join(value === null ? "null" : `'${value}'`);
  }
  const tokens = tokenize(source);
  let at = 0;
  const peek = () => tokens[at];
  const take = (op) => {
    if (peek()?.op !== op) throw new Error(`expected ${op} in ${expression}`);
    at++;
  };
  const primary = () => {
    const token = tokens[at++];
    if (!token) throw new Error(`unexpected end of ${expression}`);
    if (token.op === "!") return !truthy(primary());
    if (token.op === "(") {
      const value = or();
      take(")");
      return value;
    }
    if ("value" in token) return token.value;
    if (token.ref) {
      if (peek()?.op === "(") {
        if (!STATUS_FUNCTIONS.includes(token.ref))
          throw new Error(`unsupported function ${token.ref}()`);
        take("(");
        take(")");
        return status(token.ref);
      }
      return ref(token.ref);
    }
    throw new Error(`unexpected token in ${expression}`);
  };
  const comparison = () => {
    let left = primary();
    while (peek()?.op === "==" || peek()?.op === "!=") {
      const { op } = tokens[at++];
      const right = primary();
      left = op === "==" ? loose(left) === loose(right) : loose(left) !== loose(right);
    }
    return left;
  };
  const and = () => {
    let value = comparison();
    while (peek()?.op === "&&") {
      at++;
      const right = comparison();
      value = truthy(value) ? right : value;
    }
    return value;
  };
  const or = () => {
    let value = and();
    while (peek()?.op === "||") {
      at++;
      const right = and();
      value = truthy(value) ? value : right;
    }
    return value;
  };
  const value = or();
  if (at !== tokens.length) throw new Error(`trailing tokens in ${expression}`);
  return truthy(value);
}

const truthy = (value) =>
  value !== null && value !== false && value !== "" && value !== 0 && value !== undefined;
// GitHub compares strings case-insensitively; booleans and null as themselves.
const loose = (value) => (typeof value === "string" ? value.toLowerCase() : value);

// ── Scheduling simulation ───────────────────────────────────────────────────

// Sub-expressions outside the modelled subset, with the value a CLI release
// plan has (cargo-dist always plans local artifacts for this repository).
const OPAQUE = {
  "fromJson(needs.plan-cli-release.outputs.val).ci.github.artifacts_matrix.include": "matrix",
};

/**
 * Run the graph once. `outcome(job)` is the result a job that runs ends with
 * (default "success"). Returns each job's result: success, failure,
 * cancelled or skipped.
 */
function simulate(jobs, { dryRun, cliPresent, outcome = () => "success" }) {
  const results = new Map();
  const visit = (name, path = []) => {
    if (results.has(name)) return results.get(name);
    assert.ok(!path.includes(name), `needs cycle through ${name}`);
    const job = jobs.get(name);
    const needs = new Map(job.needs.map((need) => [need, visit(need, [...path, name])]));
    const expression = job.if ?? "success()";
    const explicitStatus = STATUS_FUNCTIONS.some((fn) =>
      new RegExp(`\\b${fn}\\(\\)`).test(expression),
    );
    const ref = (pathName) => {
      if (pathName === "inputs.dry_run") return dryRun;
      const needRef = /^needs\.([A-Za-z0-9_-]+)\.(result|outputs\.([A-Za-z0-9_-]+))$/.exec(
        pathName,
      );
      if (needRef) {
        const [, need, field, output] = needRef;
        assert.ok(needs.has(need), `${name}'s if reads ${need}, which it does not need`);
        if (field === "result") return needs.get(need);
        if (need === "validate" && output === "cli_present") {
          return needs.get("validate") === "success" ? String(cliPresent) : "";
        }
        throw new Error(`unmodelled output ${pathName} in ${name}`);
      }
      throw new Error(`unmodelled reference ${pathName} in ${name}`);
    };
    const all = [...needs.values()];
    const status = (fn) => {
      if (fn === "always") return true;
      if (fn === "cancelled") return false;
      if (fn === "failure") return all.some((result) => result === "failure");
      return all.every((result) => result === "success");
    };
    const runs =
      evaluate(expression, { ref, status, opaque: OPAQUE }) &&
      (explicitStatus || status("success"));
    const result = runs ? outcome(name) : "skipped";
    results.set(name, result);
    return result;
  };
  for (const name of jobs.keys()) visit(name);
  return results;
}

/** Jobs that can publish: a write permission or a deployment environment. */
const writers = (jobs) => [...jobs.values()].filter((job) => job.writes).map((job) => job.name);

function descendants(jobs, roots) {
  const found = new Set(roots);
  let grew = true;
  while (grew) {
    grew = false;
    for (const job of jobs.values()) {
      if (!found.has(job.name) && job.needs.some((need) => found.has(need))) {
        found.add(job.name);
        grew = true;
      }
    }
  }
  return found;
}

/**
 * Every way the all-or-nothing rule is broken: a gate (a job that runs in a
 * real release and is neither a writer nor downstream of one: every check
 * and build) that fails, is cancelled or is skipped (with the CLI present)
 * while some writer still runs.
 */
function violations(text) {
  const jobs = parseJobs(text);
  const publishing = writers(jobs);
  const downstream = descendants(jobs, publishing);
  const release = simulate(jobs, { dryRun: false, cliPresent: true });
  const gates = [...jobs.keys()].filter(
    (name) => release.get(name) === "success" && !downstream.has(name),
  );
  const found = [];
  for (const gate of gates) {
    for (const bad of ["failure", "cancelled", "skipped"]) {
      const results = simulate(jobs, {
        dryRun: false,
        cliPresent: true,
        outcome: (name) => (name === gate ? bad : "success"),
      });
      for (const writer of publishing) {
        if (results.get(writer) !== "skipped")
          found.push(`${writer} runs after ${gate} ends ${bad}`);
      }
    }
  }
  return { jobs, gates, publishing, found };
}

// ── Tests ───────────────────────────────────────────────────────────────────

test("no publishing job runs unless every check and CLI artifact build passed", () => {
  const { gates, publishing, found } = violations(workflow);
  for (const writer of [
    "draft-cli-release",
    "build-containers",
    "stage-containers",
    "publish-containers",
    "publish-cli-release",
    "publish-homebrew-formula",
  ]) {
    assert.ok(publishing.includes(writer), `${writer} is no longer recognised as publishing`);
  }
  for (const gate of [
    "validate",
    "node-checks",
    "release-preflight",
    "plan-cli-release",
    "build-cli-local-artifacts",
    "build-cli-global-artifacts",
    "verify-cli-release",
  ]) {
    assert.ok(gates.includes(gate), `${gate} is no longer a gate of the release`);
  }
  assert.deepEqual(found, []);
});

test("failure or skipping anywhere in staging blocks every public release surface", () => {
  const jobs = parseJobs(workflow);
  for (const gate of ["draft-cli-release", "build-containers", "stage-containers"]) {
    for (const bad of ["failure", "cancelled", "skipped"]) {
      const results = simulate(jobs, {
        dryRun: false,
        cliPresent: true,
        outcome: (name) => (name === gate ? bad : "success"),
      });
      for (const job of ["publish-cli-release", "publish-containers", "publish-homebrew-formula"]) {
        assert.equal(results.get(job), "skipped", `${job} after ${gate} ended ${bad}`);
      }
    }
  }
});

test("only successful GitHub publication authorizes image promotion and the tap", () => {
  const jobs = parseJobs(workflow);
  for (const bad of ["failure", "cancelled", "skipped"]) {
    const results = simulate(jobs, {
      dryRun: false,
      cliPresent: true,
      outcome: (name) => (name === "publish-cli-release" ? bad : "success"),
    });
    assert.equal(results.get("stage-containers"), "success");
    assert.equal(results.get("publish-containers"), "skipped");
    assert.equal(results.get("publish-homebrew-formula"), "skipped");
  }
});

test("the publication job rechecks both attested aliases before publishing the draft", () => {
  const publish = workflow
    .split("  publish-cli-release:\n")[1]
    .split("  publish-homebrew-formula:")[0];
  const commitPoint = publish.indexOf("github-release.sh publish");
  assert.ok(commitPoint > 0);
  for (const name of ["app", "worker"]) {
    const digest = publish.indexOf("release-index-" + name + "/index-digest");
    assert.ok(digest >= 0 && digest < commitPoint);
  }
  assert.equal(publish.match(/publish-image-tags.sh check/g)?.length, 2);
  assert.doesNotMatch(publish, /packages: write/);
});

test("a full release runs every publishing job and nothing of a dry run", () => {
  const jobs = parseJobs(workflow);
  const results = simulate(jobs, { dryRun: false, cliPresent: true });
  for (const writer of writers(jobs)) assert.equal(results.get(writer), "success", writer);
  assert.equal(results.get("release-summary"), "success");
  assert.equal(results.get("build-containers-dry-run"), "skipped");
  assert.equal(results.get("verify-cli-release"), "success");
});

test("a dry run publishes nothing and still runs every check, build and verification", () => {
  const jobs = parseJobs(workflow);
  const results = simulate(jobs, { dryRun: true, cliPresent: true });
  for (const writer of writers(jobs)) assert.equal(results.get(writer), "skipped", writer);
  for (const job of [
    "validate",
    "node-checks",
    "release-preflight",
    "plan-cli-release",
    "build-cli-local-artifacts",
    "build-cli-global-artifacts",
    "build-containers-dry-run",
    "verify-cli-release",
    "release-summary",
  ]) {
    assert.equal(results.get(job), "success", job);
  }
});

test("a dry run whose CLI build fails does not report success", () => {
  const jobs = parseJobs(workflow);
  const results = simulate(jobs, {
    dryRun: true,
    cliPresent: true,
    outcome: (name) => (name === "build-cli-local-artifacts" ? "failure" : "success"),
  });
  assert.equal(results.get("verify-cli-release"), "skipped");
  assert.equal(results.get("release-summary"), "skipped");
});

test("a repository without the CLI still publishes its containers", () => {
  const jobs = parseJobs(workflow);
  const results = simulate(jobs, { dryRun: false, cliPresent: false });
  for (const cli of [
    "release-preflight",
    "plan-cli-release",
    "build-cli-local-artifacts",
    "build-cli-global-artifacts",
    "verify-cli-release",
    "draft-cli-release",
  ]) {
    assert.equal(results.get(cli), "skipped", cli);
  }
  assert.equal(results.get("build-containers"), "success");
  assert.equal(results.get("stage-containers"), "success");
  assert.equal(results.get("publish-containers"), "success");
  assert.equal(results.get("publish-cli-release"), "skipped");
  assert.equal(results.get("publish-homebrew-formula"), "skipped");
  assert.equal(results.get("release-summary"), "success");
});

test("the check catches the 2026-12-09 graph, where containers did not wait for CLI builds", () => {
  // The workflow before the fix: build-containers needed only the checks.
  const cliJob =
    /plan-cli-release|build-cli-(?:local|global)-artifacts|verify-cli-release|draft-cli-release/;
  const before = workflow.replace(/^ {2}build-containers:\n[\s\S]*?(?=^ {2}\S)/m, (job) =>
    job
      .split("\n")
      .filter((line) => !(/^ {6}- /.test(line) || /^ {6}&& /.test(line)) || !cliJob.test(line))
      .join("\n"),
  );
  assert.notEqual(
    before,
    workflow,
    "the mutation no longer applies; update it to the current needs block",
  );
  const { found } = violations(before);
  assert.ok(
    found.includes("build-containers runs after build-cli-local-artifacts ends failure"),
    found.join("\n"),
  );
});

test("the check catches a skipped CLI build accepted while the CLI is present", () => {
  // A skipped CLI job may only stand in for success in a repository without the CLI.
  const loose = workflow.replace(/^ {2}build-containers:\n[\s\S]*?(?=^ {2}\S)/m, (job) =>
    job.replaceAll(
      /\(needs\.validate\.outputs\.cli_present == 'false' && (needs\.[a-z-]+\.result == 'skipped')\)/g,
      "$1",
    ),
  );
  assert.notEqual(loose, workflow, "the mutation no longer applies");
  const { found } = violations(loose);
  assert.ok(
    found.includes("build-containers runs after build-cli-local-artifacts ends skipped"),
    found.join("\n"),
  );
});

test("failure-tolerating settings the simulation does not model are refused", () => {
  const tolerant = workflow.replace(
    /^( {2}build-cli-local-artifacts:\n)/m,
    "$1    continue-on-error: true\n",
  );
  assert.notEqual(tolerant, workflow, "the mutation no longer applies");
  assert.throws(() => parseJobs(tolerant), /continue-on-error is not modelled/);
});

test("the expression subset follows GitHub's rules", () => {
  const status = () => true;
  const ref = (name) => ({ a: "success", b: "Success", n: null })[name];
  assert.equal(evaluate("a == 'SUCCESS'", { ref, status }), true);
  assert.equal(evaluate("b == 'success' && !n", { ref, status }), true);
  assert.equal(evaluate("a == 'failure' || (n == null && a != 'x')", { ref, status }), true);
  assert.throws(() => evaluate("contains(a, 'x')", { ref, status }), /unsupported function/);
  assert.throws(() => evaluate("a[0]", { ref, status }), /unsupported expression syntax/);
});

test("CLI consumers only read artifacts from completed producers", () => {
  const local = workflow
    .split("  build-cli-local-artifacts:\n")[1]
    .split("  build-cli-global-artifacts:")[0];
  const verify = workflow.split("  verify-cli-release:\n")[1].split("  release-summary:")[0];
  assert.match(local, /name: artifacts-plan-dist-manifest/);
  assert.doesNotMatch(local, /pattern: artifacts-/);
  assert.equal(verify.match(/pattern: artifacts-\*/g)?.length, 1);
  assert.ok(
    verify.indexOf("pattern: artifacts-*") < verify.indexOf("uses: actions/upload-artifact"),
  );
});

test("all attestation subjects get one retry and an exhausted retry fails the job", () => {
  const action = readFileSync(
    path.join(here, "../../.github/actions/attest-with-retry/action.yml"),
    "utf8",
  );
  assert.doesNotMatch(workflow, /uses: actions\/attest@/);
  assert.equal(workflow.match(/uses: \.\/\.github\/actions\/attest-with-retry/g)?.length, 4);
  assert.equal(action.match(/uses: actions\/attest@[a-f0-9]{40}/g)?.length, 2);
  assert.equal(action.match(/continue-on-error: true/g)?.length, 1);
  assert.match(action, /id: attest\n {6}continue-on-error: true/);
  assert.match(action, /if: steps\.attest\.outcome == 'failure'\n {6}uses: actions\/attest@/);
});

test("the verifier rejects an incorrect sidecar for each published archive", {
  skip: process.platform !== "linux",
}, (t) => {
  const workspace = mkdtempSync(path.join(tmpdir(), "kb-release-sums-"));
  t.after(() => rmSync(workspace, { recursive: true, force: true }));
  const cli = path.join(workspace, "apps/cli");
  const distrib = path.join(cli, "target/distrib");
  mkdirSync(distrib, { recursive: true });
  writeFileSync(path.join(cli, "dist-manifest.json"), "{}");
  const archives = [
    "kb-x86_64-unknown-linux-musl.tar.xz",
    "kb-aarch64-unknown-linux-musl.tar.xz",
    "kb-x86_64-apple-darwin.tar.xz",
    "kb-aarch64-apple-darwin.tar.xz",
    "kb-x86_64-pc-windows-msvc.zip",
    "source.tar.gz",
  ];
  const digest = createHash("sha256").update("artifact").digest("hex");
  for (const name of [
    ...archives,
    "kb-installer.sh",
    "kb-installer.ps1",
    "THIRD_PARTY_LICENSES.html",
  ]) {
    writeFileSync(path.join(distrib, name), "artifact");
  }
  const checksums = archives.map((name) => digest + " *" + name);
  writeFileSync(path.join(distrib, "sha256.sum"), checksums.join("\n") + "\n");
  for (const [index, name] of archives.entries()) {
    writeFileSync(path.join(distrib, name + ".sha256"), checksums[index] + "\n");
  }
  const step =
    /- name: Check CLI archives and checksums\n {8}shell: bash\n {8}run: \|\n((?: {10}.*\n)+)/.exec(
      workflow,
    );
  assert.ok(step);
  const verify = () =>
    spawnSync("bash", ["-c", step[1]], {
      cwd: workspace,
      env: { PATH: process.env.PATH, RUNNER_TEMP: workspace },
      encoding: "utf8",
    });
  const checked = verify();
  assert.equal(checked.status, 0, checked.stderr);
  for (const [index, archive] of archives.entries()) {
    const file = path.join(distrib, archive + ".sha256");
    writeFileSync(file, checksums[(index + 1) % checksums.length] + "\n");
    const bad = verify();
    assert.notEqual(bad.status, 0, archive);
    assert.ok(bad.stdout.includes(archive + ".sha256 does not match"));
    writeFileSync(file, checksums[index] + "\n");
  }
});

test("publication verifies the draft and an older release cannot replace Latest", {
  skip: process.platform !== "linux",
}, (t) => {
  const work = mkdtempSync(path.join(tmpdir(), "kb-release-"));
  t.after(() => rmSync(work, { recursive: true, force: true }));
  const bundle = path.join(work, "bundle");
  const assets = path.join(bundle, "assets");
  mkdirSync(assets, { recursive: true });
  const manifest = JSON.stringify({ announcement_title: "kb v1.2.3" });
  writeFileSync(path.join(assets, "dist-manifest.json"), manifest);
  writeFileSync(path.join(bundle, "notes.md"), "Release notes\n");
  const statePath = path.join(work, "state.json");
  const output = path.join(work, "output");
  const tag = "v1.2.3";
  const commit = "a".repeat(40);
  const state = {
    tagCommit: "",
    draft: null,
    newer: null,
    failRef: false,
    losePublishResponse: false,
    fixture: {
      id: 12,
      tag_name: tag,
      target_commitish: commit,
      name: "kb v1.2.3",
      body: "Release notes",
      draft: true,
      prerelease: false,
      assets: [
        {
          id: 13,
          name: "dist-manifest.json",
          state: "uploaded",
          digest: "sha256:" + createHash("sha256").update(manifest).digest("hex"),
        },
      ],
    },
    patches: 0,
  };
  const save = () => writeFileSync(statePath, JSON.stringify(state));
  save();

  writeFileSync(
    path.join(work, "gh"),
    "#!" + process.execPath + "\n" + "(" + fakeReleaseApi.toString() + ")()\n",
    { mode: 0o755 },
  );
  const invoke = (operation, ...args) =>
    spawnSync("bash", [path.join(here, "github-release.sh"), operation, tag, ...args], {
      encoding: "utf8",
      env: {
        PATH: work + path.delimiter + process.env.PATH,
        GITHUB_REPOSITORY: "example/kb",
        GITHUB_SHA: commit,
        GITHUB_OUTPUT: output,
        TEST_RELEASE_STATE: statePath,
      },
    });
  const created = invoke("draft", bundle);
  assert.equal(created.status, 0, created.stderr);
  assert.equal(JSON.parse(readFileSync(statePath, "utf8")).tagCommit, "");
  const fingerprint = /^assets=(.+)$/m.exec(readFileSync(output, "utf8"))[1];

  state.draft = { ...state.fixture, assets: [{ ...state.fixture.assets[0], id: 14 }] };
  save();
  assert.match(invoke("publish", "12", fingerprint).stderr, /checked draft changed/);
  assert.equal(JSON.parse(readFileSync(statePath, "utf8")).patches, 0);
  state.draft = state.fixture;
  state.tagCommit = "b".repeat(40);
  save();
  assert.match(invoke("publish", "12", fingerprint).stderr, /already points to/);

  state.tagCommit = "";
  state.failRef = true;
  save();
  assert.match(invoke("publish", "12", fingerprint).stderr, /Could not read tag/);
  assert.equal(JSON.parse(readFileSync(statePath, "utf8")).patches, 0);
  state.failRef = false;
  state.losePublishResponse = true;
  save();
  assert.notEqual(invoke("publish", "12", fingerprint).status, 0);
  for (let attempt = 0; attempt < 2; attempt++) {
    const published = invoke("publish", "12", fingerprint);
    assert.equal(published.status, 0, published.stderr);
  }
  const publishedState = JSON.parse(readFileSync(statePath, "utf8"));
  assert.equal(publishedState.patches, 1);
  assert.equal(publishedState.tagCommit, commit);
  assert.equal(publishedState.draft.draft, false);
  assert.equal(publishedState.latest, "make_latest=true");

  state.tagCommit = "";
  state.losePublishResponse = false;
  state.newer = { tag_name: "v1.10.0", draft: false, prerelease: false };
  save();
  assert.equal(invoke("publish", "12", fingerprint).status, 0);
  assert.equal(JSON.parse(readFileSync(statePath, "utf8")).latest, "make_latest=false");
  writeFileSync(output, "");
  assert.equal(invoke("latest").status, 0);
  assert.equal(readFileSync(output, "utf8"), "");
});

function fakeReleaseApi() {
  const { readFileSync, writeFileSync } = require("node:fs");
  const statePath = process.env.TEST_RELEASE_STATE;
  const state = JSON.parse(readFileSync(statePath, "utf8"));
  const args = process.argv.slice(2);
  const endpoint = args.find((arg) => arg.startsWith("repos/"));
  let result;
  if (args[0] === "release" && args[1] === "create" && args.includes("--draft")) {
    state.draft = state.fixture;
    result = state.draft;
  } else if (endpoint?.includes("/git/matching-refs/tags/")) {
    if (state.failRef) process.exit(1);
    result = state.tagCommit
      ? [{ ref: "refs/tags/v1.2.3", object: { type: "commit", sha: state.tagCommit } }]
      : [];
  } else if (endpoint?.endsWith("/releases?per_page=100")) {
    result = [state.draft, state.newer].filter(Boolean);
  } else if (endpoint?.endsWith("/releases/12") || endpoint?.endsWith("/releases/tags/v1.2.3")) {
    if (args.includes("PATCH") && args.includes("draft=false")) {
      state.patches++;
      state.latest = args.find((arg) => arg.startsWith("make_latest="));
      state.draft.draft = false;
      state.tagCommit = state.draft.target_commitish;
    }
    result = state.draft;
  } else {
    process.exit(1);
  }
  writeFileSync(statePath, JSON.stringify(state));
  if (args.includes("PATCH") && state.losePublishResponse) process.exit(1);
  process.stdout.write(JSON.stringify(result));
}

test("promotion stops if the final version alias read disagrees or fails", {
  skip: process.platform !== "linux",
}, (t) => {
  const work = mkdtempSync(path.join(tmpdir(), "kb-release-alias-"));
  t.after(() => rmSync(work, { recursive: true, force: true }));
  writeFileSync(
    path.join(work, "docker"),
    `#!/usr/bin/env bash
set -eu
if [ "$3" = create ]; then
  touch wrote-tag
  exit 1
fi
if [ "$4" = registry.example/kb:v1.2.3 ] && [ -f inspected ]; then
  if [ "$MOCK_LOOKUP" = error ]; then echo "registry unavailable" >&2; exit 1; fi
  printf '{"digest":"sha256:%064d"}\n' 2
else
  if [ "$4" = registry.example/kb:v1.2.3 ]; then touch inspected; fi
  echo "$4: not found" >&2
  exit 1
fi
`,
    { mode: 0o755 },
  );
  for (const [lookup, message] of [
    ["conflict", /v1\.2\.3 already points to/],
    ["error", /registry unavailable/],
  ]) {
    rmSync(path.join(work, "inspected"), { force: true });
    const result = spawnSync(
      "bash",
      [
        path.join(here, "publish-image-tags.sh"),
        "publish",
        "registry.example/kb",
        "sha256:" + "1".repeat(64),
        "v1.2.3",
        "1.2.3",
      ],
      {
        cwd: work,
        env: {
          PATH: work + path.delimiter + process.env.PATH,
          GITHUB_SHA: "a".repeat(40),
          MOCK_LOOKUP: lookup,
        },
        encoding: "utf8",
      },
    );
    assert.equal(result.status, 1);
    assert.match(result.stderr, message);
    assert.deepEqual(readdirSync(work).sort(), ["docker", "inspected"]);
  }
});
