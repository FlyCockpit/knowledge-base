import { lockIdentityAuthority } from "@knowledge-base/db/authority-lock";
import { withLockSlot } from "@knowledge-base/db/lock-slots";
import { logInternalError } from "@knowledge-base/env/log";
import { ADMIN_EMAIL, env, SIGNUP_ENABLED } from "@knowledge-base/env/server";
import type { BetterAuthOptions } from "better-auth";
import { BASE_ERROR_CODES } from "better-auth";
import { prismaAdapter } from "better-auth/adapters/prisma";
import { APIError, createAuthMiddleware, getSessionFromCtx } from "better-auth/api";
import {
  assertOrdinaryAccountDeletionAllowed,
  getAccountRemovalExecutor,
  runWithAllowedAccountDeletion,
} from "./account-deletion-policy.js";
import {
  isPermanentBanWrite,
  recordTwoFactorGraceStartAtCreation,
  recordTwoFactorGraceStartForRoleChange,
  revokeUserMcpGrants,
  settleOutgoingTwoFactorMcpGrants,
  withOutgoingTwoFactorMcpSettlement,
} from "./ban.js";
import { canonicalizeEmail } from "./email.js";
import {
  admitResetSpend,
  CREDENTIAL_PROVIDER_ID,
  deleteResetLinks,
  lockCredentialSetup,
  RESET_PASSWORD_IDENTIFIER_PREFIX,
  type ResetSpendTx,
} from "./reset-link-rules.js";
import { isAdminRole, isImpersonatedSession } from "./roles.js";
import { getAdminMutationActor, readLiveAdminPolicy } from "./session-authority.js";
import type { PendingInviteActivationTx } from "./sso-invite-activation.js";
import { sanitizeUserCreateData, sanitizeUserUpdateData } from "./user-columns.js";
import {
  BOOTSTRAP_TOKEN_IDENTIFIER,
  getAllowedUserCreationMode,
  SETUP_TOKEN_PREFIX,
  SIGNUP_DISABLED_MESSAGE,
  type UserCreationMode,
} from "./user-creation-policy.js";

/** Library endpoints must also reject previously issued impersonated sessions.
 * Session resolution here calls the library's internal endpoint, not this hook.
 * Sign-out remains available solely to discard the unusable legacy session.
 */
export const rejectImpersonatedSession = createAuthMiddleware(async (ctx) => {
  if (ctx.path === "/sign-out") return;
  const session = await getSessionFromCtx(ctx);
  if (isImpersonatedSession(session)) throw new APIError("FORBIDDEN");
});

export const BOOTSTRAP_STATE_ID = "singleton";
export const FIRST_USER_ROLE = "admin";
export const DEFAULT_ROLE = "user";

export type BootstrapPolicy = {
  nodeEnv: string;
  adminEmail: string | undefined;
  signupEnabled: boolean;
};

export type BootstrapDecision =
  | { action: "reject"; message: string }
  | {
      action: "create";
      role: string;
      canonicalEmail?: string;
      completeBootstrap: boolean;
    };

export type BootstrapStateSnapshot = {
  completedAt: Date | null;
};

const USER_MODEL_NAMES = new Set(["user", "User"]);

export function isUserModel(model: string): boolean {
  return USER_MODEL_NAMES.has(model);
}

export function preserveRequestedRole(requestedRole: unknown): string {
  if (typeof requestedRole === "string") {
    const trimmed = requestedRole.trim();
    return trimmed.length > 0 ? trimmed : DEFAULT_ROLE;
  }
  if (Array.isArray(requestedRole)) {
    const roles = requestedRole
      .filter((role): role is string => typeof role === "string")
      .map((role) => role.trim())
      .filter((role) => role.length > 0);
    return roles.length > 0 ? roles.join(",") : DEFAULT_ROLE;
  }
  return DEFAULT_ROLE;
}

export function isAdminBootstrapSignupEnabled(input: {
  signupEnabled: boolean;
  bootstrapComplete: boolean;
  nodeEnv: string;
  adminEmail: string | undefined;
}): boolean {
  if (input.signupEnabled || input.bootstrapComplete) return false;
  if (input.nodeEnv === "production") return input.adminEmail !== undefined;
  return true;
}

/**
 * Pure first-user / post-bootstrap create decision. The wrapped adapter
 * evaluates this after locking the singleton so concurrent creates share one
 * outcome: at most one admin, and ADMIN_EMAIL never re-promotes after
 * completion.
 */
export function decideUserCreate(input: {
  bootstrapComplete: boolean;
  policy: BootstrapPolicy;
  creationMode: UserCreationMode | undefined;
  email: unknown;
  requestedRole?: unknown;
}): BootstrapDecision {
  const isInvite = input.creationMode === "admin-invite";
  const email = canonicalizeEmail(input.email);
  const production = input.policy.nodeEnv === "production";

  if (input.bootstrapComplete) {
    if (!input.policy.signupEnabled && !isInvite) {
      return { action: "reject", message: SIGNUP_DISABLED_MESSAGE };
    }
    return {
      action: "create",
      role: isInvite ? preserveRequestedRole(input.requestedRole) : DEFAULT_ROLE,
      completeBootstrap: false,
    };
  }

  if (isInvite) {
    const role = preserveRequestedRole(input.requestedRole);
    return { action: "create", role, completeBootstrap: isAdminRole(role) };
  }

  if (production) {
    if (!email || !input.policy.adminEmail || email !== input.policy.adminEmail) {
      return { action: "reject", message: SIGNUP_DISABLED_MESSAGE };
    }
    return {
      action: "create",
      role: FIRST_USER_ROLE,
      canonicalEmail: input.policy.adminEmail,
      completeBootstrap: true,
    };
  }

  return {
    action: "create",
    role: FIRST_USER_ROLE,
    ...(email && email === input.policy.adminEmail
      ? { canonicalEmail: input.policy.adminEmail }
      : {}),
    completeBootstrap: true,
  };
}

export async function runBootstrappedUserCreate<R extends { id?: unknown }>(input: {
  data: Record<string, unknown>;
  createUser: (data: Record<string, unknown>) => Promise<R>;
  lockState: () => Promise<BootstrapStateSnapshot>;
  adoptExistingUsers?: () => Promise<BootstrapStateSnapshot | null>;
  complete: (userId: string | null, at: Date) => Promise<void>;
  policy: BootstrapPolicy;
  creationMode: UserCreationMode | undefined;
}): Promise<R> {
  const state = await input.lockState();
  let bootstrapComplete = state.completedAt != null;
  if (!bootstrapComplete && input.adoptExistingUsers) {
    const adopted = await input.adoptExistingUsers();
    bootstrapComplete = adopted?.completedAt != null;
  }
  const decision = decideUserCreate({
    bootstrapComplete,
    policy: input.policy,
    creationMode: input.creationMode,
    email: input.data.email,
    requestedRole: input.data.role,
  });
  if (decision.action === "reject") {
    throw new Error(decision.message);
  }
  const created = await input.createUser({
    ...input.data,
    role: decision.role,
    ...(decision.canonicalEmail ? { email: decision.canonicalEmail } : {}),
  });
  if (decision.completeBootstrap) {
    const userId = created.id;
    if (typeof userId !== "string" || userId.length === 0) {
      throw new Error("Bootstrap user create did not return an id");
    }
    await input.complete(userId, new Date());
  }
  return created;
}

type BootstrapUserDelegate = {
  findFirst: (args: {
    where?: { email: string };
    select: { id: true };
  }) => Promise<{ id: string } | null>;
};

type BootstrapStateRead = {
  findUnique: (args: {
    where: { id: string };
    select?: { completedAt: true };
  }) => Promise<{ completedAt: Date | null } | null>;
};

type BootstrapPrismaTx = {
  $queryRaw: (strings: TemplateStringsArray, ...values: unknown[]) => Promise<unknown>;
  $executeRaw: (strings: TemplateStringsArray, ...values: unknown[]) => Promise<unknown>;
  /** Needed only for ban writes, which tombstone MCP grants in the same transaction. */
  $executeRawUnsafe?: (sql: string, ...values: unknown[]) => Promise<unknown>;
  bootstrapState: {
    upsert: (args: {
      where: { id: string };
      create: { id: string };
      update: Record<string, never>;
    }) => Promise<unknown>;
    findUnique: BootstrapStateRead["findUnique"];
    update: (args: {
      where: { id: string };
      data: { completedAt: Date; userId: string | null };
    }) => Promise<unknown>;
  };
  user: BootstrapUserDelegate;
  /** Optional in stripped unit fixtures; always present on real Prisma transactions. */
  verification?: {
    deleteMany: (args: {
      where: { identifier: string | { startsWith: string } };
    }) => Promise<unknown>;
  };
};

type BootstrapPrisma = BootstrapPrismaTx & {
  $transaction: <T>(fn: (tx: BootstrapPrismaTx) => Promise<T>) => Promise<T>;
  knowledgeBase: {
    count(args: { where: { ownerId: string; state: { not: "TOMBSTONED" } } }): Promise<number>;
  };
};

export async function isBootstrapComplete(prisma: {
  bootstrapState: BootstrapStateRead;
  user: BootstrapUserDelegate;
}): Promise<boolean> {
  const row = await prisma.bootstrapState.findUnique({
    where: { id: BOOTSTRAP_STATE_ID },
    select: { completedAt: true },
  });
  if (row?.completedAt != null) return true;
  // A restored or pre-singleton database can have User rows while the
  // singleton is still empty. Treat that as complete so the bootstrap form
  // is not advertised and the next create cannot promote a second admin.
  const existing = await prisma.user.findFirst({ select: { id: true } });
  return existing != null;
}

const bootstrapCompletionListeners = new Set<() => void>();

/**
 * Subscribe to immediate in-process notification when bootstrap completes or
 * adopts pre-existing users (e.g., to clear any unclaimed `[bootstrap]` notice
 * reminder right away rather than waiting for its next tick).
 */
export function registerBootstrapCompletionListener(listener: () => void): () => void {
  bootstrapCompletionListeners.add(listener);
  return () => {
    bootstrapCompletionListeners.delete(listener);
  };
}

export function notifyBootstrapCompleted(): void {
  for (const listener of bootstrapCompletionListeners) {
    try {
      listener();
    } catch {
      // Never let a notification listener disrupt user creation.
    }
  }
}

export async function adoptExistingUsers(
  tx: BootstrapPrismaTx,
  policy: BootstrapPolicy,
): Promise<BootstrapStateSnapshot | null> {
  const existing = await tx.user.findFirst({ select: { id: true } });
  if (!existing) return null;
  let userId: string | null = null;
  if (policy.adminEmail) {
    const configured = await tx.user.findFirst({
      where: { email: policy.adminEmail },
      select: { id: true },
    });
    userId = configured?.id ?? null;
  }
  const completedAt = new Date();
  await tx.bootstrapState.update({
    where: { id: BOOTSTRAP_STATE_ID },
    data: { completedAt, userId },
  });
  if (tx.verification) {
    await tx.verification.deleteMany({
      where: { identifier: BOOTSTRAP_TOKEN_IDENTIFIER },
    });
    await tx.verification.deleteMany({
      where: { identifier: { startsWith: SETUP_TOKEN_PREFIX } },
    });
  }
  return { completedAt };
}

/**
 * Stamp the singleton in its own committed transaction when users already
 * exist. The user-insert transaction may still reject or hit a unique email
 * collision; this write has already committed so completion stays sticky.
 */
export async function persistBootstrapAdoption(prisma: BootstrapPrisma): Promise<void> {
  const adopted = await withLockSlot(() =>
    prisma.$transaction(async (tx) => {
      const state = await lockBootstrapState(tx);
      if (state.completedAt != null) return false;
      return (await adoptExistingUsers(tx, currentPolicy())) != null;
    }),
  );
  if (adopted) notifyBootstrapCompleted();
}

export async function lockBootstrapState(tx: BootstrapPrismaTx): Promise<BootstrapStateSnapshot> {
  // ON CONFLICT so concurrent first-user creates do not abort the transaction
  // on a unique-violation (PostgreSQL cannot continue after that error).
  await tx.$executeRaw`INSERT INTO bootstrap_state (id) VALUES (${BOOTSTRAP_STATE_ID}) ON CONFLICT (id) DO NOTHING`;
  // Parameterized FOR UPDATE so concurrent first-user creates serialize on
  // the singleton row. Prisma findUnique does not take a row lock.
  await tx.$queryRaw`SELECT 1 FROM bootstrap_state WHERE id = ${BOOTSTRAP_STATE_ID} FOR UPDATE`;
  const row = await tx.bootstrapState.findUnique({
    where: { id: BOOTSTRAP_STATE_ID },
    select: { completedAt: true },
  });
  return { completedAt: row?.completedAt ?? null };
}

/** The live bootstrap policy; the SETUP_KEY setup link (packages/api/src/lib/setup-admin.ts) decides with it too. */
export function currentPolicy(): BootstrapPolicy {
  return {
    nodeEnv: env.NODE_ENV,
    adminEmail: ADMIN_EMAIL,
    signupEnabled: SIGNUP_ENABLED,
  };
}

type AdapterCreateArgs = {
  model: string;
  data: Record<string, unknown>;
  select?: string[];
  forceAllowId?: boolean;
};

type AdapterCreate = {
  create: (args: AdapterCreateArgs) => Promise<unknown>;
};

type AdapterDeleteArgs = {
  model: string;
  where: unknown;
};

type AdapterDelete = {
  delete: (args: AdapterDeleteArgs) => Promise<unknown>;
};

type AdapterDeleteManyArgs = {
  model: string;
  where: unknown;
};

type AdapterDeleteMany = {
  deleteMany: (args: AdapterDeleteManyArgs) => Promise<unknown>;
};

type AdapterLike = AdapterCreate &
  AdapterDelete &
  AdapterDeleteMany & {
    options?: { adapterConfig: Record<string, unknown> };
    consumeOne: (args: AdapterDeleteArgs) => Promise<unknown>;
    findOne: (args: AdapterDeleteArgs) => Promise<unknown>;
    findMany: (args: {
      model: string;
      where?: unknown;
      sortBy?: { field: string; direction: "asc" | "desc" };
      limit?: number;
    }) => Promise<unknown[]>;
    update: (args: AdapterUpdateArgs) => Promise<unknown>;
    updateMany: (args: AdapterUpdateArgs) => Promise<unknown>;
    transaction: <R>(callback: (trx: AdapterLike) => Promise<R>) => Promise<R>;
  };

type AdapterUpdateArgs = {
  model: string;
  where: unknown;
  update: Record<string, unknown>;
};

function createPrismaAdapter(client: unknown, options: BetterAuthOptions): AdapterLike {
  return prismaAdapter(client as never, { provider: "postgresql" })(
    options,
  ) as unknown as AdapterLike;
}

async function runUserCreateOnClient(
  args: AdapterCreateArgs,
  tx: BootstrapPrismaTx,
  insertAdapter: AdapterLike,
  adminChecks?: Array<() => void>,
  onBootstrapCompleted?: () => void,
): Promise<{ id?: unknown }> {
  if (getAllowedUserCreationMode() === "admin-invite" && !getAdminMutationActor()) {
    throw new APIError("FORBIDDEN");
  }
  if (getAdminMutationActor()) await lockIdentityAuthority(tx);
  const check = await checkAdminMutation(tx, adminChecks);
  const result = await runBootstrappedUserCreate({
    // Caller-supplied server-owned columns never reach the row (user-columns.ts).
    data: sanitizeUserCreateData(args.data),
    createUser: async (data) => {
      const created = (await insertAdapter.create({ ...args, data })) as { id?: unknown };
      // A user the forced-2FA policy covers at creation starts the grace at
      // createdAt, so a later policy re-activation cannot grant a second one.
      const exec = tx.$executeRawUnsafe?.bind(tx);
      if (exec && typeof created.id === "string") {
        await recordTwoFactorGraceStartAtCreation(
          (sql, params) => exec(sql, ...params),
          created.id,
        );
      }
      return created;
    },
    lockState: () => lockBootstrapState(tx),
    adoptExistingUsers: async () => {
      const adopted = await adoptExistingUsers(tx, currentPolicy());
      if (adopted != null) onBootstrapCompleted?.();
      return adopted;
    },
    complete: async (userId, at) => {
      await tx.bootstrapState.update({
        where: { id: BOOTSTRAP_STATE_ID },
        data: { completedAt: at, userId },
      });
      // Atomically purge any pending boot-log `[bootstrap]` token and `SETUP_KEY`
      // links inside the same `lockBootstrapState(tx)` transaction so a racing
      // claim can never spend them after Better-Auth completes bootstrap.
      if (tx.verification) {
        await tx.verification.deleteMany({
          where: { identifier: BOOTSTRAP_TOKEN_IDENTIFIER },
        });
        await tx.verification.deleteMany({
          where: { identifier: { startsWith: SETUP_TOKEN_PREFIX } },
        });
      }
      onBootstrapCompleted?.();
    },
    policy: currentPolicy(),
    creationMode: getAllowedUserCreationMode(),
  });
  check?.();
  return result;
}

async function checkAdminMutation(tx: BootstrapPrismaTx, checks?: Array<() => void>) {
  const actorId = getAdminMutationActor();
  if (!actorId) return undefined;
  const { check } = await readLiveAdminPolicy(tx, actorId, () => new APIError("FORBIDDEN"));
  checks?.push(check);
  return check;
}

/**
 * Wrap Better Auth's Prisma adapter so singleton selection, first-user insert,
 * and admin role assignment share one database transaction. A pre-create hook
 * plus an unlocked insert cannot provide this atomicity.
 *
 * `create` and `transaction` are both wrapped. OAuth JIT runs
 * `adapter.transaction` and then `create` on the transactional adapter
 * (Better Auth ALS). Wrapping only `create` on the outer object leaves that
 * path unenforced. When already inside a transaction, user create uses the
 * same client rather than opening a nested `$transaction`.
 */
/**
 * User-deletion selector validation: requires an exact single case-sensitive
 * `id` equality predicate so non-exact selectors (`operator: "ne"`,
 * `mode: "insensitive"`, extra guard predicates, or `OR` connectors) never
 * delegate deletion of the wrong account or discard extra guards.
 */
function extractExactUserId(where: unknown): string | undefined {
  if (Array.isArray(where)) {
    if (where.length !== 1) return undefined;
    const entry = where[0] as {
      field?: unknown;
      value?: unknown;
      operator?: unknown;
      mode?: unknown;
      connector?: unknown;
    } | null;
    if (
      !entry ||
      typeof entry !== "object" ||
      entry.field !== "id" ||
      (entry.operator !== undefined && entry.operator !== "eq") ||
      (entry.mode !== undefined && entry.mode !== "sensitive") ||
      (entry.connector !== undefined && entry.connector !== "AND") ||
      typeof entry.value !== "string" ||
      entry.value.length === 0
    ) {
      return undefined;
    }
    return entry.value;
  }
  if (where && typeof where === "object") {
    const keys = Object.keys(where);
    if (keys.length !== 1 || keys[0] !== "id") return undefined;
    const id = (where as { id?: unknown }).id;
    if (typeof id === "string" && id.length > 0) return id;
  }
  return undefined;
}

function extractUserId(where: unknown): string | undefined {
  if (Array.isArray(where)) {
    for (const entry of where) {
      if (!entry || typeof entry !== "object") continue;
      const row = entry as { field?: unknown; value?: unknown };
      if (row.field === "id" && typeof row.value === "string" && row.value.length > 0) {
        return row.value;
      }
    }
    return undefined;
  }
  if (where && typeof where === "object" && !Array.isArray(where)) {
    const id = (where as { id?: unknown }).id;
    if (typeof id === "string" && id.length > 0) return id;
  }
  return undefined;
}

/**
 * Better Auth's `internalAdapter.deleteUser` cascade wipes sessions, then
 * ACCOUNTS, then the user — non-transactionally, with the only hook seam
 * (`user.delete.before`) firing after credentials are already gone. The
 * account-by-userId `deleteMany` is the cascade's irreversible step, and in
 * this configuration it has no other caller, so a removal the policy would
 * block stops here instead of destroying login credentials it cannot
 * restore. The HTTP surface is served by `apps/server/src/admin-remove-user.ts`;
 * this guard is defense in depth for programmatic callers.
 */
function extractAccountCascadeUserId(args: AdapterDeleteManyArgs): string | undefined {
  if (args.model !== "account" || !Array.isArray(args.where)) return undefined;
  for (const entry of args.where) {
    if (!entry || typeof entry !== "object") continue;
    const row = entry as { field?: unknown; value?: unknown };
    if (row.field === "userId" && typeof row.value === "string" && row.value.length > 0) {
      return row.value;
    }
  }
  return undefined;
}

class DeferredUserRemovalError extends Error {
  readonly userId: string;
  constructor(userId: string) {
    super("Deferred user removal");
    this.userId = userId;
  }
}

type TransactionState = {
  written: boolean;
  adminChecks: Array<() => void>;
  authorityLocked: boolean;
  activationUserId?: string;
  admittedResetTokens: Set<string>;
  createdUsers: Set<string>;
  pendingActivations: Set<string>;
  bootstrapCompleted: boolean;
};

function transactionState(): TransactionState {
  return {
    written: false,
    adminChecks: [],
    authorityLocked: false,
    admittedResetTokens: new Set(),
    createdUsers: new Set(),
    pendingActivations: new Set(),
    bootstrapCompleted: false,
  };
}

/** Validate BEFORE checkout/lookup, equally for update and updateMany. Email is immutable. */
function assertActivationSelector(where: unknown): void {
  if (!Array.isArray(where) || where.length !== 1) {
    throw new Error("Activation requires an exact user selector");
  }
  const row = where[0] as {
    field?: unknown;
    value?: unknown;
    operator?: unknown;
    mode?: unknown;
  } | null;
  if (
    !row ||
    (row.field !== "id" && row.field !== "email") ||
    (row.operator !== undefined && row.operator !== "eq") ||
    (row.mode !== undefined && row.mode !== "sensitive") ||
    typeof row.value !== "string" ||
    row.value.length === 0
  ) {
    throw new Error("Activation requires an exact user selector");
  }
}

/** One client; global identity authority substitutes for the template's credential authority. */
async function lockActivation(tx: BootstrapPrismaTx, userId: string, state: TransactionState) {
  if (state.createdUsers.has(userId) || state.activationUserId === userId) return;
  if (state.authorityLocked)
    throw new Error("Activation cannot acquire password/setup after authority");
  const { passwordWriteLockKey } = await import("./password-write-lock.js");
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${passwordWriteLockKey(userId)}))`;
  if (!hasResetSpendDelegates(tx)) throw new Error("activation needs the verification delegate");
  await lockCredentialSetup(tx, userId);
  state.activationUserId = userId;
}

async function sweepPendingActivations(state: TransactionState) {
  if (state.pendingActivations.size === 0) return;
  const { revokeCredentialsAfterPasswordReset } = await import("./credential-revocation.js");
  for (const userId of state.pendingActivations) {
    try {
      await revokeCredentialsAfterPasswordReset(userId);
    } catch (error) {
      logInternalError("auth.library.error", error, { userId, reason: "SECURITY.password_reset" });
      throw error;
    }
  }
}

function bindBootstrapPolicy<T extends AdapterLike>(
  inner: T,
  txClient: BootstrapPrismaTx,
  options: BetterAuthOptions,
  root: BootstrapPrisma,
  startTransaction: (<R>(fn: (tx: BootstrapPrismaTx) => Promise<R>) => Promise<R>) | null,
  outgoingState?: TransactionState,
): T {
  // Better Auth's admin role/ban endpoints and 2FA/email-verification flows
  // all write through these methods, including on its transactional adapter.
  // Hold the shared authority lock until that SAME transaction commits.
  const updateUser = (method: "update" | "updateMany", rawArgs: AdapterUpdateArgs) => {
    if (!isUserModel(rawArgs.model)) return inner[method](rawArgs);
    // Server-owned columns are never written through Better Auth (user-columns.ts).
    const args = { ...rawArgs, update: sanitizeUserUpdateData(rawArgs.update) };
    const verifying = args.update.emailVerified === true;
    if (verifying) assertActivationSelector(args.where);
    const write = async (
      tx: BootstrapPrismaTx,
      writer: AdapterLike,
      state = outgoingState ?? transactionState(),
    ) => {
      let activationId: string | undefined;
      if (verifying) {
        const target = (await writer.findOne({ model: args.model, where: args.where })) as {
          id: string;
        } | null;
        if (target) {
          activationId = target.id;
          await lockActivation(tx, activationId, state);
        }
      }
      await lockIdentityAuthority(tx);
      state.authorityLocked = true;
      const check = await checkAdminMutation(tx, outgoingState?.adminChecks);
      const exec = tx.$executeRawUnsafe?.bind(tx);
      if (!exec) throw new Error("identity write cannot settle MCP lapse");
      // Bulk adapter updates may use filters other than an exact id. Settle all
      // due holders in that case, before the write can hide a lapse.
      const userId = method === "updateMany" ? null : (extractUserId(args.where) ?? null);
      if (outgoingState) outgoingState.written = true;
      const nextRole = args.update.role;
      const result = await withOutgoingTwoFactorMcpSettlement(
        (sql, params) => exec(sql, ...params),
        userId,
        async () => {
          // Better Auth's admin set-role writes here too. A role write that
          // brings the user under forced 2FA starts their grace now.
          if (userId && typeof nextRole === "string") {
            await recordTwoFactorGraceStartForRoleChange(
              (sql, params) => exec(sql, ...params),
              userId,
              nextRole,
            );
          }
          return writer[method](args);
        },
      );
      // Better Auth's admin ban endpoint writes `banned: true` through here.
      // A PERMANENT ban tombstones the user's MCP grants in the same
      // authority-locked transaction; a later unban never reactivates them.
      // A temporary ban only suspends them: admission refuses while
      // the ban holds and re-admits the same credential once it lifts.
      if (isPermanentBanWrite(args.update)) {
        const userId = extractUserId(args.where);
        if (!userId) throw new Error("ban write cannot revoke MCP grants");
        await revokeUserMcpGrants((sql, params) => exec(sql, ...params), userId, "ban");
      }
      if (activationId) {
        if (!hasResetSpendDelegates(tx))
          throw new Error("activation needs the verification delegate");
        await deleteResetLinks(tx, activationId);
      }
      check?.();
      return result;
    };
    return startTransaction
      ? startTransaction((tx) => write(tx, createPrismaAdapter(tx, options)))
      : write(txClient, inner);
  };
  // Sign-out, individual/bulk revocation and admin revocation all reach one
  // of these adapter methods. Serialize deletion with device identity reads
  // through commit, including calls on Better Auth's transactional adapter.
  const deleteSession = (method: "delete" | "deleteMany", args: AdapterDeleteArgs) => {
    const write = async (tx: BootstrapPrismaTx, writer: AdapterLike) => {
      await lockIdentityAuthority(tx);
      if (outgoingState) outgoingState.authorityLocked = true;
      const check = await checkAdminMutation(tx, outgoingState?.adminChecks);
      const result = await writer[method](args);
      check?.();
      return result;
    };
    return startTransaction
      ? startTransaction((tx) => write(tx, createPrismaAdapter(tx, options)))
      : write(txClient, inner);
  };
  // Better Auth spends a password-reset token with `consumeOne` (by id) — and
  // in 1.7.29+, a preceding `deleteMany` clearing older duplicate rows for the
  // same `reset-password:<token>` identifier — as the first writes of the
  // transaction that then sets the password. Whether that spend is allowed, the
  // email verification it proves and the deletion of the user's other links are
  // decided once, before any write, under the per-user setup lock and the
  // authority lock held to commit (reset-link-rules.ts `admitResetSpend`).
  const admitResetRow = async (
    tx: BootstrapPrismaTx,
    row: { identifier?: unknown; value?: unknown } | null,
    state?: TransactionState,
  ) => {
    const identifier = typeof row?.identifier === "string" ? row.identifier : "";
    if (!identifier.startsWith(RESET_PASSWORD_IDENTIFIER_PREFIX)) return;
    // Fails closed: a reset spend is never consumed without the check.
    if (!hasResetSpendDelegates(tx)) {
      throw new Error("reset token consumption needs the Prisma verification delegate");
    }
    const token = identifier.slice(RESET_PASSWORD_IDENTIFIER_PREFIX.length);
    if (state?.admittedResetTokens.has(token)) return;
    if (state?.authorityLocked) {
      throw new Error("Reset cannot acquire setup after authority");
    }
    const admitted = await admitResetSpend(tx, token);
    if (state) {
      state.admittedResetTokens.add(token);
      if (typeof row?.value === "string") {
        state.activationUserId = row.value;
        state.authorityLocked = true;
      }
    }
    if (!admitted) {
      throw APIError.from("BAD_REQUEST", BASE_ERROR_CODES.INVALID_TOKEN);
    }
  };
  const consumeVerification = (args: AdapterDeleteArgs) => {
    const run = async (tx: BootstrapPrismaTx, writer: AdapterLike) => {
      const row = (await writer.findOne({ model: args.model, where: args.where })) as {
        identifier?: unknown;
        value?: unknown;
      } | null;
      await admitResetRow(tx, row, outgoingState);
      return writer.consumeOne(args);
    };
    return startTransaction
      ? startTransaction((tx) => run(tx, createPrismaAdapter(tx, options)))
      : run(txClient, inner);
  };
  const adapter = {
    ...inner,
    // Every wrapper transaction really rolls back, including JIT and reset.
    // BA consults this metadata AFTER failure before flushing queued hooks.
    options: inner.options && {
      ...inner.options,
      adapterConfig: { ...inner.options.adapterConfig, transaction: inner.transaction },
    },
    consumeOne: (args: AdapterDeleteArgs) =>
      isVerificationModel(args.model) ? consumeVerification(args) : inner.consumeOne(args),
    update: (args: AdapterUpdateArgs) => updateUser("update", args),
    updateMany: (args: AdapterUpdateArgs) => updateUser("updateMany", args),
    create: async (args: AdapterCreateArgs) => {
      if (args.model.toLowerCase() === "session" && args.data.impersonatedBy) {
        throw new APIError("FORBIDDEN");
      }
      if (
        args.model.toLowerCase() === "account" &&
        args.data.providerId !== CREDENTIAL_PROVIDER_ID
      ) {
        const userId = args.data.userId;
        if (typeof userId !== "string" || !userId) throw new Error("IdP link requires a user id");
        const write = async (
          tx: BootstrapPrismaTx,
          writer: AdapterLike,
          state: TransactionState,
        ) => {
          // A fresh JIT row is private to this transaction and has no earlier credentials.
          if (state.createdUsers.has(userId)) return writer.create(args);
          await lockActivation(tx, userId, state);
          await lockIdentityAuthority(tx);
          state.authorityLocked = true;
          const { clearPendingInvitePassword } = await import("./sso-invite-activation.js");
          if (!hasActivationDelegates(tx))
            throw new Error("IdP activation needs credential revocation delegates");
          const pending = await clearPendingInvitePassword(tx, userId);
          const result = await writer.create(args);
          if (!hasResetSpendDelegates(tx))
            throw new Error("IdP activation needs the verification delegate");
          await deleteResetLinks(tx, userId);
          if (pending) state.pendingActivations.add(userId);
          return result;
        };
        if (!startTransaction) return write(txClient, inner, outgoingState!);
        const state = transactionState();
        const result = await startTransaction((tx) =>
          write(tx, createPrismaAdapter(tx, options), state),
        );
        // After commit, before Better Auth continues to mint the legitimate SSO session.
        await sweepPendingActivations(state);
        return result;
      }
      if (!isUserModel(args.model)) return inner.create(args);
      if (!startTransaction) {
        if (getAdminMutationActor() && outgoingState) outgoingState.authorityLocked = true;
        const result = await runUserCreateOnClient(
          args,
          txClient,
          inner,
          outgoingState?.adminChecks,
          () => {
            if (outgoingState) outgoingState.bootstrapCompleted = true;
          },
        );
        if (typeof result.id === "string") outgoingState?.createdUsers.add(result.id);
        return result;
      }
      await persistBootstrapAdoption(root);
      let bootstrapCompleted = false;
      const result = await startTransaction((tx) =>
        runUserCreateOnClient(args, tx, createPrismaAdapter(tx, options), undefined, () => {
          bootstrapCompleted = true;
        }),
      );
      if (bootstrapCompleted) notifyBootstrapCompleted();
      return result;
    },
    delete: async (args: AdapterDeleteArgs) => {
      if (args.model === "session" || args.model === "Session")
        return deleteSession("delete", args);
      if (isUserModel(args.model)) {
        const userId = extractExactUserId(args.where);
        if (!userId) throw new Error("User deletion requires an exact user id");
        const executor = getAccountRemovalExecutor();
        if (executor) {
          if (!startTransaction) throw new DeferredUserRemovalError(userId);
          await runWithAllowedAccountDeletion("ordinary", () => executor(userId));
          return { id: userId };
        }
        await assertOrdinaryAccountDeletionAllowed(root, userId);
      }
      return inner.delete(args);
    },
    deleteMany: async (args: AdapterDeleteManyArgs) => {
      if (args.model === "session" || args.model === "Session")
        return deleteSession("deleteMany", args);
      if (isUserModel(args.model)) {
        const userId = extractExactUserId(args.where);
        if (!userId) throw new Error("User deletion requires an exact user id");
        const executor = getAccountRemovalExecutor();
        if (executor) {
          // Better Auth 1.7.29's internalAdapter.deleteUser deletes sessions,
          // accounts, and the user inside one adapter.transaction (which holds
          // lockIdentityAuthority after session deletion). Abort and roll back
          // the raw cascade so the outer transaction wrapper releases the lock
          // and runs the full KB account-removal executor atomically.
          if (!startTransaction) throw new DeferredUserRemovalError(userId);
          await runWithAllowedAccountDeletion("ordinary", () => executor(userId));
          return 1;
        }
        await assertOrdinaryAccountDeletionAllowed(root, userId);
      }
      if (isVerificationModel(args.model) && !startTransaction && Array.isArray(args.where)) {
        const clauses = args.where as Array<{
          field?: unknown;
          value?: unknown;
          operator?: unknown;
          mode?: unknown;
          connector?: unknown;
        }>;
        const hasOr = clauses.some((clause) => clause?.connector === "OR");
        const idClause = hasOr
          ? undefined
          : clauses.find(
              (clause) =>
                clause?.field === "identifier" &&
                (!clause.operator || clause.operator === "eq") &&
                clause.mode !== "insensitive" &&
                typeof clause.value === "string" &&
                clause.value.startsWith(RESET_PASSWORD_IDENTIFIER_PREFIX),
            );
        if (idClause && typeof idClause.value === "string") {
          // Better Auth 1.7.29's consumeVerificationValue runs deleteMany to
          // clear duplicate rows before consumeOne. Admit the reset spend (and
          // take the setup + authority locks) before any write runs in tx.
          const [row] = (await inner.findMany({
            model: args.model,
            where: [{ field: "identifier", value: idClause.value }],
            sortBy: { field: "createdAt", direction: "desc" },
            limit: 1,
          })) as Array<{ identifier?: unknown; value?: unknown }>;
          await admitResetRow(txClient, row ?? null, outgoingState);
        }
      }
      const cascadeUserId = extractAccountCascadeUserId(args);
      if (cascadeUserId) {
        await assertOrdinaryAccountDeletionAllowed(root, cascadeUserId);
      }
      return inner.deleteMany(args);
    },
    transaction: async <R>(callback: (trx: AdapterLike) => Promise<R>): Promise<R> => {
      if (!startTransaction) return callback(adapter);
      await persistBootstrapAdoption(root);
      const outgoingState = transactionState();
      let result: R;
      try {
        result = await startTransaction(async (tx) => {
          const txInner = createPrismaAdapter(tx, options);
          const result = await callback(
            bindBootstrapPolicy(txInner, tx, options, root, null, outgoingState),
          );
          // The shared authority lock is still held by this transaction, not by
          // the bookkeeping flag. Settle after any user callback delay, before
          // its enrollment/role changes and paired tombstones commit together.
          if (outgoingState.written) {
            const exec = tx.$executeRawUnsafe?.bind(tx);
            if (!exec) throw new Error("identity transaction cannot settle MCP lapse");
            await settleOutgoingTwoFactorMcpGrants((sql, params) => exec(sql, ...params));
          }
          for (const check of outgoingState.adminChecks) check();
          return result;
        });
      } catch (error) {
        if (error instanceof DeferredUserRemovalError) {
          const executor = getAccountRemovalExecutor();
          if (!executor) throw error;
          await runWithAllowedAccountDeletion("ordinary", () => executor(error.userId));
          return undefined as R;
        }
        throw error;
      }
      if (outgoingState.bootstrapCompleted) notifyBootstrapCompleted();
      await sweepPendingActivations(outgoingState);
      return result;
    },
  };
  return adapter as T;
}

function isVerificationModel(model: string): boolean {
  return model === "verification" || model === "Verification";
}

function hasResetSpendDelegates(tx: BootstrapPrismaTx): tx is BootstrapPrismaTx & ResetSpendTx {
  return "verification" in tx && "user" in tx;
}

function hasActivationDelegates(
  tx: BootstrapPrismaTx,
): tx is BootstrapPrismaTx & PendingInviteActivationTx {
  return (
    typeof tx.$executeRawUnsafe === "function" &&
    "account" in tx &&
    "deviceCode" in tx &&
    "session" in tx
  );
}

export function createBootstrapDatabaseAdapter(prisma: BootstrapPrisma) {
  return (options: BetterAuthOptions) => {
    const inner = createPrismaAdapter(prisma, options);
    return bindBootstrapPolicy(inner, prisma, options, prisma, (fn) =>
      withLockSlot(() => prisma.$transaction(fn)),
    );
  };
}
