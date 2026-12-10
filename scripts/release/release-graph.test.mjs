// The Release workflow is all or nothing: no job that can publish anything
// (a write permission or the `release` environment) may run before every
// check and every CLI artifact build of that run has passed. On 2026-12-09 a
// hung CLI build left a release half-published because the container jobs did
// not wait for the CLI builds.
//
// This test reads the job graph of .github/workflows/release.yml (`needs`,
// `if`, `permissions`, `environment`) and simulates GitHub's job scheduling:
// a job runs when its `if` holds (with the implicit `success()` when the
// expression calls no status function), and is skipped otherwise. A run is
// never dispatched; the simulation is deliberately conservative (`success()`
// looks only at direct needs, so it lets jobs run at least as often as
// GitHub does).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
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
    "build-containers",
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
  ]) {
    assert.equal(results.get(cli), "skipped", cli);
  }
  assert.equal(results.get("build-containers"), "success");
  assert.equal(results.get("publish-containers"), "success");
  assert.equal(results.get("publish-cli-release"), "skipped");
  assert.equal(results.get("publish-homebrew-formula"), "skipped");
  assert.equal(results.get("release-summary"), "success");
});

test("the check catches the 2026-12-09 graph, where containers did not wait for CLI builds", () => {
  // The workflow before the fix: build-containers needed only the checks.
  const cliJob = /plan-cli-release|build-cli-(?:local|global)-artifacts|verify-cli-release/;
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
