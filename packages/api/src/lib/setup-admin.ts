import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { auth } from "@knowledge-base/auth";
import { recordTwoFactorGraceStartAtCreation } from "@knowledge-base/auth/ban";
import {
  adoptExistingUsers,
  BOOTSTRAP_STATE_ID,
  currentPolicy,
  decideUserCreate,
  FIRST_USER_ROLE,
  lockBootstrapState,
  registerBootstrapCompletionListener,
} from "@knowledge-base/auth/bootstrap";
import {
  BOOTSTRAP_TOKEN_IDENTIFIER,
  SETUP_TOKEN_PREFIX,
} from "@knowledge-base/auth/user-creation-policy";
import { DEFAULT_LOCALE, isSupportedLocale, type Locale } from "@knowledge-base/config/locales";
import prisma, { type Prisma } from "@knowledge-base/db";
import { lockIdentityAuthority } from "@knowledge-base/db/authority-lock";
import { withLockSlot } from "@knowledge-base/db/lock-slots";
import { type BootstrapTokenEvent, logEvent, logInternalError } from "@knowledge-base/env/log";
import { ADMIN_EMAIL, env } from "@knowledge-base/env/server";

/**
 * SETUP_KEY first-admin bootstrap. `issueSetupLink` (called by
 * apps/server/src/setup-routes.ts) hands out a one-time setup link;
 * `claimSetupLink` (the public `setup.claimFirstAdmin` procedure, spent from
 * the web reset-password page) creates the first admin with its password.
 *
 * This is not a second bootstrap mechanism. The one invariant is the existing
 * `BootstrapState` singleton (packages/auth/src/bootstrap.ts): its row lock
 * serializes every first-user create, and `completedAt` is set exactly once.
 * Both calls take that lock, adopt pre-existing users exactly like the
 * Better-Auth adapter does, and decide with the same `decideUserCreate`, so
 * the production rule ("only the ADMIN_EMAIL identity bootstraps") holds
 * here unchanged. SETUP_KEY replaces only the verification email.
 *
 * No user row exists until the link is spent. Issuing writes only a
 * `setup-admin:<sha256(token)>` verification row whose value is the address;
 * the claim then creates the user, its credential account and the bootstrap
 * completion in one transaction under the identity authority lock and the
 * bootstrap row lock. Nothing Better-Auth does (a reset, an SSO link, the admin
 * plugin) can race it, since all of those need a user row. A Better-Auth
 * sign-up racing the claim serializes on the same bootstrap row, so exactly
 * one of them creates the admin and the other sees bootstrap complete.
 *
 * Only the token's hash is stored, and the prefix is not one Better-Auth
 * reads, so no Better-Auth endpoint can spend it. One live link at a time:
 * issuing a new one replaces it.
 */

export { BOOTSTRAP_TOKEN_IDENTIFIER, SETUP_TOKEN_PREFIX };

/** How long a boot-log `[bootstrap]` token stays valid before requiring a restart. */
export const BOOTSTRAP_TOKEN_TTL_SECONDS = 30 * 60;

/** Cadence for re-printing an unclaimed, unexpired `[bootstrap]` token notice (5 minutes). */
export const BOOTSTRAP_NOTICE_REMINDER_INTERVAL_MS = 5 * 60_000;

/** Upper bound on presented bootstrap tokens before hashing (real token = 43 base64url chars). */
export const BOOTSTRAP_TOKEN_MAX_LENGTH = 256;

const BOOTSTRAP_TOKEN_BYTES = 32;
const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/;
// Compared against whenever no valid digest is present, so `timingSafeEqual`
// always compares two 32-byte digests along the same code path.
const PLACEHOLDER_DIGEST = createHash("sha256").update(randomBytes(BOOTSTRAP_TOKEN_BYTES)).digest();

type IssuedBootstrapTokenEvent = Extract<BootstrapTokenEvent, { event: "issued" }>;

// Monotonically increasing generation bumped on every issue, claim, or stop so
// an in-flight reminder check can never outlive the token it was started for.
let activeReminderGeneration = 0;
// Stored at module scope (never captured in a reminder closure) so claiming,
// expiry, or shutdown clears the plaintext notice immediately even while a DB
// check is still pending.
let activeReminderEvent: IssuedBootstrapTokenEvent | null = null;
let activeReminderExpiresAt: Date | null = null;
let activeReminderStop: (() => void) | null = null;

/**
 * Stop any scheduled reminder for the current unclaimed bootstrap token and
 * clear its in-memory notice immediately without deleting the DB row (so an
 * in-flight `/setup` claim during shutdown still completes cleanly).
 */
export function stopBootstrapNoticeReminder(): void {
  activeReminderGeneration += 1;
  activeReminderEvent = null;
  activeReminderExpiresAt = null;
  const stop = activeReminderStop;
  activeReminderStop = null;
  stop?.();
}

// Clear in-memory reminder plaintext immediately whenever Better Auth creates
// the first user or adopts existing users, instead of waiting for the next tick.
registerBootstrapCompletionListener(() => stopBootstrapNoticeReminder());

/**
 * Serialize bootstrap token issuance and reminder emission against raw
 * out-of-band `INSERT INTO "user"` statements. Always called AFTER
 * `lockBootstrapState(tx)` to preserve KB's lock order (`BootstrapState` →
 * `"user"`). `SHARE` mode allows concurrent readers (`SELECT`) while excluding
 * concurrent inserts, with a short timeout so contention fails closed.
 */
async function lockUsersTableShare(tx: Tx): Promise<void> {
  await tx.$executeRaw`SET LOCAL lock_timeout = '2s'`;
  await tx.$executeRaw`LOCK TABLE "user" IN SHARE MODE`;
}

function startBootstrapNoticeReminder(opts: {
  generation: number;
  intervalMs: number;
  expiresAt: Date;
  clock: () => Date;
  log: (event: BootstrapTokenEvent) => void;
  onReminderError: (error: unknown) => void;
}): void {
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let expiryTimer: ReturnType<typeof setTimeout> | undefined;
  const stop = () => {
    if (stopped) return;
    stopped = true;
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
    if (expiryTimer !== undefined) {
      clearTimeout(expiryTimer);
      expiryTimer = undefined;
    }
    if (activeReminderStop === stop) {
      activeReminderStop = null;
      activeReminderEvent = null;
      activeReminderExpiresAt = null;
    }
  };
  const isCurrent = () =>
    !stopped &&
    activeReminderGeneration === opts.generation &&
    activeReminderEvent !== null &&
    activeReminderExpiresAt !== null &&
    opts.clock() < opts.expiresAt;
  const scheduleNext = () => {
    if (!isCurrent()) {
      stop();
      return;
    }
    const remainingMs = opts.expiresAt.getTime() - opts.clock().getTime();
    if (remainingMs <= 0) {
      stop();
      return;
    }
    timer = setTimeout(
      () => {
        timer = undefined;
        void onTick().catch(() => {
          if (isCurrent()) {
            scheduleNext();
          } else {
            stop();
          }
        });
      },
      Math.min(opts.intervalMs, remainingMs),
    );
    timer.unref?.();
  };
  const onTick = async () => {
    if (!isCurrent()) {
      stop();
      return;
    }
    try {
      const outcome = await withLockSlot(() =>
        prisma.$transaction(async (tx): Promise<"stop" | "continue"> => {
          const state = await lockBootstrapState(tx);
          if (!isCurrent()) {
            return "stop";
          }
          await lockUsersTableShare(tx);
          if (!isCurrent()) {
            return "stop";
          }
          const tickNow = opts.clock();
          if (
            state.completedAt != null ||
            (await adoptExistingUsers(tx, currentPolicy()))?.completedAt != null
          ) {
            await deleteBootstrapTokens(tx);
            return "stop";
          }
          const current = await tx.verification.findFirst({
            where: { identifier: BOOTSTRAP_TOKEN_IDENTIFIER },
            orderBy: { createdAt: "desc" },
            select: { value: true, expiresAt: true },
          });
          const eventToLog = activeReminderEvent;
          if (
            !isCurrent() ||
            eventToLog === null ||
            current === null ||
            current.expiresAt <= tickNow ||
            !verifyBootstrapTokenDigest(eventToLog.token, current.value)
          ) {
            return "stop";
          }
          opts.log(eventToLog);
          return "continue";
        }),
      );
      if (outcome === "stop") {
        stop();
      }
    } catch (error) {
      // Fail closed on transient DB/lock/logger errors: never print when
      // bootstrap state is unknown and never surface an unhandled rejection.
      try {
        opts.onReminderError(error);
      } catch {
        // Never let a secondary error sink trigger an unhandled rejection.
      }
    } finally {
      if (isCurrent()) {
        scheduleNext();
      } else {
        stop();
      }
    }
  };
  activeReminderStop = stop;
  // Independent expiry timer guarantees plaintext cleanup right at `expiresAt`
  // even if a DB check or lock-slot wait is delayed past expiry.
  const expiryDelayMs = opts.expiresAt.getTime() - opts.clock().getTime();
  if (expiryDelayMs <= 0) {
    stop();
    return;
  }
  expiryTimer = setTimeout(() => {
    expiryTimer = undefined;
    stop();
  }, expiryDelayMs);
  expiryTimer.unref?.();
  scheduleNext();
}

/** Better-Auth's id for an email/password account (`Account.providerId`). */
const CREDENTIAL_PROVIDER_ID = "credential";

/**
 * - `bootstrap_complete`: bootstrap is over (an admin was chosen, or users
 *   already exist). SETUP_KEY can never create another admin.
 * - `email_not_allowed`: the bootstrap policy refuses this address (in
 *   production, anything but ADMIN_EMAIL, or ADMIN_EMAIL is unset).
 * - `ready`: `url` is a fresh one-time setup link; every earlier link died.
 */
export type SetupLinkResult =
  | { kind: "bootstrap_complete" }
  | { kind: "email_not_allowed" }
  | { kind: "ready"; url: string; expiresAt: Date; email: string };

export type ClaimSetupLinkResult =
  | { kind: "claimed"; userId: string }
  | { kind: "invalid_token" }
  | { kind: "password_too_short" | "password_too_long" };

type Tx = Prisma.TransactionClient;

/** The display name a bootstrap admin starts with: the address's local part. */
export function bootstrapAdminName(email: string): string {
  const local = email.split("@")[0]?.trim() ?? "";
  return (local || "Admin").slice(0, 100);
}

/** The stored identifier for a raw setup token: only its hash is kept. */
export function setupTokenIdentifier(token: string): string {
  return `${SETUP_TOKEN_PREFIX}${createHash("sha256").update(token).digest("base64url")}`;
}

/**
 * The web reset-password page in setup mode, absolute against the web origin
 * so a split-origin deploy (`CORS_ORIGIN` set) lands on the app.
 */
export function setupLinkUrl(token: string): string {
  const url = new URL(`/${DEFAULT_LOCALE}/reset-password`, env.CORS_ORIGIN || env.BETTER_AUTH_URL);
  url.searchParams.set("setup", "1");
  url.searchParams.set("token", token);
  return url.toString();
}

function deleteSetupLinks(tx: Tx) {
  return tx.verification.deleteMany({ where: { identifier: { startsWith: SETUP_TOKEN_PREFIX } } });
}

function deleteBootstrapTokens(tx: Tx) {
  return tx.verification.deleteMany({ where: { identifier: BOOTSTRAP_TOKEN_IDENTIFIER } });
}

function sha256Digest(value: string): Buffer {
  return createHash("sha256").update(value, "utf8").digest();
}

/**
 * Constant-time check of a presented boot-log bootstrap token against its
 * stored SHA-256 hex digest. Both sides are 32-byte buffers, so
 * `timingSafeEqual` runs unconditionally regardless of input length or
 * whether an active token exists.
 */
export function verifyBootstrapTokenDigest(
  candidate: unknown,
  storedHex: string | null | undefined,
): boolean {
  const presented =
    typeof candidate === "string" &&
    candidate.length > 0 &&
    candidate.length <= BOOTSTRAP_TOKEN_MAX_LENGTH
      ? candidate
      : "";
  const expected =
    typeof storedHex === "string" && SHA256_HEX_PATTERN.test(storedHex)
      ? Buffer.from(storedHex, "hex")
      : null;
  const equal = timingSafeEqual(sha256Digest(presented), expected ?? PLACEHOLDER_DIGEST);
  return equal && expected !== null && presented !== "";
}

/** Absolute URL of the browser first-admin setup page (`/$lang/setup`). */
export function bootstrapSetupUrl(locale: Locale = DEFAULT_LOCALE): string {
  return new URL(`/${locale}/setup`, env.CORS_ORIGIN || env.BETTER_AUTH_URL).toString();
}

/** Whether an unexpired boot-log `[bootstrap]` token currently exists. */
export async function hasActiveBootstrapToken(now = new Date()): Promise<boolean> {
  const row = await prisma.verification.findFirst({
    where: { identifier: BOOTSTRAP_TOKEN_IDENTIFIER, expiresAt: { gt: now } },
    orderBy: { createdAt: "desc" },
    select: { id: true },
  });
  return row !== null;
}

export type IssueBootstrapTokenResult =
  | { kind: "admin_exists" }
  | { kind: "force_sso" }
  | { kind: "stopped" }
  | { kind: "issued"; expiresAt: Date };

/**
 * Startup step: when bootstrap is incomplete (no admin or pre-existing users)
 * and password sign-in is enabled, issue a short-lived single-use `[bootstrap]`
 * setup token, store ONLY its SHA-256 digest in `Verification`, emit the
 * validated `setup.bootstrap-token` record over the structured output channel
 * (published to container stdout under `[bootstrap]`), and re-print that same
 * unclaimed notice every 5 minutes while no admin exists and the token is
 * unexpired.
 *
 * Replaces any earlier boot-log token (restarting the container while no admin
 * exists prints a fresh token). Under `FORCE_SSO` no token is issued because a
 * password-created admin could not sign in; emits recovery guidance instead.
 */
export async function issueBootstrapTokenIfNeeded(
  opts: {
    ttlSeconds?: number;
    now?: Date;
    clock?: () => Date;
    forceSso?: boolean;
    setupUrl?: string;
    log?: (event: BootstrapTokenEvent) => void;
    onReminderError?: (error: unknown) => void;
    /**
     * Cadence for re-printing the same unclaimed, unexpired notice. Defaults to
     * {@link BOOTSTRAP_NOTICE_REMINDER_INTERVAL_MS} (5 minutes); pass `0` or
     * `null` to disable periodic reminders.
     */
    reminderIntervalMs?: number | null;
  } = {},
): Promise<IssueBootstrapTokenResult> {
  stopBootstrapNoticeReminder();
  const issueGeneration = activeReminderGeneration;
  const ttlSeconds = opts.ttlSeconds ?? BOOTSTRAP_TOKEN_TTL_SECONDS;
  const clock = opts.clock ?? (() => new Date());
  const now = opts.now ?? clock();
  const forceSso = opts.forceSso ?? false;
  const log =
    opts.log ?? ((event: BootstrapTokenEvent) => logEvent("setup.bootstrap-token", event));
  const onReminderError =
    opts.onReminderError ??
    ((error: unknown) => logInternalError("setup.bootstrap-token.error", error));
  const ttlMinutes = Math.max(1, Math.round(ttlSeconds / 60));
  const setupUrl = opts.setupUrl ?? bootstrapSetupUrl();

  const outcome = await withLockSlot(() =>
    prisma.$transaction(async (tx) => {
      if (activeReminderGeneration !== issueGeneration) {
        return { kind: "stopped" as const };
      }
      const state = await lockBootstrapState(tx);
      if (activeReminderGeneration !== issueGeneration) {
        return { kind: "stopped" as const };
      }
      await lockUsersTableShare(tx);
      if (activeReminderGeneration !== issueGeneration) {
        return { kind: "stopped" as const };
      }
      if (
        state.completedAt != null ||
        (await adoptExistingUsers(tx, currentPolicy()))?.completedAt != null
      ) {
        await deleteBootstrapTokens(tx);
        return { kind: "admin_exists" as const };
      }
      if (forceSso) {
        await deleteBootstrapTokens(tx);
        log({ event: "force-sso" });
        return { kind: "force_sso" as const };
      }
      const token = randomBytes(BOOTSTRAP_TOKEN_BYTES).toString("base64url");
      const digestHex = sha256Digest(token).toString("hex");
      const expiresAt = new Date(now.getTime() + ttlSeconds * 1000);
      await deleteBootstrapTokens(tx);
      await tx.verification.create({
        data: { identifier: BOOTSTRAP_TOKEN_IDENTIFIER, value: digestHex, expiresAt },
        select: { id: true },
      });
      if (activeReminderGeneration !== issueGeneration) {
        await deleteBootstrapTokens(tx);
        return { kind: "stopped" as const };
      }
      const issuedEvent: IssuedBootstrapTokenEvent = {
        event: "issued",
        token,
        setupUrl,
        ttlMinutes,
      };
      log(issuedEvent);
      return { kind: "issued" as const, issuedEvent, expiresAt };
    }),
  );

  if (outcome.kind !== "issued") return outcome;
  if (activeReminderGeneration !== issueGeneration) return { kind: "stopped" };

  const intervalMs =
    opts.reminderIntervalMs === undefined
      ? BOOTSTRAP_NOTICE_REMINDER_INTERVAL_MS
      : opts.reminderIntervalMs;
  if (typeof intervalMs === "number" && Number.isFinite(intervalMs) && intervalMs > 0) {
    activeReminderEvent = outcome.issuedEvent;
    activeReminderExpiresAt = outcome.expiresAt;
    startBootstrapNoticeReminder({
      generation: issueGeneration,
      intervalMs,
      expiresAt: outcome.expiresAt,
      clock,
      log,
      onReminderError,
    });
  }
  return { kind: "issued", expiresAt: outcome.expiresAt };
}

export type ClaimBootstrapAdminResult =
  | { kind: "claimed"; userId: string }
  | { kind: "invalid_token" }
  | { kind: "email_not_allowed" }
  | { kind: "email_taken" }
  | { kind: "password_too_short" | "password_too_long" };

/**
 * Spend the boot-log `[bootstrap]` token from the browser `/setup` page to
 * create the first administrator (email verified) with a password.
 *
 * Security invariants:
 *   - Constant-time SHA-256 digest check runs BEFORE password hashing,
 *     bootstrap-state checks, allowlist checks, or email-taken checks, so a
 *     caller without the 256-bit token cannot burn scrypt CPU or probe state.
 *   - Re-verifies the token, expiry, and incomplete `BootstrapState` under
 *     KB's exact lock order (`lockIdentityAuthority` → `lockBootstrapState`),
 *     then creates `User` + two-factor grace start + credential `Account`,
 *     completes `BootstrapState`, and deletes both `bootstrap-admin:active`
 *     and `setup-admin:*` tokens in one transaction.
 *   - When `ADMIN_EMAIL` is set, restricts the first admin to that address;
 *     when unset (e.g. one-click Dokploy deploys), any valid email is accepted
 *     because the 256-bit boot-log token proves operator privilege.
 *   - Never promotes an existing account, and does not burn the token on
 *     fixable operator errors (`email_not_allowed`, `email_taken`, password
 *     policy).
 */
export async function claimBootstrapAdmin({
  token,
  name,
  email,
  password,
  locale,
  adminEmail = ADMIN_EMAIL,
  clock = () => new Date(),
}: {
  token: string;
  name: string;
  email: string;
  password: string;
  locale?: string;
  adminEmail?: string | undefined;
  clock?: () => Date;
}): Promise<ClaimBootstrapAdminResult> {
  const live = await prisma.verification.findFirst({
    where: { identifier: BOOTSTRAP_TOKEN_IDENTIFIER },
    orderBy: { createdAt: "desc" },
    select: { value: true, expiresAt: true },
  });
  const tokenValid = verifyBootstrapTokenDigest(token, live?.value);
  if (!tokenValid || !live || live.expiresAt <= clock()) {
    return { kind: "invalid_token" };
  }

  const authContext = await auth.$context;
  const { minPasswordLength, maxPasswordLength } = authContext.password.config;
  if (password.length < minPasswordLength) return { kind: "password_too_short" };
  if (password.length > maxPasswordLength) return { kind: "password_too_long" };

  // Hash outside the DB locks so scrypt never holds a lock slot.
  const passwordHash = await authContext.password.hash(password);
  const normalizedEmail = email.trim().toLowerCase();
  const normalizedAdminEmail = adminEmail?.trim().toLowerCase() || undefined;
  const trimmedName = name.trim().slice(0, 100);
  const resolvedLocale: Locale = isSupportedLocale(locale) ? locale : DEFAULT_LOCALE;

  try {
    let bootstrapDone = false;
    const result = await withLockSlot(() =>
      prisma.$transaction(async (tx): Promise<ClaimBootstrapAdminResult> => {
        // Same lock order as every identity write: authority lock, then bootstrap singleton.
        await lockIdentityAuthority(tx);
        const state = await lockBootstrapState(tx);
        const current = await tx.verification.findFirst({
          where: { identifier: BOOTSTRAP_TOKEN_IDENTIFIER },
          orderBy: { createdAt: "desc" },
          select: { value: true, expiresAt: true },
        });
        const stillValid = verifyBootstrapTokenDigest(token, current?.value);
        if (!stillValid || !current || current.expiresAt <= clock()) {
          return { kind: "invalid_token" };
        }
        if (
          state.completedAt != null ||
          (await adoptExistingUsers(tx, currentPolicy()))?.completedAt != null
        ) {
          await deleteBootstrapTokens(tx);
          await deleteSetupLinks(tx);
          bootstrapDone = true;
          return { kind: "invalid_token" };
        }
        if (normalizedAdminEmail && normalizedEmail !== normalizedAdminEmail) {
          return { kind: "email_not_allowed" };
        }
        if (await tx.user.findUnique({ where: { email: normalizedEmail }, select: { id: true } })) {
          return { kind: "email_taken" };
        }
        const user = await tx.user.create({
          data: {
            email: normalizedEmail,
            name: trimmedName,
            emailVerified: true,
            role: FIRST_USER_ROLE,
            locale: resolvedLocale,
          },
          select: { id: true },
        });
        // Forced 2FA covers admins: the grace starts at createdAt, as for any
        // user the policy covers at creation (packages/auth/src/ban.ts).
        await recordTwoFactorGraceStartAtCreation(
          (sql, params) => tx.$executeRawUnsafe(sql, ...params),
          user.id,
        );
        await tx.account.create({
          data: {
            userId: user.id,
            providerId: CREDENTIAL_PROVIDER_ID,
            accountId: user.id,
            password: passwordHash,
          },
          select: { id: true },
        });
        await tx.bootstrapState.update({
          where: { id: BOOTSTRAP_STATE_ID },
          data: { completedAt: clock(), userId: user.id },
        });
        await deleteBootstrapTokens(tx);
        await deleteSetupLinks(tx);
        bootstrapDone = true;
        return { kind: "claimed", userId: user.id };
      }),
    );
    if (bootstrapDone) stopBootstrapNoticeReminder();
    return result;
  } catch (err) {
    if (isUniqueViolation(err)) return { kind: "email_taken" };
    throw err;
  }
}

/**
 * Lock the bootstrap singleton and decide whether a first admin with `email`
 * may still be created. Returns the canonical address, or the refusal.
 */
async function lockAndDecide(tx: Tx, email: string): Promise<Decision> {
  return decideLocked(tx, await lockBootstrapState(tx), email);
}

type Decision =
  | { kind: "bootstrap_complete" | "email_not_allowed" }
  | { kind: "open"; email: string };

/** The decision itself; `state` must come from `lockBootstrapState(tx)`. */
async function decideLocked(
  tx: Tx,
  state: Awaited<ReturnType<typeof lockBootstrapState>>,
  email: string,
): Promise<Decision> {
  if (state.completedAt != null) return { kind: "bootstrap_complete" };
  const policy = currentPolicy();
  // Users without a completed singleton (restored database): adopt them and
  // stop, exactly as the Better-Auth adapter does.
  if ((await adoptExistingUsers(tx, policy))?.completedAt != null) {
    return { kind: "bootstrap_complete" };
  }
  const decision = decideUserCreate({
    bootstrapComplete: false,
    policy,
    creationMode: undefined,
    email,
  });
  if (
    decision.action === "reject" ||
    decision.role !== FIRST_USER_ROLE ||
    !decision.completeBootstrap
  ) {
    return { kind: "email_not_allowed" };
  }
  return { kind: "open", email: decision.canonicalEmail ?? email };
}

/**
 * Hand out a one-time setup link for `email` (already trimmed, lowercased and
 * validated by the caller), replacing any earlier link. Writes no user.
 */
export async function issueSetupLink(
  email: string,
  { ttlSeconds, now = new Date() }: { ttlSeconds: number; now?: Date },
): Promise<SetupLinkResult> {
  const expiresAt = new Date(now.getTime() + ttlSeconds * 1000);
  // 32 random bytes, URL-safe: the token rides in a URL.
  const token = randomBytes(32).toString("base64url");
  const outcome = await withLockSlot(() =>
    prisma.$transaction(async (tx) => {
      const decided = await lockAndDecide(tx, email);
      if (decided.kind !== "open") return decided;
      await deleteSetupLinks(tx);
      await tx.verification.create({
        data: { identifier: setupTokenIdentifier(token), value: decided.email, expiresAt },
        select: { id: true },
      });
      return decided;
    }),
  );
  if (outcome.kind === "bootstrap_complete") stopBootstrapNoticeReminder();
  if (outcome.kind !== "open") return outcome;
  return { kind: "ready", url: setupLinkUrl(token), expiresAt, email: outcome.email };
}

/**
 * Spend a setup link: create the first admin (email verified) with its
 * password and complete bootstrap. Refused (`invalid_token`) for an unknown,
 * expired or replaced link, once bootstrap is complete, and when the policy no
 * longer admits the address.
 *
 * The password is checked against Better-Auth's length policy and hashed with
 * Better-Auth's own hasher, then written as the credential account Better-Auth
 * itself would create (`accountId` = user id), so sign-in, password change and
 * forgot-password work on it as on any other account. The token is looked up
 * before hashing, so a caller without a live link cannot make the server hash
 * anything. Expiry is re-checked with a fresh clock once the locks are held.
 */
export async function claimSetupLink({
  token,
  newPassword,
  clock = () => new Date(),
}: {
  token: string;
  newPassword: string;
  clock?: () => Date;
}): Promise<ClaimSetupLinkResult> {
  const identifier = setupTokenIdentifier(token);
  const live = await prisma.verification.findFirst({
    where: { identifier, expiresAt: { gt: clock() } },
    select: { id: true },
  });
  if (!live) return { kind: "invalid_token" };

  const authContext = await auth.$context;
  const { minPasswordLength, maxPasswordLength } = authContext.password.config;
  if (newPassword.length < minPasswordLength) return { kind: "password_too_short" };
  if (newPassword.length > maxPasswordLength) return { kind: "password_too_long" };
  // Hashed before the transaction: the slow step never holds a lock.
  const passwordHash = await authContext.password.hash(newPassword);

  try {
    let bootstrapDone = false;
    const result = await withLockSlot(() =>
      prisma.$transaction(async (tx): Promise<ClaimSetupLinkResult> => {
        // Same order as every identity write: authority lock, then the singleton.
        await lockIdentityAuthority(tx);
        // The link is read only once the singleton is locked: an issue that
        // replaced it holds that lock until it commits, so a replaced link is
        // never seen as live here.
        const state = await lockBootstrapState(tx);
        const link = await tx.verification.findFirst({
          where: { identifier, expiresAt: { gt: clock() } },
          select: { value: true },
        });
        if (!link) return { kind: "invalid_token" };
        const decided = await decideLocked(tx, state, link.value);
        if (decided.kind !== "open") {
          if (decided.kind === "bootstrap_complete") bootstrapDone = true;
          return { kind: "invalid_token" };
        }
        const user = await tx.user.create({
          data: {
            email: decided.email,
            name: bootstrapAdminName(decided.email),
            emailVerified: true,
            role: FIRST_USER_ROLE,
          },
          select: { id: true },
        });
        // Forced 2FA covers admins: the grace starts at createdAt, as for any
        // user the policy covers at creation (packages/auth/src/ban.ts).
        await recordTwoFactorGraceStartAtCreation(
          (sql, params) => tx.$executeRawUnsafe(sql, ...params),
          user.id,
        );
        await tx.account.create({
          data: {
            userId: user.id,
            providerId: CREDENTIAL_PROVIDER_ID,
            accountId: user.id,
            password: passwordHash,
          },
          select: { id: true },
        });
        await tx.bootstrapState.update({
          where: { id: BOOTSTRAP_STATE_ID },
          data: { completedAt: clock(), userId: user.id },
        });
        await deleteSetupLinks(tx);
        await deleteBootstrapTokens(tx);
        bootstrapDone = true;
        return { kind: "claimed", userId: user.id };
      }),
    );
    if (bootstrapDone) stopBootstrapNoticeReminder();
    return result;
  } catch (err) {
    // Defense in depth: a user insert that bypassed the bootstrap lock took
    // the address after the checks above. Roll back, never promote.
    if (isUniqueViolation(err)) return { kind: "invalid_token" };
    throw err;
  }
}

function isUniqueViolation(err: unknown): boolean {
  return (
    typeof err === "object" &&
    err !== null &&
    "code" in err &&
    (err.code === "P2002" || err.code === "23505")
  );
}
