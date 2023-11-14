<!-- GENERATED FILE — DO NOT EDIT.
     Edit AGENTS.md, then run `cargo xtask sync-docs`. -->

# CLI agent & contributor guide

This file covers the Rust CLI under `apps/cli`. The repo-root `AGENTS.md` still
applies; use this file for CLI-specific conventions. Within this directory,
`CLAUDE.md` is a **generated copy** of this file.

> **Golden rule:** never edit the generated mirrors. Edit `AGENTS.md`, then run
> `cargo xtask sync-docs` (from `apps/cli`). CI fails if the mirrors drift
> (`sync-docs --check`).

---

## What this is

Companion Rust CLI `kb` for the knowledge-base: config, completions, local MCP,
and remote MCP. CI, cross-platform release builds, and installers live with it.

The CLI is intentionally **not** part of the pnpm/Turborepo graph — it has no
`package.json`, and `pnpm build` / `pnpm check-types` never touch it. All work
in here happens with `cargo`, run from `apps/cli`.

## Orientation — where things live

| Path | What's there |
|------|--------------|
| `src/lib.rs` | Shared implementation modules used by the binary and tests. |
| `src/main.rs` | Entry point: parse → init logging → dispatch → map errors to exit codes. Keep it thin. |
| `src/cli.rs` | All clap argument definitions. The *shape* of the CLI, no logic. |
| `src/commands/` | One file per subcommand, each exposing `Args` + `run(&Args)` (`completions::run` also takes `Cli::command()` from `main.rs`, so commands never depend on `cli.rs`). |
| `src/config.rs` | The TOML config struct, with `load()`/`save()`. |
| `src/remote.rs` | Agent-only `kb mcp --server`: origin-bound credentials, pinned catalog-subset/input/semantics admission with bounded additive success outputs (advertises the server's validated list and instructions; refuses unlisted tools), one-attempt ciphertext forwarding with the stdio deadline/cancel token. One server is forwarded byte-identically (`tests/remote_golden.rs` + `tests/fixtures/remote-single-server.golden`, the single-server oracle; never re-record to make a change pass). Several (`--server` repeated, `[servers.<name>]`, `mcp_servers`) are one `mcp::catalog::Advertised::union` list with a required `server` argument stripped in `stdio` before the pinned check: one client and credential per server, a local refusal of a kbId only another server has shown (seeded from each server's startup `kbId` enum and learned from KB results and allowlisted pinned positive/status rows of a `knowledge_search_all` that named the server, never from a federated reply; the enum itself is never enforced locally), pinned descriptions, quoted per-server instructions, pinned output schemas with named replies validated against each server’s admitted schema, 3 in-flight calls per server, `_meta.kb/server` on results (`tests/remote_multi/`). `knowledge_search_all` is the one tool whose `server` is optional (`Advertised::federate`: CLI description, output schema = anyOf(pinned server data, federated); listed from the pinned catalog even when no server lists it, unless `--tools` excludes it, so a call still reports per-server statuses); without it `search_everywhere` calls every server that lists it and is not opted out (`[servers.<name>] search_all = false`) at once under the stdio deadline/cancel token, one RAII `Slot` each (at the cap: `busy`, no call), joins every task, sends each `kbIds` element only to servers that showed it, and merges with `src/federated.rs`. Write modes: each server's writes are held to its stored login's approved `authoringMode` (`kb login --write-mode`; none = both) ∩ `kb mcp --write-mode` ∩ its `[servers.<name>] write_mode`, kept on each `Upstream` and enforced through `ToolScope` in the single- and multi-server paths (dream-only: no always-edit tool listed, edits/merges refused locally with the server's `WRITE_MODE` details; a tool the server listed that only the mode hides stays callable and gets that refusal, `Advertised::hide`, while tools it never listed stay unknown); an empty intersection is a startup error naming the server; with none of the three the bytes are unchanged. |
| `src/federated.rs` | Pure merge of a multi-server `knowledge_search_all`: only schema-valid replies, rows only for bases that server was sent (a sent base with no row gets an `unavailable` row of that server), hits only of that reply's `ok`/`lexical_only` bases (at most the per-base limit, ranks renumbered), CLI-stamped `server` on every hit/row, an equal per-server share of `REPLY_MAX_BYTES` (a third of the stdio result less slack: the envelope is carried twice) with a server's lowest-rank hits past its share dropped and `truncated` on its row, rank interleave over (server, base) pairs capped at 100 with `hitCount` recomputed, per-server statuses, and the federated output schema. It learns no kbIds. |
| `src/paths.rs` | Cross-platform config/data/cache directories (via `dirs`), the model cache and embedding-worker runtime dirs. |
| `src/local.rs` | `--root`/config `root` selection shared by the local commands; read-only commands never create a store. |
| `src/logging.rs` | tracing setup. Logs go to **stderr**. |
| `src/exit.rs` | Stable process exit codes. |
| `tests/cli.rs` | Black-box tests that run the built binary. |
| `crates/kb-client/` | Reusable kb/1 protocol crate, layered so each module uses only those below it (`format`/`path`/`tls` < `types` < `authoring` < `schema` < `error` < `tools` < `mcp/` < `host/`): (value types, schema evaluator with the generated groups/presets, errors incl. FORBIDDEN `{reason: "WRITE_MODE", required}` with the server's per-need message, `authoring.rs` write modes (`AuthoringMode` dream/edit/both, `DocumentProvenance` dream/agent/human/absent with the dream-overwrite rule), `tools.rs` the pinned `ToolName` catalog, `Tool` markers and each tool's `catalog.authoring` need, `mcp/compat.rs` additive success data admission (inputs and outer framing exact; client-bound verified envelopes), `mcp/scope.rs` local `--tools`/`--kb`/`--write-mode` discovery and call admission shared through `mcp/catalog.rs` `Advertised`, returning a typed `Refusal {code, details}`; a scope allowing exactly one kind advertises `changes_apply` with `catalog.writeModeDescriptions`, the multi-server union keeps canonical text), the one process-wide TLS crypto provider (`tls.rs`: rustls on aws-lc-rs, not FIPS, with `prefer-post-quantum`, so X25519MLKEM768 first, then X25519, P-256, P-384; installed once by `tls::install` (via `tls::http_client_builder`, the only place any workspace crate builds a reqwest client), which refuses any default it did not install itself (`ClientError::TlsProvider`) rather than use it; `tests/tls_key_exchange.rs` in kb-client and the CLI plus kb-local's `providers` test and `model_download` unit test (`--lib`) check each client's real ClientHello, negotiated group and completed key exchange on a loopback handshake (`tests/common/tls_probe.rs`), and the CLI's guards keep other client builders and `ring` off the TLS path), and the origin-bound MCP 2026-07-28 stateless HTTP client (`mcp/origin.rs`, `mcp/protocol.rs`, `mcp/client.rs`; SDK interop via `pnpm test:kb -- client-interop`), and the Cockpit host adapter seams (`host/attachment.rs` identity, `host/snapshot.rs` verified retrieval, `host/dream.rs` one-call dream apply (dreams may update `dream` and `agent` notes; a dream-only token is the expected credential), `host/sealed.rs` host-only sealed resolution). No CLI/UI dependency — never add `kb`, `clap` or tracing-subscriber to it. |
| `crates/kb-local/` | On-device managed store for `kb mcp --root <store>` (served through `commands/mcp.rs` under an owner-chosen `kb-client::mcp::scope::ToolScope` — groups, KBs and `--write-mode`, default both — with live, side-effect-free discovery/admission reads from `metadata.rs`, bounded `kb-client::mcp::stdio`, and exhaustive `dispatch.rs`; owner/config principals and read-scope ceilings are selected by the launcher): durable `state.sqlite` registry (numbered forward SQLite migrations starting at `src/db/0001_initial.sql`, `user_version = 1` — 1.0.0 is released, never edit shipped migrations; append `0002_<name>.sql` to `MIGRATIONS` in `src/state.rs`), owner-only no-follow managed paths (`paths.rs`), OS file locks with store-then-sorted-KB order and descendant-drain via inherited lock handle (`locks.rs`; Unix child-only extra fd, Windows explicit handle list plus kill-on-close Job Object and successor drain), local principals/permission expansion (`state.rs`), hardened supervised Git (`git_read.rs`: emptied env, `--git-dir`, no replace refs/grafts/shallow/commit-graph/hooks, repo-local config limited to an allowlisted `[core]` subset and alternates refused before every spawn, `cat-file --batch` with header-first budgets; raw tree objects and the validated walk in `git_tree.rs`, document sources at a revision in `git_source.rs`; readable revision = commit reachable from `refs/heads/*` of that repo), publication (`journal.rs` PREPARED/COMMITTING/FINALIZED/ABORTED one-ref journal per actor+KB+operation+key, `git_write.rs` lock-inheriting object/ref writes — every managed Git child, including ordinary readers without a caller guard, takes or reuses an identity-matched store lease at the single spawn boundary, retains it through child wait, and inherits it while keeping normal stdin — and `recovery.rs`: ref==intended finalizes once, ref==old aborts, third SHA -> `REPAIR_REQUIRED`, run at open/lock/gated read; a publication's lock (`Store::lock_publication`: commits, change sets, PR merges) then bounds its own KB's packs, which Git's own maintenance (disabled) would: when 8 unfrozen packs break the factor-2 progression or Git's loose-object sample is reached, a geometric rollup (at most 128 selected packs, capped at 32 MiB; packs of 16 MiB or more are frozen, so rewrites per written byte are bounded by construction; 2-second budget, skipped when the caller has less than budget plus 3 s left; disk-admitted) folds the small packs and loose objects into one pack, installed like a publication's pack; old packs are removed index-first only after the new index covers them, a durable SQLite cleanup intent records the covering pack, selected objects and exact retirement paths before installation; each later pass verifies that coverage and retires at most 256 entries, acknowledging them only after directory barriers, without scanning for cleanup debt; cleanup errors or a deferred rollup are recorded in `pack_consolidation`, spaces retries without shrinking the cap (completed maintenance and no-work passes clear it; fold and cleanup deferrals share retry spacing, while caller interruption leaves history unchanged) and is logged by the `kb mcp` sweep (`git_write::consolidate_objects`, `Store::consolidate_locked`); `tests/store/git_recovery.rs` kills real child processes at every stage), the shared whole-tree validator (`tree.rs`) and Markdown/restricted-YAML source parser (`markdown.rs`) — ports of `packages/api/src/lib/kb/{validate-tree,parse-markdown,manifest}.ts`, with the index-input conversion above them in `converter.rs` (`converter.ts`); `tests/catalog/trees.rs` runs the shared `fixtures/tree-cases.json` corpus, so change both sides together. KB lifecycle (`bases.rs`: create via the journal, owner or CONFIG/TEST principal with a create capability granting exactly its `created_kb_bits`; metadata update and owner tombstone as FINALIZED receipts; live-KB quota and hourly create window from `limits.rs`, lower-only) and the immutable document catalog (`documents.rs`: list/get at one pinned reachable revision, 8 MiB response cap) return the kb-client output types; `cursor.rs` HMAC cursors use `store_meta.cursor_key`; private generation files use the shared index format 1 (`chunk_hash` per chunk text; `index_format.rs` reads `fixtures/index-format.json` and runs the shared `index-quantization-cases.json` corpus — change both sides together; built under `<gen>.tmp`, linked to `<gen>.sqlite`, `meta` verified on open; a KB without a usable non-built-in profile gets a lexical-only (FTS5) generation whose snapshot pins no profile and whose file uses `lexicalMetaStatement` with null profile columns, searched FTS-only with one `LEXICAL_ONLY` notice; `search_all.rs` serves `knowledge_search_all` by running that single-base search unchanged per base (2 lanes, one shared deadline, `not_found` for missing/unreadable/outside-`--kb` alike through one path, final read recheck, rank-interleaved merge, "all" = the `knowledge_bases_list` listing capped at `SEARCH_ALL_LOCAL_BASES` = 16, else `TOO_MANY_BASES`; no query-embedding reuse across bases); `binary_int8_rescore` for every KB, chunk limit and rescore K drift-checked against `limits.ts`), FTS5 bm25 and statically registered sqlite-vec (`sqlite_vec.rs`); `generations.rs` (with `generation_build.rs`: claim, activation and read leases, and `generation_maintenance.rs`: runtime re-pins, recovery and retention sweeps) pins desired profiles/jobs in the publication transaction, bounds builds with OS permits, reserves file/journal capacity under the producer fence with SQLite page caps, fences activation after fsync and protects readers through retention; cancellation acknowledges only after a durable attempt marker, completed capabilities own a drain permit, and recovery transfers attempt identity after deferred admission; built-in inputs are measured and split with exact source spans before inference (`index.rs`); builds copy unchanged chunks' vectors from the active file under an inherited int8 scale, checkpoint embedded batches in the per-KB `vector_cache.rs` file, run under a no-progress watchdog (`BuildDeadline`) and return to PENDING when the host interrupts them or their watchdog expires (`interrupt_generation`; only three no-progress watchdog stalls fail), wait for their lexical companion before a semantic claim, and keep a completed-but-unactivated generation COMPLETE for recovery; `tests/catalog/bases/` checks every output against the shared schema and drift-checks the constants against `limits.ts`/`cursor.ts`/`protocol/common.ts`. Write modes are defence in depth inside the store too: `Session::with_authoring`/`DispatchIo.authoring` narrow the per-call `Store` handle (`Store::narrow_authoring`, never widened), and every mutation entry (`changes_apply` by mode, `apply_change_set`, document wrappers, assets, uploads, PR create, review merge, KB create/delete) refuses FORBIDDEN `WRITE_MODE` before any lock or side effect. Local MCP callers are agents: `apply_change_set` stamps every created/replaced document `provenance: agent` (`markdown::stamp_provenance`, a byte-identical port of `stampProvenance` run on the shared `fixtures/provenance-stamp-cases.json` in `tests/catalog/trees.rs` — change both sides together) after upload resolution and after the prior comparison: a replace (or a conflict-resolving create over an existing path) whose given bytes equal the stored document or differ from it only by provenance lines (`markdown::same_except_provenance_line`, identical on the server: both parse, bodies byte-equal, front-matter texts byte-equal, line endings included, once every column-0 line that parses alone as a one-key `provenance` front matter is removed, so a quoted label or escaped key cannot relabel while a comment or block-scalar value change is a change) is a noop keeping the stored bytes (a resolution still counts as resolved); only otherwise is an unstampable label INVALID_ARGUMENT `SCHEMA` at `/changes/<i>/content`; the seeded `index.md` carries `provenance: agent`; `Store::set_edit_stamp_for_tests` is the only other label source. Atomic edits (`changes.rs`: `changes_apply` edit mode plus the `documents_{create,update,delete}` wrappers share ONE service; upfront validation incl. the whole-tree validator runs before the PREPARED row is inserted, so a rejected batch has zero journal/ref/PR/counter effects; identical replacement = durable FINALIZED noop receipt; the exact `ApplyResult` is the replay response; `assets.rs`/`manifest.rs` consume actor/KB/kind/TTL-bound READY staging through the same journal; canonical manifests require trusted metadata and permanent per-KB lineage, imports require live source read at a reachable listing revision under sorted locks, and catalog/lineage/consumption finalize atomically; historical asset lists and document assetRefs use the cited manifest) and proposal ownership (`proposals.rs`: write -> main, propose-only -> the actor's auto-PR `refs/heads/pr/<n>`, an explicit `proposalNumber` must be an active PR the actor's branch owns; `kbs.next_pr_number` advances only in the finalize transaction; `branch_owners`/`pull_requests` rows are immutable once CLOSED/MERGED via SQL triggers; proposals never touch the desired-index epoch). `tests/authoring/changes/crash.rs` kills real child processes around the proposal ref move. Dreams (`dream.rs`, same service: deterministic Markdown byte-identical to the server on the shared `fixtures/dream-golden.json` corpus — change both sides together; provenance other than `dream`/`agent` (human, unknown, absent) FORBIDDEN, the same predicate in the merge guard; sealed references and the `sensitive_text.rs` credential floor reject the whole dream; digest-only trailers; proposal rows persist the merge-guard input for `Store::dream_merge_guard`). Reviewed PRs (`pull_requests.rs`, `diff.rs`): list/get/create from owned USER branches, pinned complete file/asset pages, close by review or author+propose, and review-only FF/clean divergent merge (main first parent) with expected source/target SHAs. Logical conflicts (`logical_merge.rs`, a port of `logical-merge.ts` run on the shared `fixtures/logical-merge-cases.json` corpus — change both sides together; a document both sides changed whose line merge succeeded keeps the more protected label of the two writers (`mergedProvenance`: dream < agent < human/absent, stamped before the size/parse checks and written into the staged store, unstampable = conflict; read as absent without parsing only with no front matter or a front-matter region holding neither `provenance` nor a quote); mergeability keys are `v1`; `pr_merge.rs` Git plumbing, every line merge in ONE `git merge-tree --merge-base` over flat synthetic trees exactly as the server, checked against the server-generated `fixtures/text-merge-cases.json`; Git >= 2.45, checked once at `kb mcp` startup): status, rebase status and the reviewed merge are one validated plan (`Store::plan_merge`) planned in a disposable object store (`GitRepo::staged`; only a successful publication promotes the objects its commit needs, trees written in batches), a request naming a PR against main carries the observed `proposalHeadSha`, cached per checked main and refreshed on list/get before filtering, a request against current main moves the PR onto main / resolves recorded `pending_conflicts` progressively / applies on its head, and updates and merges that still clash fail with typed `PROPOSAL_CONFLICT` details. Merge calls the dream guard under the KB lock, validates the entire result tree, and journals MERGED with main/desired epoch for once-only recovery. Retained terminal branches stay immutable. Shared lock admission is bounded to five seconds; PR calls share a 30-second Git/publication deadline. Recovery sweeps abandoned publish scratch under the drained store fence; PR and changes/document receipts require ACTIVE before replay. Locks never handed to a descendant are explicitly unlocked on drop (a concurrent fork would otherwise hold them until its exec). A nonempty store without `state.sqlite` fails closed (`REPAIR_REQUIRED`); never recreate it. Sealed values (`sealed.rs`): human `kb sealed enroll/grant/revoke`, bounded stdin/private-file UTF8, a random32-byte store key in the OS keystore, SQLite AES-GCM ciphertext with namespace/record/version AAD, absent-only record identity, disk-admitted key initialization/enrollment/grants and atomic revocation; owner revocation remains available during repair, KB tombstoning destroys ciphertext/grants while retaining identities, and immutable exports retain revoked symbols; common resolver requires live read, exact consumer/key approval, expiry and source occurrence at a reachable revision, and wraps through kb-client into a <=60-second recipient envelope. Source remains symbolic; index redacts; dreams reject references. Built-in models: weights in the per-user checksum-verified `model_download::ModelCache` (`models_dir`), inference in one shared per-user `kb embed-worker` (`embed_service.rs`: owner-only socket/pipe, single-instance lock, idle exit, crash restart); `qwen.rs` `ModelRuntime` pools client connections; the checked-in model registry, memory estimates and `model_catalog::runtime_identity` (the shared llama.cpp pin plus `vendor/inventory.json`) live in `model_catalog.rs`, below the cache, the worker and the runtime; the runtime identity is in every built-in fingerprint, pin and worker identity, and `Store::reconcile_builtin_runtime` re-embeds KBs pinned under another runtime once per launch (`Store::open`), never on reopens, and a process never claims a build pinned to another runtime. Local rate limits are the store's own (`limits.rs` `LOCAL_*`). |
| `crates/kb-local/tests/` | Integration tests, one directory per area of the store: `store/` (durable state, locks, journal and Git recovery, publication faults, replay), `catalog/` (KB lifecycle and the document catalog, source reads, whole-tree validation), `content/` (assets, manifests, uploads, exports, sealed values), `authoring/` (changes, dreams, pull requests), `index/`, `search/`, `embedding/` (model cache, embedding worker, real-model lane, providers); shared helpers in `support/`. Each file or `<name>/main.rs` is its own test binary, registered by name in `crates/kb-local/Cargo.toml` (`--test <name>` keeps working); a long suite is a directory of topic modules. |
| `xtask/` | Project automation in Rust: `sync-docs`. Run via `cargo xtask`. |
| `docs/` | Async/storage conventions and release instructions. |

CLI CI lives at the **repo root**: `.github/workflows/cli-ci.yml` (checks),
`.github/workflows/release-preflight.yml` (pre-release gate), and the CLI jobs
in `.github/workflows/release.yml` (cargo-dist artifact builds). All of them run
cargo with `working-directory: apps/cli`.

## Setup & everyday commands

Run everything from `apps/cli`:

```sh
cargo build                       # build
cargo test --workspace --all-targets --locked  # unit + integration tests
cargo clippy --workspace --all-targets --all-features -- -D warnings   # lint (warnings are errors)
cargo fmt                         # format (CI checks `cargo fmt --all --check`)
cargo run -- --help               # run the CLI
cargo xtask sync-docs             # regenerate agent doc mirrors
```

Before you consider a change done, all of these must pass:

```sh
cargo fmt --all --check
cargo clippy --workspace --all-targets --all-features -- -D warnings
cargo test --workspace --all-targets --locked
cargo test --workspace --doc --locked
cargo xtask sync-docs --check
cargo deny check
typos
```

(Install the local tools with
`cargo install cargo-deny typos-cli@1.52.0 --locked`; CI pins the same `typos`
version and runs it from `apps/cli`, scoped by `typos.toml`.)

---

## Agent safety rules (hard constraints)

These are non-negotiable. They exist because they're the mistakes that are
easy to make and expensive to undo. The repo-root Agent Safety Rules apply on
top of these.

1. **Never weaken the lint or CI gates to make a change "pass."** Do not add
   blanket `#[allow(...)]`, `// clippy::` overrides, or delete CI steps to get
   green. Fix the underlying issue. Narrow, commented `#[allow(...)]` on a
   single item is acceptable only with a one-line justification.
2. **Never bypass commit or CI checks** (`git commit --no-verify`, `--force`
   pushing to the default branch, editing generated files by hand).
3. **No unaudited `unsafe`.** The CLI forbids it. Reviewed exceptions cover
   kb-local's child-only fd handoff, Windows process/ACL module, and static
   sqlite-vec registration in `sqlite_vec.rs`; each
   unsafe block requires a `// SAFETY:` justification. Other uses need approval.
4. **No secrets in the repo.** No API keys, tokens, or credentials in source,
   tests, fixtures, or commit messages — even temporarily. If one is committed,
   flag it for rotation.
5. **Don't add dependencies casually.** Each new crate is attack surface,
   license risk, and build time. Prefer the standard library. Before adding one,
   confirm it's needed, check it passes `cargo deny check`, and mention it. See
   "Dependencies".
6. **Don't print to stdout for anything but command output.** Logs, progress,
   and diagnostics go to **stderr** (use `tracing`). stdout must stay clean so
   `--json` output can be piped. See "Conventions".
7. **No `unwrap()` / `panic!` / `todo!` / `dbg!` in non-test code.** Clippy
   enforces this. Use `?` with `anyhow::Context`, or `expect("reason")` only
   when the invariant is truly local and documented.
8. **Don't run destructive shell commands** (`rm -rf`, `git reset --hard`,
   force-push) or `sudo` on the user's behalf. Ask first.
9. **Don't create backup copies** (`*.bak`, `*.old`, `foo copy.rs`). Git is the
   backup. Edit in place.

## kb/1 protocol contract (`crates/kb-client`)

- The canonical protocol is the TypeScript-generated artifact in
  `packages/api/src/lib/kb/protocol/` (`schema.json`, `fixtures.json`).
  `kb-client` embeds `schema.json` at compile time and its contract tests read
  `fixtures.json` directly — there is no Rust-side fixture copy. It also
  embeds `advertised.json`, the portable model-facing projection of each tool
  input that every `tools/list` row serves (`schema::advertised_input`) and a
  forwarder pins a server's list to; calls are always validated against
  `schema.json`. Change the
  protocol in TypeScript, run `pnpm kb:protocol:generate`, then re-run the
  cargo gate.
- The schema evaluator fails closed on any keyword or `pattern` it does not
  know; teach it (`src/schema.rs`) in the same change that adds one.
- Published output schemas are open: every boolean `additionalProperties` in a
  tool's answer schema (and the envelope around it) is `true`, so a connection
  made before an update keeps working when a newer server adds a field to an
  answer. Adding a field to an answer is compatible; removing or renaming one
  is not. Input schemas stay closed, so a wrong argument is still refused, and
  the CLI and server keep checking their own answers strictly against the
  runtime schemas in tests.
- The case-fold table in `src/path.rs` is a checked copy of
  `packages/api/src/lib/kb/paths.ts`; a unit test fails on drift.
- MSRV is `[workspace.package] rust-version` (1.96) for every package; the CI
  `msrv` lane runs the full test suite on the pinned 1.96.1 toolchain.
- CLI CI path filters must list every path the workspace reads (all of
  `apps/cli/**` plus the shared protocol inputs); `tests/contract.rs` checks it.

## Conventions

- **Error handling.** Application code returns `anyhow::Result<T>`. Add context
  at each boundary: `.with_context(|| format!("reading `{}`", path.display()))`.
  Reserve `thiserror` for a stable public library API (see
  `docs/error-handling.md`).
- **Error messages.** Quote identifiers and paths in `` `backticks` ``, never
  'single quotes'. Lowercase, no trailing period: `` error: no profile named `default` ``.
- **Exit codes** are a public contract; see `src/exit.rs`. `0` success, `1`
  generic failure, `2` usage (clap), `3` not-found. To set a specific code,
  attach `CodedError::new(ExitCode::…)`.
- **stdout vs stderr.** Results → stdout. Everything else → stderr.
- **`--json`.** Any command that prints data should support `--json` and emit it
  from a typed `Serialize` struct (see `src/commands/config.rs`), not hand-built
  strings. Declare the flag on the
  command's own `Args`; if the command has subcommands, add `global = true` so
  it works on either side of the subcommand. Use `src/output.rs` for stdout
  writes so command output stays deliberate and diagnostics stay on stderr.
- **Tests live next to code** (`#[cfg(test)] mod tests`) for pure logic, and in
  `tests/` for black-box CLI behavior. `.unwrap()` is fine in tests.
- **Talking to the app.** Browser cookies are not CLI/MCP credentials. Headless
  access uses tokens minted for that purpose.

## Adding a command

1. Add `src/commands/<name>.rs` with `Args` and `run`.
2. Register the module in `src/commands/mod.rs`.
3. Add a variant to `Command` in `src/cli.rs` and a match arm in `src/main.rs`.
4. Add black-box tests in `tests/cli.rs`.

## Dependencies

- Versions live in `[dependencies]` in `Cargo.toml`. Keep the set small. The
  pnpm catalog does **not** apply here; Dependabot covers `apps/cli` with a
  dedicated cargo ecosystem entry in the root `.github/dependabot.yml`.
- Prefer crates that are widely used, actively maintained, and license-compatible
  with `deny.toml`'s allowlist (MIT/Apache/BSD/ISC/etc.).
- For async and storage, reuse the existing runtime/store boundaries described
  in `docs/`; a new TUI needs dependency approval.

## Releasing

CLI releases are cut by the **root** `Release` GitHub Actions workflow
(`.github/workflows/release.yml`), which drives `dist` (cargo-dist). The flow:

1. Bump `version` in `apps/cli/Cargo.toml` and merge it to the default branch.
2. In GitHub Actions, run the **Release** workflow with `version = vX.Y.Z`. It
   validates the tag against `apps/cli/Cargo.toml`, runs the preflight gates,
   builds all platforms, generates installers + checksums, and publishes a
   GitHub Release with archives, shell/PowerShell installers, `sha256.sum`,
   and `THIRD_PARTY_LICENSES.html` generated by cargo-about from `about.toml`
   and `about.hbs`. The archives and `sha256.sum` carry signed build
   provenance (`actions/attest`). The server's `/install.sh` and
   `/install.ps1` (`apps/server/src/cli-install.ts`) install exactly these
   archives for the server's `SERVER_VERSION`, so keep archive names, formats
   and `install-path` in step with that file.

Release **orchestration** lives in the root `.github/workflows/release.yml`;
cargo-dist **artifact** settings (targets and installers) live in
`dist-workspace.toml` here. When you change `dist-workspace.toml`, run
`dist generate` locally to inspect the generated workflow and port the relevant
changes into the root workflow deliberately — CI has no release-drift check.
See `docs/releasing.md`.

## Operational documentation

Keep [CLI](../../docs/cli.md), [MCP](../../docs/mcp.md),
[embeddings](../../docs/embeddings.md) and [host adapter](../../docs/cockpit-adapter.md)
aligned with shared schemas and real fixture commands. `state.sqlite` is not
disposable; indexes are derived. Sealed enrollment/provider secrets require a
native keystore, while remote credentials are private and origin/resource-bound.
Report missing platform/model checks as incomplete. Never claim a host spike
certifies another architecture. Native build jobs are capped at three.
