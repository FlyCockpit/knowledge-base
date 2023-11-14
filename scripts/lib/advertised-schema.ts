import { createHash } from "node:crypto";
import { type JsonSchema, stableStringify } from "./zod-json-schema.js";

/**
 * The model-facing projection of a tool's input schema: what `tools/list`
 * advertises (server discovery and the `kb` CLI serve these exact bytes from
 * `advertised.json`). Every tool schema is resent to the model on every turn,
 * so one keyword a provider rejects fails every turn on that provider. The
 * projection keeps the portable subset; `schema.json` stays the full
 * validation contract, and the server (Zod) and CLI (artifact evaluator)
 * still enforce every rule this projection drops or moves into prose.
 *
 * - `$schema` is removed; each field-level `x-kb-*` rule becomes a sentence
 *   of that field's `description` ({@link FIELD_RULES}; an unknown one fails
 *   generation). The NUL-only `pattern` is removed (its `\u` escape is not
 *   portable regex syntax; Zod still rejects NUL).
 * - The root is a flat object: root `anyOf`/`allOf`/`oneOf`/`if`/`then`/
 *   `else`/`not` are removed and described in the root `description`
 *   with the root `x-kb-*` rules ({@link ROOT_RULES}, pinned by a digest of
 *   exactly what was removed).
 * - `oneOf` becomes `anyOf` only when its branches are disjoint (one property
 *   holds a different constant in each branch), so the two agree.
 * - A string `const` becomes a one-value `enum`; a boolean `const` becomes a
 *   plain boolean whose description states the required value; an `anyOf` of
 *   string constants becomes one string `enum`.
 */

/** Root rules that cannot stay in a portable schema, in prose. */
type RootRule = {
  /** sha256 of the stable JSON of the removed root keywords; a change fails generation. */
  removed: string;
  description: string;
};

const ROOT_RULES: Record<string, RootRule> = {
  knowledge_bases_update: {
    removed: "4b11ce7c7534e75033787af2ffa9b8aee71f456c58de768f7d895ddda7e63f27",
    description: "Send at least one of name or description.",
  },
  knowledge_structured_search: {
    removed: "25ac5a93e25d8720b27949c6ccefaea8848aef3c9f467c5528eb7cbf6a318bd5",
    description:
      "Send at least one filter: query, kind (guide or code), type, title, a non-empty tags list, timestamp with after and/or before, or a non-empty structured list. timestamp.after must be earlier than timestamp.before.",
  },
  knowledge_changes_apply: {
    removed: "e1457778b05bdb0643303f2e914beeecbdc4ada259250569ea0a0c87c221447a",
    description:
      'With mode "edit", send at least one change and no dream. With mode "dream", send dream and title, and changes as an empty list; when dream.upserts is non-empty, also send at least one sourceSessionIds entry. A path may appear at most once among document changes and at most once among asset changes, and paths of changes other than delete and assetRemove must differ ignoring case. sourceSessionIds and dream.upserts ids must be unique.',
  },
  knowledge_pull_requests_review: {
    removed: "31143d396cb9f49ee31cfb76b5e147b66bb982bc8fc378b824dcd11f415cfcdd",
    description:
      'confirm must be "MERGE" when decision is "merge" and "CLOSE" when decision is "close".',
  },
};

const ROOT_COMPOSITION = new Set(["anyOf", "allOf", "oneOf", "if", "then", "else", "not"]);

/** A root keyword whose rule moves into the root description: composition and object-level `x-kb-*` rules. */
function isRootRule(key: string): boolean {
  return ROOT_COMPOSITION.has(key) || key.startsWith("x-kb-");
}

type Node = Record<string, unknown>;

/** The NUL-exclusion pattern Zod emits for text fields. */
const NO_NUL_PATTERN = "^[^\\u0000]*$";

/** Field-level `x-kb-*` rules, as the sentence a model reads in the field's description. */
const FIELD_RULES: Record<string, (value: unknown) => string> = {
  "x-kb-path": () =>
    "A relative repository path: forward slashes, no leading slash, no . or .. segments.",
  "x-kb-path-prefix": () =>
    "A repository path prefix: a relative path, optionally ending in one slash (notes/ matches only paths under notes).",
  "x-kb-utf8-max-bytes": (value) => `At most ${String(value)} bytes in UTF-8.`,
  // Markdown is the only field carrying this rule, and its writes also refuse
  // DEL (`validateMarkdownBytes`), so the hint names the rule a call meets.
  "x-kb-no-control-chars": () =>
    "No C0 control characters (U+0000 to U+001F) other than tab, line feed and carriage return, and no DEL (U+007F).",
  "x-kb-metadata-text": (value) =>
    value === "name"
      ? "No C0 control characters (U+0000 to U+001F) and no DEL (U+007F)."
      : "No C0 control characters (U+0000 to U+001F) other than tab, line feed and carriage return, and no DEL (U+007F).",
  "x-kb-iso-utc-instant": () => "An RFC 3339 UTC instant ending in Z (2026-01-31T12:00:00Z).",
  "x-kb-base64-canonical": (value) => {
    const { minBytes, maxBytes } = (isNode(value) ? value : {}) as Node;
    return `Canonical standard base64 of ${String(minBytes)} to ${String(maxBytes)} bytes.`;
  },
};

/**
 * Whether `branches` are pairwise disjoint: some property is required in
 * every branch and holds a different single constant in each.
 */
function discriminated(branches: unknown[]): boolean {
  const first = branches[0];
  if (!isNode(first) || !isNode(first.properties)) return false;
  return Object.keys(first.properties).some((name) => {
    const values = branches.map((branch) => {
      if (!isNode(branch) || !isNode(branch.properties)) return undefined;
      const required = Array.isArray(branch.required) && branch.required.includes(name);
      const node = branch.properties[name];
      return required && isNode(node) && typeof node.const === "string" ? node.const : undefined;
    });
    return values.every((value) => value !== undefined) && new Set(values).size === values.length;
  });
}

function isNode(value: unknown): value is Node {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function digest(value: unknown): string {
  return createHash("sha256").update(stableStringify(value)).digest("hex");
}

function withDescription(node: Node, text: string): void {
  node.description = typeof node.description === "string" ? `${node.description} ${text}` : text;
}

/** Whether every branch is a string constant (after projection: a one-value string enum). */
function stringConstants(branches: unknown[]): string[] | null {
  const values: string[] = [];
  for (const branch of branches) {
    if (!isNode(branch) || branch.type !== "string" || Object.keys(branch).length !== 2)
      return null;
    const one = branch.enum;
    if (!Array.isArray(one) || one.length !== 1 || typeof one[0] !== "string") return null;
    values.push(one[0]);
  }
  return values;
}

function projectNode(input: unknown): unknown {
  if (Array.isArray(input)) return input.map(projectNode);
  if (!isNode(input)) return input;
  const out: Node = {};
  const rules: string[] = [];
  for (const [key, value] of Object.entries(input)) {
    if (key === "$schema" || (key === "pattern" && value === NO_NUL_PATTERN)) continue;
    if (key.startsWith("x-kb-")) {
      const rule = FIELD_RULES[key];
      if (!rule) throw new Error(`advertised schema: no description for field rule ${key}`);
      rules.push(rule(value));
      continue;
    }
    if (key === "properties" && isNode(value)) {
      out.properties = Object.fromEntries(
        Object.entries(value).map(([name, child]) => [name, projectNode(child)]),
      );
      continue;
    }
    if (key === "oneOf") {
      if (!Array.isArray(value) || !discriminated(value))
        throw new Error(
          "advertised schema: a oneOf whose branches may overlap cannot become anyOf",
        );
      out.anyOf = projectNode(value);
      continue;
    }
    out[key] = projectNode(value);
  }
  for (const rule of rules) withDescription(out, rule);
  if ("const" in out) {
    const value = out.const;
    delete out.const;
    if (typeof value === "string") {
      out.type = "string";
      out.enum = [value];
    } else if (typeof value === "boolean") {
      out.type = "boolean";
      withDescription(out, `Must be ${value}.`);
    } else {
      throw new Error(`advertised schema: unsupported const ${JSON.stringify(value)}`);
    }
  }
  if (Array.isArray(out.anyOf)) {
    const values = stringConstants(out.anyOf);
    if (values !== null) {
      delete out.anyOf;
      out.type = "string";
      out.enum = values;
    }
  }
  return out;
}

/** The advertised input schema for one tool (pure; throws on an unpinned root rule). */
export function projectAdvertisedInput(tool: string, input: JsonSchema): JsonSchema {
  const removed: Node = {};
  for (const [key, value] of Object.entries(input)) if (isRootRule(key)) removed[key] = value;
  const rule = ROOT_RULES[tool];
  const hasRemoved = Object.keys(removed).length > 0;
  if (hasRemoved !== (rule !== undefined)) {
    throw new Error(
      `advertised schema: ${tool} ${hasRemoved ? "has root rules with no prose in ROOT_RULES" : "has a ROOT_RULES entry but no root rules"}`,
    );
  }
  if (rule && digest(removed) !== rule.removed) {
    throw new Error(
      `advertised schema: ${tool} root rules changed (sha256 ${digest(removed)}); update its ROOT_RULES prose and digest`,
    );
  }
  const flat: Node = Object.fromEntries(Object.entries(input).filter(([key]) => !isRootRule(key)));
  const projected = projectNode(flat) as Node;
  if (rule) withDescription(projected, rule.description);
  assertPortableInputSchema(tool, projected);
  return projected;
}

/** `[A-Za-z_][A-Za-z0-9_-]{0,63}`: accepted by every provider family (Gemini Enterprise is the tightest). */
export const PORTABLE_TOOL_NAME = /^[A-Za-z_][A-Za-z0-9_-]{0,63}$/u;
/** Property names Gemini accepts. */
const PORTABLE_PROPERTY_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/u;
const PORTABLE_TYPES = new Set([
  "object",
  "array",
  "string",
  "integer",
  "number",
  "boolean",
  "null",
]);
const PORTABLE_KEYWORDS = new Set([
  "type",
  "description",
  "properties",
  "required",
  "additionalProperties",
  "items",
  "enum",
  "anyOf",
  "minLength",
  "maxLength",
  "pattern",
  "minimum",
  "maximum",
  "minItems",
  "maxItems",
]);
const OBJECT_ONLY = ["properties", "required", "additionalProperties"];
/** A regex every provider's engine reads alike (RE2 has no `\u`, lookaround or backreferences). */
function isPortablePattern(pattern: unknown): boolean {
  return typeof pattern === "string" && !/\\u|\(\?[=!<]|\\[1-9]|\\k</u.test(pattern);
}
/** Gemini's documented nesting limit. */
const MAX_DEPTH = 32;
/** OpenAI's documented object nesting limit (strict mode). */
const MAX_OBJECT_LEVELS = 10;
const COUNT_KEYWORDS = ["minLength", "maxLength", "minItems", "maxItems"];

/**
 * The portable subset every provider family accepts in a tool's parameters
 * (OpenAI strict, Anthropic, Gemini, xAI, OpenRouter): an object root with no
 * composition; only {@link PORTABLE_KEYWORDS}; one `type` string per node
 * (never an array); `anyOf` only beside `description`; `enum` only of strings
 * on a string node; arrays with `items`; object keywords only on objects;
 * `additionalProperties` only `false`; portable tool and property names.
 */
export function assertPortableInputSchema(tool: string, schema: JsonSchema): void {
  const fail = (path: string, rule: string): never => {
    throw new Error(`advertised schema ${tool}${path || "/"} is not portable: ${rule}`);
  };
  if (!PORTABLE_TOOL_NAME.test(tool)) fail("", "tool name");
  if (schema.type !== "object" || !isNode(schema.properties)) fail("", "root must be an object");
  if ("anyOf" in schema) fail("", "root anyOf");
  const visit = (node: unknown, path: string, depth: number, objects = 0): void => {
    if (depth > MAX_DEPTH) fail(path, "nesting deeper than 32");
    if (!isNode(node)) {
      fail(path, "schema node must be an object");
      return;
    }
    for (const key of Object.keys(node))
      if (!PORTABLE_KEYWORDS.has(key)) fail(path, `keyword ${key}`);
    if ("anyOf" in node) {
      if (!Array.isArray(node.anyOf)) {
        fail(path, "anyOf must be a list");
        return;
      }
      if (Object.keys(node).some((key) => key !== "anyOf" && key !== "description"))
        fail(path, "anyOf beside keywords other than description");
      if (node.anyOf.length < 2) fail(path, "anyOf needs two branches");
      for (const [index, branch] of node.anyOf.entries())
        visit(branch, `${path}/anyOf/${index}`, depth + 1, objects);
      return;
    }
    if (typeof node.type !== "string" || !PORTABLE_TYPES.has(node.type))
      fail(path, "type must be one portable type name");
    if (node.type !== "object" && OBJECT_ONLY.some((key) => key in node))
      fail(path, "object keywords on a non-object");
    if (node.description !== undefined && typeof node.description !== "string")
      fail(path, "description must be a string");
    for (const key of COUNT_KEYWORDS)
      if (key in node && !(Number.isSafeInteger(node[key]) && (node[key] as number) >= 0))
        fail(path, `${key} must be a non-negative integer`);
    for (const key of ["minimum", "maximum"])
      if (key in node && !Number.isFinite(node[key])) fail(path, `${key} must be a number`);
    for (const [low, high] of [
      ["minLength", "maxLength"],
      ["minItems", "maxItems"],
      ["minimum", "maximum"],
    ] as const)
      if (typeof node[low] === "number" && typeof node[high] === "number" && node[low] > node[high])
        fail(path, `${low} above ${high}`);
    if (node.pattern !== undefined && !isPortablePattern(node.pattern))
      fail(
        path,
        "pattern must be portable regex syntax (no \\u escapes, lookaround or backreferences)",
      );
    if (node.enum !== undefined) {
      const values = node.enum;
      if (
        node.type !== "string" ||
        !Array.isArray(values) ||
        values.length === 0 ||
        values.some((value) => typeof value !== "string")
      )
        fail(path, "enum must be a non-empty list of strings on a string");
    }
    if (node.type === "array") {
      if (!("items" in node)) fail(path, "array without items");
      visit(node.items, `${path}/items`, depth + 1, objects);
    } else if ("items" in node) fail(path, "items on a non-array");
    if (node.type === "object") {
      // `objects` counts the object ancestors; this node is one more level.
      if (objects + 1 > MAX_OBJECT_LEVELS) fail(path, "objects nested deeper than 10");
      if (node.additionalProperties !== undefined && node.additionalProperties !== false)
        fail(path, "additionalProperties must be false");
      const properties = node.properties ?? {};
      if (!isNode(properties)) {
        fail(path, "properties must be an object");
        return;
      }
      for (const [name, child] of Object.entries(properties)) {
        if (!PORTABLE_PROPERTY_NAME.test(name)) fail(`${path}/properties/${name}`, "property name");
        visit(child, `${path}/properties/${name}`, depth + 1, objects + 1);
      }
      const required = node.required ?? [];
      if (
        !Array.isArray(required) ||
        required.some((name) => typeof name !== "string" || !(name in properties))
      )
        fail(path, "required must list declared properties");
    }
  };
  visit(schema, "", 0);
}
