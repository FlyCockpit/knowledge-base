# Changelog

All notable changes to this project are documented in this file. The project follows [Semantic Versioning](https://semver.org/).

## Unreleased

## 1.2.0 — 2026-12-27

- **Better search results:** search now ranks whole pages instead of loose passages, matches different forms of a word ("deploy", "deployed", "deploying"), and gives more weight to titles and headings. Guides and code pages are told apart, and agents can ask for one kind with the new optional `kind` search input. The web app can filter by kind too.
- **Index progress:** while an index builds, the web app shows a progress bar, and `knowledge_index_status` reports the stage and how far it is.
- **Separate limits for index rebuilds and embedding profile switches:** each has its own hourly allowance per knowledge base, the message says how long to wait, and an instance administrator can change the rebuild limit under Admin → Limits.
- **Clearer message when turning off two-factor sign-in:** a wrong password is now explained next to the password field.

### Security

- Password-reset and verification emails are now sent after the response, so response times no longer hint at whether an account exists.
- Changing your password now cancels password-reset links that were sent before the change.
- When the setup email address already belongs to an account, first-time setup now explains how to continue.
- **Dependency updates:** `mysql2` 3.25.0 fixes CVE-2026-139877.
- Developer tools are no longer part of the production web build.

### Upgrade notes

- **Database migration:** one additive migration (index progress columns and two indexes on sign-in tables) is applied automatically on server startup when `MIGRATE_ON_START=true`.
- **One automatic index rebuild:** after the upgrade, each knowledge base's search index is rebuilt once in the background, on the server and in local `kb` stores. Existing embeddings are reused where the text has not changed. Search keeps working on the old index until the new one is ready.
- **Going back to 1.1.4:** 1.1.4 cannot read the rebuilt indexes. Restore the backup taken before the upgrade.
- **`kb mcp --server`:** `kb` 1.1.3 and 1.1.4 keep working with a 1.2.0 server. Upgrade older versions together with the server. The new search input needs `kb` 1.2.0.

## 1.1.4 — 2026-12-19

- **Resilient Markdown table indexing and index rebuilds (server and `kb` CLI):** Markdown tables with blank or duplicate headers or oversized cells now fall back cleanly to searchable prose instead of aborting indexing, and any single unreadable or unparsable document is isolated as `SKIPPED_ERROR` so one bad file can never stall an entire knowledge base's search index rebuild.
- **Nested scroll containers:** Removed vertical `overscroll-contain` from nested scroll boxes in the web UI so parent page scrolling stays smooth.
- **Dependency updates:** Updated `@aws-sdk/client-s3` and `@types/node`.

### Upgrade notes

- **Database migration:** Includes one additive migration adding `SKIPPED_ERROR` to `GenerationDocumentState`, applied automatically on server startup when `MIGRATE_ON_START=true`.

## 1.1.3 — 2026-12-17

- `kb mcp --server` now works with a newer server that only adds response fields or values, and with an older server. Input or behaviour changes are still refused.

### Security

- **Node.js 26.15.1:** The server, worker and dev images now build on the digest-pinned official `node:26.15.1-trixie-slim` base image, which fixes CVE-2026-143945 (critical). Local development and CI also require Node.js 26.15.1 or newer.
- **Dependency updates:** Better Auth `1.7.30`, Hono `4.13.24`, oRPC `1.17.3`, and other patch and minor updates, including a `minimatch` `11.0.12` override for GHSA-3924-r96c-gp9w.

### Changed

- Newly issued API keys, MCP tokens and their JSON configuration, fallback invite links, and authenticator setup keys and backup codes are hidden by default. You can reveal them or copy the original values directly.

## 1.1.2 — 2026-12-09

- **Local semantic search survives a Mac reboot or upgrade:** `kb` no longer refuses its own model cache after macOS restarts. Before, knowledge bases using the built-in embedding model could no longer build their semantic index, and search fell back to keywords. Existing caches keep working without being cleared or downloaded again, and are upgraded in place. The cache stays as strictly protected as before: a swapped or redirected cache directory is still refused. A knowledge base whose index build already failed recovers with its next change or `knowledge_index_rebuild`.
- **Index build failures say why:** when a local index build fails, `knowledge_index_status` now reports the specific error code and an `errorMessage` explaining the cause (home directory shown as `~`), and `kb mcp` logs the reason. Search results say `SEMANTIC_INDEX_FAILED` when a knowledge base's semantic index failed to build, instead of reporting the embedding model as unavailable. The server and web UI use the same notice. Upgrade `kb` and the server together if you use `kb mcp --server`.

### Upgrade notes

- **No downgrade of local stores:** `kb` 1.1.2 upgrades a local store's database when it first opens it, and `kb` 1.1.1 then refuses that store. On macOS and Linux it also rewrites the model cache's ownership records, which 1.1.1 no longer accepts. To go back to 1.1.1, restore a backup of the store taken before the upgrade and on macOS and Linux delete `kb`'s model cache folder (`~/Library/Caches/kb/models` on macOS; `$XDG_CACHE_HOME/kb/models`, by default `~/.cache/kb/models`, on Linux), then run `kb model download <model>` with 1.1.1.

## 1.1.1 — 2026-12-09

- **MCP tool compatibility:** The server and CLI advertise portable tool schemas that work across model providers, including Gemini. Upgrade `kb` and the server together if you use `kb mcp --server`.
- **Authenticator branding:** New two-factor setup codes use the deployment's configured display name and include its logo for apps that support it. Existing entries keep their current label and continue working.
- **CLI build fix:** Updated Serde to 1.0.230 after 1.0.229 was yanked.

## 1.1.0 — 2026-12-07

- **First-admin browser setup without SMTP:** on a fresh install with no administrator, the server now prints a single-use `[bootstrap]` token in the server container logs (30-minute expiry, re-printed every 5 minutes while unclaimed and unexpired so container-log viewers keep it visible, SHA-256 digest stored only, fail-closed per-IP rate limiting) for creating the first verified administrator at `/$lang/setup` with optional immediate TOTP setup — no `SMTP_*`, `SETUP_KEY`, or `ADMIN_EMAIL` required. Existing `SETUP_KEY` and SMTP `ADMIN_EMAIL` bootstrap flows remain supported. See [deploy](docs/deploy.md) and [hosting](docs/hosting.md).
- **Quiet production access logs:** in production, successful `GET`/`HEAD` requests to health probes (`/health`, `/ready`) and static frontend/PWA assets (`/assets/*`, `/manifest.webmanifest`, `/favicon.ico`, service-worker and icon files) no longer clutter container access logs, while error responses (`>= 400`), thrown errors, and all API/document/non-asset traffic remain logged.
- **Hardened auth cookies and session privacy:** Better-Auth browser cookies now use the RFC 6265bis `__Host-` prefix (`Secure`, `HttpOnly`, `Path=/`, no `Domain`) on HTTPS/production deployments, and client IP addresses are no longer persisted on session rows (`disableIpTracking: true`).
- **Better Auth `1.7.29`:** update the Better Auth family (`better-auth`, `@better-auth/core`, `@better-auth/oauth-provider`, `@better-auth/mcp`, `@better-auth/cimd`) from `1.7.18` to `1.7.29` (with `better-call` `1.4.6`), bringing upstream's cross-client refresh-family revocation fix alongside the existing `/oauth2/revoke` guard plus upstream OAuth, DPoP, CIMD, session, and two-factor hardening.
- **Reliable parallel exports and upload retry windows:** keep shared same-user export artifacts alive until every attached downloader acknowledges (or the download window expires) so concurrent exports of the same knowledge base no longer fail with `NOT_FOUND`, and fix the staged upload budget retry window and export discard state.
- **Per-account asset-read rate limiting:** key `/kb-assets/*` read rate limits per account for signed-in users (browser sessions and bearer tokens) and per IP for anonymous requests, using a 60-second sliding window so users behind a shared NAT IP no longer block each other.
- **Hybrid post-quantum TLS for the `kb` CLI:** every HTTPS connection made by `kb` and `kb-client` (remote MCP, `kb login`, embedding providers, model downloads) now uses rustls with `aws-lc-rs` and offers `X25519MLKEM768` first, falling back seamlessly to `X25519` on servers without it. Building from source needs a C compiler for AWS-LC (already required for llama.cpp).
- **Phone toast wrapping and screen-reader announcements:** wrap long toast descriptions cleanly on narrow phones and announce each toast once via dedicated polite/assertive live regions.
- **CLI local store migrations and Windows reliability:** move `kb`'s local `state.sqlite` store to numbered forward migrations from `user_version = 1` (preserving existing `1.0.0` stores) and reap child process trees cleanly on Windows.
- **CLI dependency security update:** update `serde_json` to `1.0.157` in the `kb` CLI workspace for `RUSTSEC-2026-0649` (`knowledge-base` does not enable or use `RawValue`).
- **Release usability, Homebrew, and provenance:** publish the `kb` Homebrew formula (`brew install flycockpit/tap/kb`) and changelog notes with every release; `/ready` reports `version` alongside `commit`; `/install.sh` uses `tar -xoJf` so root installs keep root ownership; [deploy](docs/deploy.md) adds a published-image self-hosting Compose recipe; container images and all GitHub Release assets receive signed SLSA build provenance (`source.tar.gz` is the `apps/cli` workspace only); `TURBO_TOKEN` uses a BuildKit secret mount in both Dockerfiles; and [SECURITY.md](SECURITY.md) lists `security@flycockpit.app` for private vulnerability reporting.

### Upgrade notes

- **One-time browser sign-out:** upgrading an existing HTTPS/production deployment to `1.1.0` signs out browser sessions once because legacy `__Secure-` session cookies are replaced by `__Host-` cookies. CLI logins, MCP tokens, OAuth grants, and REST API keys are unaffected.
- **Environment variables:** no new required environment variables.
- **Database migration:** includes one additive release migration (shared export reader-acknowledgement columns on `export_artifact` and `export_request_key`), applied automatically on server startup when `MIGRATE_ON_START=true`.

## 1.0.0 — 2026-12-03

First public release.

- Self-hosted Markdown knowledge bases with Git as the source of truth, a web control plane, Postgres metadata and a dedicated BullMQ worker.
- Per-KB OAuth, personal access token and device grants for the MCP data plane, with independent read, propose, write, review and manage permissions, and a dream, edit or both write mode on every write-capable grant. Instance admins have no implicit private KB access.
- Atomic document changes, client-generated dreams, Git smart-HTTP pushes, reviewed pull requests and human-controlled one-way mirrors, set up through a guided flow: any common remote URL, host keys checked against GitHub, GitLab and Bitbucket's published fingerprints (or confirmed by you), deploy-key steps with a direct link, and a connection test with plain-words results before anything is enabled.
- A document workspace in the web app: file tree, tabs, quick open, read and edit views, and renaming or moving a document as one Git rename. Earlier versions and deleted documents can be restored as new revisions, unsaved drafts survive a reload, and each document's history says who wrote each version. Knowledge bases can be pinned to the sidebar.
- Sharing by emailed invitation, with a pending list to resend or cancel and an inbox for the recipient.
- Hybrid full-text and vector search over rebuildable SQLite indexes, optional local CPU embedding models (llama.cpp v0.9.0 in both the worker and the `kb` CLI, so server and CLI vectors stay at parity) and OpenAI-compatible providers. With a built-in model, or an external provider registered with a measured calibration family, the web app shows how close each result is and folds weaker matches.
- Historical content-addressed assets on disk or optional S3 authority, private revision-bound media reads and bounded ZIP exports. Exports are server-owned background jobs: starting one returns at once, the web app and `kb export` show progress and can cancel, the job survives the browser closing, and a restart or its 30-minute deadline ends it with a clear reason, so no export waits inside one request (safe behind a Cloudflare Tunnel's 100 s budget).
- Human-approved sealed values delivered only as recipient-encrypted envelopes to exact authorized consumers, managed as a list with add, give access and revoke.
- MCP over stateless streamable HTTP: `2026-07-28` with `2025-06-18` compatibility for older clients. Admins can list and delete OAuth clients. See [client guides](docs/mcp.md).
- A REST control-plane API (`/api/v1`, OpenAPI at `/api/v1/openapi.json`) for REST API keys from Settings → API keys: create, list, read and delete knowledge bases and mint, list and revoke child MCP tokens, each within the key's chosen reach, permissions and toggles and your live access. Keys last 365 days by default or never expire; their tokens can carry any personal-access-token option and either outlive the key or end with it, and revoking a key asks whether to revoke its tokens too. API keys and MCP tokens are refused on each other's surfaces. See [REST API](docs/rest-api.md).
- Admin → Limits sets the KB create rate per owner (default 5 per hour, shared by the web, MCP and REST), the live KBs per owner (default 20) and the child tokens per API key (default 200).
- Stored password hashes are sealed under a key derived from `BETTER_AUTH_SECRET`. Resetting a password signs out every session and revokes the account's tokens, connected apps, API keys and CLI logins.
- Offline encrypted backup bundles and fenced restore with authority revocation before admission.
- Per-KB journal recovery: a KB whose recovery fails is quarantined as `REPAIR_REQUIRED` while the others recover, and a fault that looks host-wide quarantines nothing.
- The Rust `kb` CLI and reusable `kb-client` for local and remote (single- or multi-server) MCP, with GitHub Release archives and installers for Linux, macOS and Windows (the Windows binary needs the x64 Visual C++ v14 Redistributable).
- Container images for server and worker; migrations, encrypted backup and offline restore commands live in the server image, with documented Dokploy deployment and key custody.

### Operator notes

- Backups are off by default (`BACKUP_ENABLED=false`). With `BACKUP_ENABLED=true`, every migrating start needs a destination (a volume mounted at `BACKUP_DIR` or `BACKUP_S3_BUCKET`) and an age recipient, or it is refused. See [backup and restore](docs/backup-restore.md).
- Anonymous rate limits key on the client IP through an explicit `TRUST_PROXY_HOPS` (default `0`; the generated Dokploy Compose sets `1`). See [deploy](docs/deploy.md).
- Keep `BETTER_AUTH_SECRET` apart from backups, and change it only with `BETTER_AUTH_SECRET_PREVIOUS` set (it covers password hashes only; two-factor needs re-enrollment): a server that finds hashes sealed under an unknown key does not start. See [password pepper](docs/hosting.md#password-pepper).
- `DATABASE_POOL_MAX` must be at least 3 (default 10): a password write reserves two connections.
- A home server with no public IP can run behind a Cloudflare Tunnel; the server keeps idle upstream connections open for 95 s, beyond `cloudflared`'s and Traefik's 90 s reuse, and every in-request SMTP send has an absolute deadline. See [deploy](docs/deploy.md#home-server-behind-a-cloudflare-tunnel).
- Both images' entrypoint runs validation and migrations as PID 1, then drops the startup-only backup/asset operator keys before starting the service. See [deploy](docs/deploy.md).
