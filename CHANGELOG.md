# Changelog

All notable changes to this project are documented in this file. The project follows [Semantic Versioning](https://semver.org/).

## Unreleased

- Harden Better-Auth browser cookies with the RFC 6265bis `__Host-` prefix (`Secure`, `HttpOnly`, `Path=/`, no `Domain`) on HTTPS/production deployments and stop persisting client IP addresses on session rows (`disableIpTracking: true`). **Upgrade note:** upgrading an existing deployment causes a one-time browser sign-out as legacy `__Secure-` session cookies are no longer read (CLI logins, MCP tokens, OAuth grants, and REST API keys are unaffected).
- Update the Better Auth family (`better-auth`, `@better-auth/core`, `@better-auth/oauth-provider`, `@better-auth/mcp`, `@better-auth/cimd`) from `1.7.18` to `1.7.29` (with `better-call` `1.4.6`), bringing in upstream's cross-client refresh-family revocation fix alongside the existing `/oauth2/revoke` guard plus upstream OAuth, DPoP, CIMD, session, and two-factor hardening.
- Keep shared same-user export artifacts alive until every attached downloader acknowledges (or the download window expires), so parallel exports of the same knowledge base no longer fail with `NOT_FOUND` when one finishes first.
- Key `/kb-assets/*` read rate limits per account for signed-in users (browser sessions and bearer tokens) and per IP for anonymous requests, using a 60-second sliding window instead of a full new window on block so users behind a shared NAT IP no longer block each other.
- Prefer hybrid post-quantum key exchange (X25519MLKEM768) for TLS. Every HTTPS connection the `kb` CLI and `kb-client` make (remote MCP, `kb login`, embedding providers, model downloads) now uses rustls with the aws-lc-rs provider instead of ring and offers X25519MLKEM768 first; servers without it still connect with X25519. Building from source needs a C compiler for AWS-LC (already required for llama.cpp).
- Release usability and provenance: `/ready` now reports `version` alongside `commit`; `/install.sh` extracts release archives with `tar -xoJf` so root installs keep root ownership instead of the archive builder UID; `docs/deploy.md` includes a self-hosting Compose recipe for the published GHCR images; container images and all attached GitHub Release assets receive SLSA build provenance (`source.tar.gz` is documented as the `apps/cli` workspace only); and `TURBO_TOKEN` uses a BuildKit secret mount in both Dockerfiles.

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
