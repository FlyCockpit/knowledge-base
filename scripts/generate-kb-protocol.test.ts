import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { KB_TOOL_NAMES } from "../packages/api/src/lib/kb/protocol/catalog.js";
import { kbReadToolSchemas } from "../packages/api/src/lib/kb/protocol/reads.js";
import { kbWriteToolSchemas } from "../packages/api/src/lib/kb/protocol/writes.js";
import { checkDocCitations } from "./check-doc-citations.js";
import {
  checkKbProtocolArtifacts,
  generateKbProtocolArtifacts,
  writeKbProtocolArtifacts,
} from "./generate-kb-protocol.js";
import {
  assertPortableInputSchema,
  PORTABLE_TOOL_NAME,
  projectAdvertisedInput,
} from "./lib/advertised-schema.js";
import { assertNoUndeclaredRefinements, zodToJsonSchema } from "./lib/zod-json-schema.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const SCHEMA_PATH = join(ROOT, "packages/api/src/lib/kb/protocol/schema.json");

test("generator is deterministic", () => {
  const first = generateKbProtocolArtifacts();
  const second = generateKbProtocolArtifacts();
  assert.equal(JSON.stringify(first), JSON.stringify(second));
});

test("write twice yields byte-identical artifacts", () => {
  const trackedSchema = readFileSync(SCHEMA_PATH, "utf8");
  const directory = mkdtempSync(join(tmpdir(), "kb-protocol-test-"));
  try {
    writeKbProtocolArtifacts(directory);
    const schemaOnce = readFileSync(join(directory, "schema.json"), "utf8");
    writeKbProtocolArtifacts(directory);
    const schemaTwice = readFileSync(join(directory, "schema.json"), "utf8");
    assert.equal(schemaOnce, schemaTwice);
    assert.equal(readFileSync(SCHEMA_PATH, "utf8"), trackedSchema);
    assert.equal(checkKbProtocolArtifacts(directory), true);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("check fails when generated artifacts drift", () => {
  const trackedSchema = readFileSync(SCHEMA_PATH, "utf8");
  const directory = mkdtempSync(join(tmpdir(), "kb-protocol-test-"));
  try {
    writeKbProtocolArtifacts(directory);
    const original = readFileSync(join(directory, "schema.json"), "utf8");
    writeFileSync(join(directory, "schema.json"), `${original}\n`);
    assert.equal(checkKbProtocolArtifacts(directory), false);
    writeFileSync(join(directory, "schema.json"), original);
    const fixturesPath = join(directory, "fixtures.json");
    rmSync(fixturesPath);
    assert.equal(checkKbProtocolArtifacts(directory), false);
    writeKbProtocolArtifacts(directory);
    assert.equal(readFileSync(SCHEMA_PATH, "utf8"), trackedSchema);
    assert.equal(checkKbProtocolArtifacts(directory), true);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("request-metadata schema drift fails the generator check", () => {
  const directory = mkdtempSync(join(tmpdir(), "kb-protocol-meta-test-"));
  try {
    writeKbProtocolArtifacts(directory);
    const path = join(directory, "schema.json");
    const artifact = JSON.parse(readFileSync(path, "utf8")) as {
      requestMeta: { properties: Record<string, unknown> };
    };
    assert.ok(artifact.requestMeta.properties["io.modelcontextprotocol/related-task"]);
    delete artifact.requestMeta.properties["io.modelcontextprotocol/related-task"];
    writeFileSync(path, JSON.stringify(artifact));
    assert.equal(checkKbProtocolArtifacts(directory), false);
    const cases = generateKbProtocolArtifacts().fixtures.requestMetadata;
    for (const value of [5, { taskId: 1 }]) {
      const row = cases.find(
        (row) =>
          JSON.stringify(row.value) ===
          JSON.stringify({ "io.modelcontextprotocol/related-task": value }),
      );
      assert.equal(row?.valid, false);
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("every declared refinement in the tool trees passes the contract audit", () => {
  for (const group of [kbReadToolSchemas, kbWriteToolSchemas]) {
    for (const tool of Object.values(group)) {
      assertNoUndeclaredRefinements(tool.input);
      assertNoUndeclaredRefinements(tool.output);
    }
  }
});

test("a refinement without an exported contract fails generation instead of being silently dropped", () => {
  const mutated = kbWriteToolSchemas.knowledge_bases_create.input.refine(() => false);
  assert.throws(() => assertNoUndeclaredRefinements(mutated), /no exported validation contract/);
  assert.throws(() => zodToJsonSchema(mutated, "input"), /no exported validation contract/);
});

test("contract payloads flow into the emitted JSON Schema", () => {
  const declared = zodToJsonSchema(
    kbReadToolSchemas.knowledge_structured_search.input,
    "input",
  ) as Record<string, unknown>;
  assert.deepEqual(declared["x-kb-iso-range"], {
    after: "timestamp.after",
    before: "timestamp.before",
  });
  assert.ok(Array.isArray(declared.anyOf));
  assert.ok(declared.anyOf.length > 0);
});

test("every advertised input schema is the portable projection of its validation contract", () => {
  const { schema, advertised } = generateKbProtocolArtifacts();
  assert.deepEqual(Object.keys(advertised.tools), [...KB_TOOL_NAMES]);
  for (const name of KB_TOOL_NAMES) {
    const input = advertised.tools[name] ?? {};
    assert.match(name, PORTABLE_TOOL_NAME);
    assertPortableInputSchema(name, input);
    const text = JSON.stringify(input);
    for (const banned of ['"$schema"', '"x-kb-', '"const"', '"oneOf"', '"allOf"', '"not"', '"if"'])
      assert.equal(text.includes(banned), false, `${name} ${banned}`);
    // Only the projection's own changes: the full contract still has its rules.
    assert.ok(JSON.stringify(schema.tools[name]?.input).includes('"$schema"'), name);
  }
  const apply = advertised.tools.knowledge_changes_apply as {
    description: string;
    properties: {
      changes: { items: { anyOf: { properties: { op: unknown } }[] } };
      dream: { properties: { redactionApplied: unknown } };
    };
  };
  assert.deepEqual(
    apply.properties.changes.items.anyOf.map((branch) => branch.properties.op),
    ["create", "replace", "delete", "assetPut", "assetRemove"].map((op) => ({
      type: "string",
      enum: [op],
    })),
  );
  assert.deepEqual(apply.properties.dream.properties.redactionApplied, {
    type: "boolean",
    description: "Must be true.",
  });
  assert.match(apply.description, /mode "dream", send dream and title/);
  const review = advertised.tools.knowledge_pull_requests_review as {
    description: string;
    properties: { confirm: unknown };
  };
  assert.deepEqual(review.properties.confirm, { type: "string", enum: ["MERGE", "CLOSE"] });
  assert.match(review.description, /"MERGE" when decision is "merge"/);
});

test("field rules become descriptions and unprojectable shapes fail generation", () => {
  const { advertised } = generateKbProtocolArtifacts();
  const create = advertised.tools.knowledge_documents_create as {
    properties: { path: { description: string } };
  };
  assert.match(create.properties.path.description, /relative repository path/);
  const upload = advertised.tools.knowledge_upload_write as {
    properties: { bytesBase64: { description: string } };
  };
  assert.match(upload.properties.bytesBase64.description, /base64 of 1 to 196608 bytes/);
  assert.equal(JSON.stringify(advertised.tools).includes("\\u0000"), false);
  const base = { type: "object", properties: {}, required: [] };
  assert.throws(
    () =>
      projectAdvertisedInput("t", {
        ...base,
        properties: { a: { type: "string", "x-kb-new-rule": true } },
      }),
    /no description for field rule x-kb-new-rule/,
  );
  const branch = (op: string) => ({
    type: "object",
    properties: { op: { type: "string", const: op }, a: { type: "string" } },
    required: ["op"],
  });
  assert.doesNotThrow(() =>
    projectAdvertisedInput("t", {
      ...base,
      properties: { x: { oneOf: [branch("a"), branch("b")] } },
    }),
  );
  assert.throws(
    () =>
      projectAdvertisedInput("t", {
        ...base,
        properties: { x: { oneOf: [branch("a"), branch("a")] } },
      }),
    /may overlap/,
  );
});

test("a changed root rule fails generation until its prose is reviewed", () => {
  const { schema } = generateKbProtocolArtifacts();
  const input = structuredClone(schema.tools.knowledge_bases_update?.input ?? {});
  assert.doesNotThrow(() => projectAdvertisedInput("knowledge_bases_update", input));
  assert.throws(
    () =>
      projectAdvertisedInput("knowledge_bases_update", {
        ...input,
        anyOf: [{ required: ["name"] }],
      }),
    /root rules changed/,
  );
  const search = structuredClone(schema.tools.knowledge_search?.input ?? {});
  assert.throws(
    () =>
      projectAdvertisedInput("knowledge_search", { ...search, allOf: [{ required: ["query"] }] }),
    /no prose in ROOT_RULES/,
  );
});

test("the portable-subset lint rejects every shape some provider family refuses", () => {
  const ok = { type: "object", properties: { a: { type: "string" } }, required: ["a"] };
  assert.doesNotThrow(() => assertPortableInputSchema("tool_ok", ok));
  const cases: [string, string, Record<string, unknown>][] = [
    ["tool name with a dot", "kb.search", ok],
    ["tool name over 64", `t${"x".repeat(64)}`, ok],
    ["root not an object", "t", { type: "string" }],
    ["root anyOf", "t", { ...ok, anyOf: [{ required: ["a"] }, { required: ["b"] }] }],
    ["$schema", "t", { ...ok, $schema: "https://json-schema.org/draft/2020-12/schema" }],
    ["type array", "t", { type: "object", properties: { a: { type: ["string", "null"] } } }],
    ["const", "t", { type: "object", properties: { a: { type: "string", const: "x" } } }],
    [
      "oneOf",
      "t",
      { type: "object", properties: { a: { oneOf: [{ type: "string" }, { type: "null" }] } } },
    ],
    [
      "custom keyword",
      "t",
      { type: "object", properties: { a: { type: "string", "x-kb-path": true } } },
    ],
    ["numeric enum", "t", { type: "object", properties: { a: { type: "integer", enum: [1, 2] } } }],
    ["empty enum", "t", { type: "object", properties: { a: { type: "string", enum: [] } } }],
    ["array without items", "t", { type: "object", properties: { a: { type: "array" } } }],
    [
      "items on a string",
      "t",
      { type: "object", properties: { a: { type: "string", items: {} } } },
    ],
    [
      "anyOf beside type",
      "t",
      {
        type: "object",
        properties: { a: { type: "string", anyOf: [{ type: "string" }, { type: "null" }] } },
      },
    ],
    ["open object", "t", { type: "object", additionalProperties: true, properties: {} }],
    [
      "property name with a dot",
      "t",
      { type: "object", properties: { "a.b": { type: "string" } } },
    ],
    ["required names an unknown property", "t", { ...ok, required: ["b"] }],
    ["not", "t", { type: "object", properties: { a: { type: "string", not: {} } } }],
    [
      "\\u escape",
      "t",
      { type: "object", properties: { a: { type: "string", pattern: "^[^\\u0000]*$" } } },
    ],
    [
      "lookahead",
      "t",
      { type: "object", properties: { a: { type: "string", pattern: "^(?!x)" } } },
    ],
    [
      "backreference",
      "t",
      { type: "object", properties: { a: { type: "string", pattern: "(a)\\1" } } },
    ],
  ];
  const nested = (levels: number): Record<string, unknown> =>
    levels === 0 ? { type: "string" } : { type: "object", properties: { a: nested(levels - 1) } };
  assert.doesNotThrow(() => assertPortableInputSchema("t", nested(10)));
  // Ten wrapping objects around an empty object: eleven object levels.
  const emptyAt = (levels: number): Record<string, unknown> =>
    levels === 0
      ? { type: "object", properties: {} }
      : { type: "object", properties: { a: emptyAt(levels - 1) } };
  assert.doesNotThrow(() => assertPortableInputSchema("t", emptyAt(9)));
  cases.push(
    ["objects nested deeper than 10", "t", nested(11)],
    ["eleven object levels ending in an object", "t", emptyAt(10)],
    ["anyOf not a list", "t", { type: "object", properties: { a: { type: "string", anyOf: 7 } } }],
    [
      "negative minLength",
      "t",
      { type: "object", properties: { a: { type: "string", minLength: -1 } } },
    ],
    [
      "fractional maxItems",
      "t",
      {
        type: "object",
        properties: { a: { type: "array", items: { type: "string" }, maxItems: 1.5 } },
      },
    ],
    [
      "string minimum",
      "t",
      { type: "object", properties: { a: { type: "integer", minimum: "1" } } },
    ],
    [
      "minLength above maxLength",
      "t",
      { type: "object", properties: { a: { type: "string", minLength: 3, maxLength: 2 } } },
    ],
  );
  for (const [label, tool, schema] of cases)
    assert.throws(() => assertPortableInputSchema(tool, schema), /not portable/, label);
});

// Task 68: examples are literal protocol fixtures, checked against live schemas.
const OPERATOR_DOCS = [
  "README.md",
  "SECURITY.md",
  "AGENTS.md",
  "sitemap.md",
  "apps/cli/README.md",
  "apps/cli/AGENTS.md",
  "apps/cli/SECURITY.md",
  "apps/cli/docs/adding-tokio.md",
  "apps/cli/docs/adding-sqlite.md",
  "docs/product.md",
  "docs/access-matrix.md",
  "docs/hosting.md",
  ...[
    "mcp",
    "git",
    "assets",
    "embeddings",
    "deploy",
    "backup-restore",
    "cli",
    "cockpit-adapter",
  ].map((name) => `docs/${name}.md`),
];
const doc = (path: string) => readFileSync(join(ROOT, path), "utf8");

test("operator examples use shared fixtures and input/output schemas, including empty/default and primary actions", () => {
  const fixtures = JSON.parse(doc("packages/api/src/lib/kb/protocol/fixtures.json")) as {
    tools: Record<
      string,
      {
        validInput: unknown;
        validOutput: unknown;
        validInputVariants: Array<{ value: unknown }>;
        validOutputVariants: Array<{ value: unknown }>;
      }
    >;
  };
  const examples = new Set<string>();
  const boundaryExamples = new Set<string>();
  for (const path of OPERATOR_DOCS) {
    for (const match of doc(path).matchAll(
      /```json kb\/1 (knowledge_\w+) (input|output)\n([\s\S]*?)\n```/g,
    )) {
      const name = match[1] ?? "";
      const direction = match[2] as "input" | "output";
      const value: unknown = JSON.parse(match[3] ?? "");
      const schemas = { ...kbReadToolSchemas, ...kbWriteToolSchemas };
      const schema = schemas[name as keyof typeof schemas];
      assert.ok(schema, `${path}: unknown tool ${name}`);
      schema[direction].parse(value);
      const fixture = fixtures.tools[name];
      assert.ok(fixture);
      const candidates =
        direction === "input"
          ? [fixture.validInput, ...fixture.validInputVariants.map((variant) => variant.value)]
          : [fixture.validOutput, ...fixture.validOutputVariants.map((variant) => variant.value)];
      assert.ok(
        candidates.some((candidate) => JSON.stringify(candidate) === JSON.stringify(value)),
        `${path}: ${name} ${direction} must come from a shared fixture`,
      );
      examples.add(`${name} ${direction}`);
      if (name === "knowledge_bases_list" && direction === "input") {
        if (JSON.stringify(value) === "{}") boundaryExamples.add("default-list-input");
      }
      if (name === "knowledge_bases_list" && direction === "output") {
        const page = kbReadToolSchemas.knowledge_bases_list.output.parse(value);
        if (page.items.length === 0 && page.nextCursor === null)
          boundaryExamples.add("empty-list-output");
      }
      if (name === "knowledge_changes_apply" && direction === "output") {
        const result = kbWriteToolSchemas.knowledge_changes_apply.output.parse(value);
        if (result.kind === "noop")
          boundaryExamples.add(result.proposal === null ? "main-noop" : "proposal-noop");
      }
    }
  }
  for (const example of [
    "knowledge_bases_list input",
    "knowledge_bases_list output",
    "knowledge_documents_get input",
    "knowledge_changes_apply input",
    "knowledge_changes_apply output",
    "knowledge_export_complete input",
  ])
    assert.ok(examples.has(example), `missing example ${example}`);
  for (const boundary of ["default-list-input", "empty-list-output", "main-noop", "proposal-noop"])
    assert.ok(boundaryExamples.has(boundary), `missing boundary example ${boundary}`);
});

test("operator guide links the complete live catalog, schema and access matrix", () => {
  const guide = doc("docs/mcp.md");
  for (const target of ["mcp-tool-coverage.md", "schema.json", "access-matrix.md"])
    assert.ok(guide.includes(target), target);
  const coverage = doc("docs/mcp-tool-coverage.md");
  const names = [...coverage.matchAll(/^\| (knowledge_\w+) \|/gm)].map((match) => match[1]);
  assert.deepEqual(names.toSorted(), [...KB_TOOL_NAMES].toSorted());
});

test("authored operator docs have no retired template, token, worker, rank or merge advice", () => {
  for (const path of OPERATOR_DOCS) {
    const text = doc(path);
    for (const pattern of [
      /SYSTEM_QWEN/,
      /KB_MCP_ENABLED/,
      /ADMIN_EMAILS/,
      /\/api\/(?:assets|images)\//,
      /1\s*\/\s*\(60\s*\+\s*rank0\)/,
      /(?:use|run)\s+git push[^\n]*--force/i,
      /token as (?:the )?username/i,
      /embedded worker/i,
      /(?:commercial template|starter branding|template.*(?:synchronous|baseline|forked))/i,
      /cross-compilation Just Works/i,
    ])
      assert.doesNotMatch(text, pattern, path);
  }
});

test("operator safety documents preserve private grants, fenced restore and host-only resolution", () => {
  assert.match(doc("docs/mcp.md"), /expanded grant.*∩.*expanded live/);
  assert.match(doc("docs/git.md"), /single-ref.*fast-forward/);
  assert.match(doc("docs/git.md"), /clean divergent/i);
  assert.match(doc("docs/backup-restore.md"), /revoke.*OAuth.*PAT.*device.*browser/i);
  assert.match(
    doc("docs/backup-restore.md"),
    /empty.*database.*data volume.*empty or skeleton-only/is,
  );
  assert.match(doc("docs/cockpit-adapter.md"), /plaintext\s+never[^.]*tool/i);
  assert.match(doc("docs/cockpit-adapter.md"), /DreamOutcome::advances_consumer_ledger\(\)/);
  assert.match(doc("docs/cockpit-adapter.md"), /only `Applied` and main `Noop` return true/);
  assert.match(doc("docs/cockpit-adapter.md"), /consumer ledger deferred until merge/);
  assert.match(doc("docs/cli.md"), /state\.sqlite[^.]*not disposable/i);
});

test("model documentation pins artifacts and separates host evidence from architecture execution", () => {
  const text = doc("docs/embeddings.md");
  const artifacts = JSON.parse(doc("packages/api/src/lib/kb/fixtures/builtin-models.json")) as {
    models: Array<{ sha256: string }>;
  };
  for (const artifact of artifacts.models) assert.ok(text.includes(artifact.sha256));
  for (const term of [
    "3.22.3",
    "4096",
    "1024",
    "1/(60+rank1)",
    "child exits",
    "Node26",
    "host spike",
    "arm64",
    "not executed",
  ])
    assert.ok(text.includes(term), term);
});

test("citation checker includes new docs, notes and CLI relative links without weakening errors", () => {
  const root = mkdtempSync(join(tmpdir(), "kb-doc-scope-"));
  try {
    for (const path of ["docs/mcp.md", "docs/hosting.md", "apps/cli/README.md"]) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), "[Missing](./missing.md)\n");
    }
    const result = checkDocCitations({ root });
    assert.equal(result.errors.length, 3, result.errors.join("\n"));
    assert.equal(result.docLinkCount, 3);
    assert.equal(result.warnings.length, 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
