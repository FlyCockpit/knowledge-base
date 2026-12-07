# Hosting

Dokploy on a VPS is the documented deployment target. Production and container development run one server and one dedicated worker on the same host.

## Bootstrap

- `ADMIN_EMAIL` is one trimmed lowercase valid email. It identifies a single bootstrap administrator.
- Production email `/signup` and `SETUP_KEY` bootstrap require `ADMIN_EMAIL` before first-user creation, including when `SIGNUP_ENABLED=true` (a different first signup fails without creating a user). The browser `[bootstrap]` token flow (`/$lang/setup`) works in production even when `ADMIN_EMAIL` is unset (accepting any valid email once the 256-bit log token is verified) and restricts the address to `ADMIN_EMAIL` when it is set.
- Dev/test may bootstrap the first valid account when `ADMIN_EMAIL` is unset.
- After `BootstrapState` completes, the email never re-promotes a demoted user.
- Disabled public signup still accepts admin invitations. When SMTP is off, invite returns the one-time link privately, and spending it verifies the address. When SMTP is configured but the invite mail fails, the admin also gets the link, but it only sets the password: the invitee confirms the address through the mail sign-in sends them.
- Open public signup without email delivery creates accounts that cannot verify: only a mailed link proves an address, and no admin can mark one verified. The sign-up and verify-email pages tell the user to ask an admin to set up email and then request a new verification link. Where email can't be set up, an admin can remove the account and invite the address instead: that private invite link verifies the address, but only on a server with no SMTP at all, so a half configuration (`SMTP_HOST` without `SMTP_FROM`) must be removed first.
- Verification or linking an existing pending invite through its existing SSO capability retires its older reset links atomically with activation. SSO activation also clears an earlier invite password and retires standing credentials before the new SSO session is minted. An unproved link that loses that race answers `INVALID_TOKEN`; a failed password transaction leaves its token and proof available for retry. Default implicit SSO linking to an unverified local account stays denied. See [password recovery and lock order](./access-matrix.md#password-recovery-and-lock-order).

### First admin without email (browser `[bootstrap]` token or `SETUP_KEY`)

The `ADMIN_EMAIL` sign-up at `/$lang/signup` sends a verification email (it is active only when SMTP is configured). Without SMTP, use either the browser `[bootstrap]` token (default, zero-config, recommended for one-click Dokploy deploys) or `SETUP_KEY` (scripted/CI deploys without log access):

#### Browser `[bootstrap]` token (no SMTP, no CLI)

1. Boot the server on an empty database with `FORCE_SSO=false` (no `SMTP_*`, `SETUP_KEY`, or `ADMIN_EMAIL` required). The server stores only the SHA-256 hex digest of a 32-byte CSPRNG token in `Verification` (`bootstrap-admin:active`, 30-minute TTL, single-use, replaced on restart) and emits a validated `setup.bootstrap-token` record in the container logs with `[bootstrap]`. While no administrator exists and the token is unexpired, the server re-prints the same unclaimed `[bootstrap]` notice every 5 minutes (never after an admin exists or the token expires), and production access logs omit successful `/health`, `/ready`, and static asset requests so startup notices remain visible in short log views.
2. Open `/en-US/setup` (linked from the landing page and sign-in page), paste the token from the container logs (e.g., Dokploy's **Logs** tab or `docker compose logs server`), and enter your name, email, and password. If `ADMIN_EMAIL` is set, the email must match it; if unset, any valid email is accepted.
3. The public `setup.bootstrapFirstAdmin` procedure charges a fail-closed per-IP budget (`rl:setup-bootstrap`: 5 attempts / 15 min, 15-min block), checks the digest in constant time before password hashing or state checks, then atomically under `lockIdentityAuthority` → `lockBootstrapState` creates the verified admin (two-factor grace starting now), completes `BootstrapState`, and purges both `bootstrap-admin:active` and `setup-admin:*`.
4. The page signs you in immediately and offers optional Step 2 TOTP enrollment (or skip within the 24-hour admin grace window). Once an administrator exists, future restarts print nothing.

#### Scripted / CI (`SETUP_KEY`)

1. Set `SETUP_KEY` (32 to 512 characters, `pnpm generate:secret`) next to `ADMIN_EMAIL` on the server and deploy.
2. From any machine with a checkout, run `pnpm deploy:generate-admin --url https://kb.example.com --email <ADMIN_EMAIL>` and type the key when asked (it is never taken as an argument). It prints a one-time link valid for an hour; re-running replaces it.
3. Open the link and choose the password. That creates the admin (email verified, two-factor grace starting now) and completes bootstrap in one transaction (also purging any active `[bootstrap]` token).
4. Sign in, enroll two-factor authentication, then remove `SETUP_KEY` and redeploy. Admins see a reminder until you do.

The rules: `POST /api/setup/admin` and `setup.claimFirstAdmin` answer 404 while `SETUP_KEY` is unset (removing it also kills an unspent link). The key is compared in constant time, the route is limited to 5 attempts per IP per 15 minutes (fail-closed) and every attempt writes one `setup.first-admin` record without the key, address or link. Issuing creates no user, only a hashed link. The claim takes the identity authority lock and the `BootstrapState` row lock and applies the same policy as the sign-up, so production admits only `ADMIN_EMAIL`, and a racing sign-up and the claim cannot both create an admin. Both refuse once bootstrap is complete and under `FORCE_SSO`.

## Volumes and processes

- One data volume at `KB_DATA_ROOT` holds `repos/`, `assets/`, `models/` and `index/`. Server and worker both mount it RW; nothing is mounted below it.
- Security tradeoff: a compromised worker (provider HTTP client, native model child, mirror Git/SSH path) can modify Git repos, CAS bytes and index files, and the server also mounts `models/`. No read-only OS control remains; the nonroot UID, the private mirror-key tmpfs check, process fences, Git/CAS hash verification and backups remain.
- Git is the Markdown source of truth. Postgres holds application metadata. The derived search index is SQLite files on the data volume.
- The server applies committed migrations; MIGRATE_ON_START=false workers wait and register. See [schema migrations](./schema-migrations.md).

Git push recovery runs under the drained server volume fence. Startup and periodic
recovery remove abandoned request spools while preserving every live upload through
disposal. Unpublished pushes release history quota for discarded quarantine files;
files migrated into canonical object storage remain charged, including partial
migrations and unreachable objects. The hook records the incoming file inventory
before publication so recovery can distinguish these outcomes. Native child drain
and exit delivery bind both the operation identity and PID.

## Human vs data plane

Server control pages configure users, instance settings, jobs, shares, credentials, mirrors, and sealed enrollment. MCP exposes the complete common data-plane catalog. No locally unsupported tools; no handler stubs for unpublished tools.

The worker builds each index generation as one immutable SQLite file, `index/<kbId>/<generationId>.sqlite` under `KB_DATA_ROOT`, under one-per-KB and two-global build permits; no database role or credential is involved. Builds reserve disk on the volume's quota account first. The server reads published files read-only through its reader-thread pool and never writes them. Retention deletes superseded and failed generations' files; a reconciler removes abandoned temporaries after a five-minute grace. Postgres is the plain official `postgres:18.6-trixie` image.

Source server development rebuilds the executable pre-receive hook before startup. Every receive also checks the fixed hook before launching Git. Volume initialization restores owner read/write/search permissions without changing group/other bits; packaged admission checks the data root's effective read/write/search access for both roles.

The mirror worker requires a UID 1000-owned private tmpfs at `/run/kb-mirror` (mode 0700); the generated worker Compose service provides it. Worker admission refuses a disk-backed key directory. Mirror setup reads the remote's SSH host keys from the **server** container (an outbound connection to the remote's SSH port, under the same public-network egress policy), so allow that egress where the server's is restricted; pasting the host keys under "Advanced" works without it. Mirror activation verifies a pending key with SSH and a dry-run; pushing main is always an explicit human action. Lost push acknowledgements are recorded as unknown and retries reconcile the advertised remote SHA before sending again; an aggregate Git error alone does not prove rejection. A later failed probe or rejection retains earlier uncertainty until reconciliation succeeds. Accepted bytes cannot be rolled back. Failed ownership/process observation or cleanup retains the execution reservation and retired ciphertext, so disconnect cannot report success until a later recovery confirms drain. Restore observation access and rerun worker recovery before retrying disconnect.

Mirror recovery requires readable, valid helper and process-group ownership evidence before it acknowledges a drain. Invalid process records are re-observed at most twice; only a newly validated record or confirmed process absence permits progress. Observation or cleanup failures retain the reservation and retired deploy-key ciphertext and prevent disconnect success. Restore access to the existing private tmpfs evidence and retry recovery; do not delete it while a previous process may still be running. Helper and network admission each wait for their identity marker to be recorded, and normal cleanup removes the private scratch only after both have drained.

## Quiesced backup bundles

Backups default off: `BACKUP_ENABLED` defaults to `false`. No storage or
scheduler is required, migrations proceed without backup hooks, and
health/freshness does not degrade. Startup prints one notice explaining how to
enable them. Opt in with `BACKUP_ENABLED=true`, `BACKUP_AGE_RECIPIENT` and a
destination: a volume mounted at `BACKUP_DIR` and/or `BACKUP_S3_BUCKET` (the
image's `/app/backups` without a volume does not count);
regenerate Dokploy config with `--backups true` for the shared output volume and
backup service. `BACKUP_SCHEDULE=daily` opts into daily runs; default is off.
Scheduled/operator `scripts/backup.sh` backups require `BACKUP_AGE_RECIPIENT` only when enabled.
Enabled with no recipient or no destination, every backup refuses before
touching the database and every start that migrates refuses at startup, even
with nothing pending and on a brand-new database (the runner takes no bundle of
an empty catalog but still checks the destination).
The server image backup role mounts the data volume read-only and inventories only repos/ and assets/.
Use pinned age v1.3.2; recommend `age-keygen -pq` and its `age1pq1…` public
recipient. Classic `age1…` recipients also work. Keep the private identity,
`KB_MASTER_KEY`, and Better Auth secrets separately with the operator.

A durable maintenance request closes server writes/uploads and worker effects.
After five-minute bounded drain acknowledgements, the offline role acquires
both volume lifetime flocks and the maintenance/schema database locks. A single
exported PostgreSQL snapshot accompanies Git history, disk CAS bytes (or verified S3 references), schema
ownership inputs, instance identity/authority epoch, head and hash inventories.
The encrypted `.age` file is uploadable only with its completed hash marker.
Valkey and model weights are excluded. Failed/incomplete drains retain maintenance;
restart the fenced server once to run journal/CAS recovery without HTTP admission,
then retry the offline backup. Recovery refuses while a live coordinator owns
maintenance. The read-only backup role never performs Git publication.
Ordinary server startup also reclaims abandoned Git upload spool files before
HTTP admission, under the exclusive server volume fence. This recovery follows
no symlinks and leaves unrelated repository temporary files alone; it does not
run periodically against live uploads. If a CGI spawn or drain cannot be
confirmed within its 60-second execution plus five-second drain budget, native
and Git HTTP admission close. A pending spawn retains its original owner until
the supervisor acknowledges and drains it; replacement requires that fence to
be released.
A successful backup clears admission only after the offline supervisor drains
and releases its locks. Runtime Swarm policies restart on any exit (Compose
uses unless-stopped), so scheduled maintenance returns both processes to service.
While the request persists, replacement startup refuses admission and retries.
When enabled, required pre-migration/pre-drop backups use these same encrypted full bundles; no database-only fallback exists. Disabled backups skip these hooks without blocking migrations or due deletions.

## Offline restore

Use only the server image offline role, with server and worker stopped. Mount a completed
`.age` bundle and its `.complete` marker plus the operator age identity read-only.
Mount one new, empty or skeleton-only, node-writable data volume at `KB_DATA_ROOT`; models, the index and Valkey are rebuilt.
Point DATABASE_URL at a separate empty PostgreSQL 18 database. Run
`restore <bundle.age> <identity-file> <attempt-uuid>` in the
server image. Restore initializes the two volume fence files,
then holds both exclusive flocks and database maintenance/schema locks.

Keep the original KB_MASTER_KEY for provider/sealed/share ciphertext and
BETTER_AUTH_SECRET for TOTP/backup-code records. Missing or wrong needed keys
refuse promotion. Restore verifies every file, Git ref/history/asset lineage,
profile, migration prefix/checksums and source catalog. Unfinished publication journals
are rejected: valid quiesced bundles have already completed that recovery.
Every live Prisma comparison requires a complete successful native diff RPC,
a successful CLI exit, and all native engines drained. Printed SQL followed by
a missing or truncated result cannot admit startup.

On failure, leave staging intact and retry offline with the SAME attempt UUID,
bundle, identity and target. The durable control row blocks migrations and
server/worker startup. Do not copy files onto
an existing deployment; restore requires empty targets and the offline fences.

Promotion increments the authority epoch once, preserves roles/bootstrap and
permanent revocation tombstones, revokes OAuth/PAT/device/browser authority,
destroys deploy keys and disconnects mirrors. Transient work is cancelled.
Active index pointers are cleared; enabled built-in models download again and
usable external profiles receive fresh index jobs. The seven-day deletion hold, invalidated runtime registrations, READY and restore
audit commit only after verified promotion. Users log in again; administrators
explicitly re-enroll credentials and reconnect mirrors. A repeated ready
attempt rechecks its mounted inventory with admission closed during verification.


Reviewed PR merge preparation and details use one operation deadline across Git
reads, final-tree checks, and asynchronous object writes/fsyncs. Interrupted
children drain before the KB lease is released. Divergent merge scratch lives
under the repository volume's `.private/tmp/merge-<attempt-uuid>` inventory,
with a disk-volume reservation before Git object work. Startup and minute
journal recovery reclaim abandoned attempts only under the drained server
volume fence; a live attempt keeps ownership through child/I/O drain and
cleanup. Ordinary cleanup releases the temporary reservation; a reservation
whose cleanup is interrupted also has the existing one-hour expiry fallback.

Concrete setup and custody: [deployment](./deploy.md),
[backup/restore](./backup-restore.md), [model evidence](./embeddings.md).

## Optional asset authority

Disk CAS remains the default. Opt-in S3 makes remote objects authoritative and
local asset payload a strictly bounded shared cache; staging/ZIPs still need
local disk capacity. Logical lineage quotas and live read/revision/manifest/KB
authority checks stay unchanged. Downloads remain server-streamed and private;
there is no signed public bypass or remote deletion. See the
[operator role/configuration matrix](./assets.md#opt-in-s3-operation-and-role-configuration)
for writer/operator/dump identity separation, advisory recency, outage behavior,
dual-fenced initialization/migration/reconciliation and reference-only backup
retention. One server and one worker still share one host/local volume.


## Password pepper

Credential password hashes are sealed with an AES-GCM key derived from `BETTER_AUTH_SECRET`. Before the HTTP listener starts, the server seals legacy hashes and checks all stored envelopes. Unknown keys prevent startup; corrupt values are reported. `pnpm doctor:app` provides a read-only inventory; authenticity is checked at startup. Keep the auth secret outside database backups, and retain the matching secret for every backup.

For a password pepper key change, stop all server replicas, configure the new `BETTER_AUTH_SECRET` and the old value as `BETTER_AUTH_SECRET_PREVIOUS`, then start the server. It rewraps the hashes; remove the previous value only after startup reports none remain and all old replicas are stopped. The previous value covers password hashes only: this application also encrypts TOTP and backup codes with the current auth secret, so changing it requires separate recovery or re-enrollment of those factors. Existing sessions are invalidated. Do not rotate a live deployment without accounting for those effects.

If a key is lost or values are corrupt, stop all servers and any backup, restore, or migration operations, then run `pnpm auth:pepper:reset-unusable` from a checkout with the target database and server environment configured to preview affected user IDs. After reviewing the result, rerun with `--confirm <count>`; an owner targeting a non-local database must also pass `--allow-non-local`. Users must then reset their passwords by email. The recovery command replaces unusable passwords and is irreversible; keep a verified backup before applying it.

## Session cookies

Over HTTPS (every production deploy, plus HTTPS local dev such as portless `https://knowledge-base.localhost`), Better-Auth emits `__Host-`-prefixed cookies (`__Host-better-auth.session_token`, `__Host-better-auth.session_data`, `__Host-better-auth.two_factor`, `__Host-better-auth.admin_session`, etc.) with `Secure`, `HttpOnly`, `Path=/`, and no `Domain` (`packages/auth/src/cookie-config.ts`, `useSecureCookies: false`, `crossSubDomainCookies` disabled). Browsers bind `__Host-` cookies to this exact host so a compromised sibling subdomain cannot plant or overwrite session, 2FA, or admin-impersonation cookies.

- **Plain HTTP dev/test:** Browsers reject `__Host-` / `Secure` cookies on plain `http://` URLs. When `BETTER_AUTH_URL` starts with `http://` outside production, `resolveAuthCookieConfig` falls back to unprefixed `better-auth.*` cookies (`secure: false` unless `CORS_ORIGIN` is set).
- **Upgrade impact (one-time sign-out):** Upgrading an existing deployment from Better-Auth's default `__Secure-better-auth.*` cookies to `__Host-better-auth.*` signs browser sessions out once because old `__Secure-` cookies are no longer read. Users simply sign in again; CLI device tokens, MCP personal access tokens, OAuth grants, and REST API keys are unaffected.
- **Session IP minimization:** Session rows do not persist client IP addresses (`advanced.ipAddress.disableIpTracking: true` in `packages/auth/src/index.ts`, and `databaseHooks.session.create.before` clears `ipAddress` on two-factor session rotations so legacy rows never copy an address forward). App IP rate-limit keys and audit lines continue to use the canonical server resolver (`resolveClientIp` / `resolveClientAddress`). Existing legacy `session.ipAddress` values are left in place until those sessions expire.

## Two-factor issuer

TOTP setup QR codes and `otpauth://` URIs use the deployment's configured display name (`VITE_APP_NAME`, defaulting to `KnowledgeBase`), normalized by `webVars.VITE_APP_NAME` (`packages/env/src/vars/web.ts`) and `resolveAppName` (`packages/env/src/server.ts`), and include an `image` query parameter pointing at `<origin>/pwa-512x512.png` on the deployment's public web origin (`CORS_ORIGIN || BETTER_AUTH_URL`). Branding is resolved once via `resolveTwoFactorTotpBranding` (`packages/auth/src/two-factor-totp-uri.ts`), wired to both `betterAuth({ appName })` and `twoFactor({ issuer })` (`packages/auth/src/index.ts`, with the `/two-factor/enable` before-hook ignoring client-supplied `issuer` overrides), and applied to every returned `totpURI` via `applyTwoFactorTotpBranding`. In Docker and Dokploy deployments, `VITE_APP_NAME` is forwarded into the server build args and runtime environment (`Dockerfile` carries `ARG VITE_APP_NAME` into the `runner` stage); locally, `loadRootDotenv` (`packages/env/src/root-env.ts`) reads `VITE_APP_NAME` from the repo-root `.env` or falls back to `apps/web/.env*` in Vite's precedence order when unset. Because the issuer is only an authenticator display label, existing TOTP enrollments continue working after an upgrade or rename and keep their previous label in the authenticator app until re-added.
