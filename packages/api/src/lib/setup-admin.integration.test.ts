import { createHash } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  type KbPostgresDatabase,
  openKbPostgresClusterFromEnv,
} from "../../../test-utils/src/kb/index.js";

const envState = vi.hoisted(() => ({
  NODE_ENV: "production",
  ADMIN_EMAIL: undefined as string | undefined,
  SIGNUP_ENABLED: false,
  BETTER_AUTH_URL: "https://kb.example.test",
  CORS_ORIGIN: undefined as string | undefined,
}));
const dbHolder = vi.hoisted(() => ({ client: undefined as object | undefined }));
const hashPassword = vi.hoisted(() => vi.fn(async (pw: string) => `pw1:test:${pw}`));

vi.mock("@knowledge-base/env/shared", () => ({
  env: { DATABASE_POOL_MAX: 10 },
}));
vi.mock("@knowledge-base/env/server", () => ({
  env: envState,
  get ADMIN_EMAIL() {
    return envState.ADMIN_EMAIL;
  },
  get SIGNUP_ENABLED() {
    return envState.SIGNUP_ENABLED;
  },
  SSO_ENABLED: false,
  FORCE_SSO: false,
}));
vi.mock("@knowledge-base/db", () => ({
  default: new Proxy(
    {},
    {
      get: (_target, prop) => {
        if (prop === "then") return undefined;
        if (!dbHolder.client) throw new Error("no fixture client");
        return Reflect.get(dbHolder.client, prop);
      },
    },
  ),
}));
vi.mock("@knowledge-base/auth", () => ({
  auth: {
    $context: Promise.resolve({
      password: {
        hash: hashPassword,
        config: { minPasswordLength: 12, maxPasswordLength: 128 },
      },
    }),
  },
}));

const { BOOTSTRAP_STATE_ID, createBootstrapDatabaseAdapter, FIRST_USER_ROLE } = await import(
  "@knowledge-base/auth/bootstrap"
);
const {
  BOOTSTRAP_TOKEN_IDENTIFIER,
  claimBootstrapAdmin,
  claimSetupLink,
  hasActiveBootstrapToken,
  issueBootstrapTokenIfNeeded,
  issueSetupLink,
  SETUP_TOKEN_PREFIX,
} = await import("./setup-admin");

const cluster = await openKbPostgresClusterFromEnv();
let db: KbPostgresDatabase;
let prisma: ReturnType<KbPostgresDatabase["createPrismaClient"]>;

beforeAll(async () => {
  db = await cluster.createDatabase();
  db.applyPrismaSchema();
  prisma = db.createPrismaClient("runtime");
  dbHolder.client = prisma;
});

beforeEach(async () => {
  vi.clearAllMocks();
  envState.NODE_ENV = "production";
  envState.ADMIN_EMAIL = undefined;
  envState.SIGNUP_ENABLED = false;
  await prisma.account.deleteMany({ where: { providerId: "credential" } });
  await prisma.user.deleteMany({ where: { email: { endsWith: "@example.test" } } });
  await prisma.bootstrapState.deleteMany({ where: { id: BOOTSTRAP_STATE_ID } });
  await prisma.verification.deleteMany({
    where: {
      OR: [
        { identifier: BOOTSTRAP_TOKEN_IDENTIFIER },
        { identifier: { startsWith: SETUP_TOKEN_PREFIX } },
      ],
    },
  });
});

afterAll(async () => {
  await prisma?.$disconnect();
  await db?.close();
  await cluster.close();
});

describe("boot-log [bootstrap] token against disposable Postgres", () => {
  it("stores only the SHA-256 hex digest, replaces on restart, and handles concurrent claims + replay + post-admin silence", async () => {
    const events1: Array<{ event: string; token?: string }> = [];
    const issued1 = await issueBootstrapTokenIfNeeded({ log: (e) => events1.push(e) });
    expect(issued1.kind).toBe("issued");
    const token1 = events1[0]?.token ?? "";
    expect(token1).toMatch(/^[A-Za-z0-9_-]{43}$/);

    // Restart replaces the token and invalidates the previous one.
    const events2: Array<{ event: string; token?: string }> = [];
    const issued2 = await issueBootstrapTokenIfNeeded({ log: (e) => events2.push(e) });
    expect(issued2.kind).toBe("issued");
    const token2 = events2[0]?.token ?? "";
    expect(token2).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(token2).not.toBe(token1);

    const row = await prisma.verification.findFirst({
      where: { identifier: BOOTSTRAP_TOKEN_IDENTIFIER },
      select: { value: true },
    });
    expect(row?.value).toBe(createHash("sha256").update(token2, "utf8").digest("hex"));
    expect(row?.value).not.toContain(token2);
    expect(await hasActiveBootstrapToken()).toBe(true);

    // Wrong/replaced token fails before password hashing.
    expect(
      await claimBootstrapAdmin({
        token: token1,
        name: "Wrong",
        email: "wrong@example.test",
        password: "correct-horse-battery",
      }),
    ).toEqual({ kind: "invalid_token" });
    expect(hashPassword).not.toHaveBeenCalled();

    // Seed a SETUP_KEY link too so we prove both are purged on claim.
    await prisma.verification.create({
      data: {
        identifier: `${SETUP_TOKEN_PREFIX}old-link`,
        value: "owner@example.test",
        expiresAt: new Date(Date.now() + 60_000),
      },
    });

    // Two concurrent claims serialize: strictly one succeeds.
    const results = await Promise.all([
      claimBootstrapAdmin({
        token: token2,
        name: "First Admin",
        email: "first@example.test",
        password: "correct-horse-battery",
        locale: "es-MX",
      }),
      claimBootstrapAdmin({
        token: token2,
        name: "Second Admin",
        email: "second@example.test",
        password: "correct-horse-battery",
      }),
    ]);
    const claimed = results.filter((r) => r.kind === "claimed");
    const rejected = results.filter((r) => r.kind === "invalid_token");
    expect(claimed).toHaveLength(1);
    expect(rejected).toHaveLength(1);

    const users = await prisma.user.findMany({
      select: {
        id: true,
        email: true,
        role: true,
        emailVerified: true,
        twoFactorGraceStartedAt: true,
      },
    });
    expect(users).toHaveLength(1);
    expect(users[0]?.role).toBe(FIRST_USER_ROLE);
    expect(users[0]?.emailVerified).toBe(true);
    expect(users[0]?.twoFactorGraceStartedAt).toBeInstanceOf(Date);

    const state = await prisma.bootstrapState.findUnique({ where: { id: BOOTSTRAP_STATE_ID } });
    expect(state?.completedAt).toBeInstanceOf(Date);
    expect(state?.userId).toBe(users[0]?.id);
    expect(await hasActiveBootstrapToken()).toBe(false);
    expect(
      await prisma.verification.count({
        where: {
          OR: [
            { identifier: BOOTSTRAP_TOKEN_IDENTIFIER },
            { identifier: { startsWith: SETUP_TOKEN_PREFIX } },
          ],
        },
      }),
    ).toBe(0);

    // Replay is refused.
    expect(
      await claimBootstrapAdmin({
        token: token2,
        name: "Replay",
        email: "replay@example.test",
        password: "correct-horse-battery",
      }),
    ).toEqual({ kind: "invalid_token" });

    // Post-admin boot stays silent.
    const rebootEvents: unknown[] = [];
    expect(await issueBootstrapTokenIfNeeded({ log: (e) => rebootEvents.push(e) })).toEqual({
      kind: "admin_exists",
    });
    expect(rebootEvents).toEqual([]);
  });

  it("enforces ADMIN_EMAIL without burning the token on mismatch, then succeeds with the configured email", async () => {
    envState.ADMIN_EMAIL = "owner@example.test";
    const events: Array<{ event: string; token?: string }> = [];
    await issueBootstrapTokenIfNeeded({ log: (e) => events.push(e) });
    const token = events[0]?.token ?? "";

    expect(
      await claimBootstrapAdmin({
        token,
        name: "Other",
        email: "other@example.test",
        password: "correct-horse-battery",
        adminEmail: envState.ADMIN_EMAIL,
      }),
    ).toEqual({ kind: "email_not_allowed" });
    expect(await hasActiveBootstrapToken()).toBe(true);

    const ok = await claimBootstrapAdmin({
      token,
      name: "Owner",
      email: "Owner@Example.TEST",
      password: "correct-horse-battery",
      adminEmail: envState.ADMIN_EMAIL,
    });
    expect(ok.kind).toBe("claimed");
    expect(await hasActiveBootstrapToken()).toBe(false);
  });

  it("serializes claimBootstrapAdmin against a racing Better-Auth create with distinct emails", async () => {
    // Use test mode with ADMIN_EMAIL unset so both distinct addresses are
    // policy-admissible first-admin candidates (unique email constraint cannot
    // mask a missing BootstrapState lock).
    envState.NODE_ENV = "test";
    envState.ADMIN_EMAIL = undefined;
    envState.SIGNUP_ENABLED = false;
    const events: Array<{ event: string; token?: string }> = [];
    await issueBootstrapTokenIfNeeded({ log: (e) => events.push(e) });
    const token = events[0]?.token ?? "";
    // Also seed a SETUP_KEY link to verify both token families are purged by whichever path wins.
    await prisma.verification.create({
      data: {
        identifier: `${SETUP_TOKEN_PREFIX}race-link`,
        value: "setup-race@example.test",
        expiresAt: new Date(Date.now() + 60_000),
      },
    });
    // Register `role` on the Better Auth user schema so `prismaAdapter` does
    // not strip `role: "admin"` when `adapter.create` wins the race.
    const adapter = createBootstrapDatabaseAdapter(prisma)({
      user: { additionalFields: { role: { type: "string", required: false } } },
    } as never);

    const [bootResult, baResult] = await Promise.allSettled([
      claimBootstrapAdmin({
        token,
        name: "Boot Admin",
        email: "boot-admin@example.test",
        password: "correct-horse-battery",
      }),
      adapter.create({
        model: "user",
        data: {
          name: "BA Admin",
          email: "ba-admin@example.test",
          emailVerified: false,
        },
      }),
    ]);

    const bootWon = bootResult.status === "fulfilled" && bootResult.value.kind === "claimed";
    const baWon = baResult.status === "fulfilled";
    expect(Number(bootWon) + Number(baWon)).toBe(1);
    const users = await prisma.user.findMany({ select: { email: true, role: true }, take: 10 });
    expect(users).toHaveLength(1);
    expect(users[0]?.role).toBe(FIRST_USER_ROLE);
    const state = await prisma.bootstrapState.findUnique({ where: { id: BOOTSTRAP_STATE_ID } });
    expect(state?.completedAt).toBeInstanceOf(Date);
    expect(await hasActiveBootstrapToken()).toBe(false);
    expect(
      await prisma.verification.count({
        where: {
          OR: [
            { identifier: BOOTSTRAP_TOKEN_IDENTIFIER },
            { identifier: { startsWith: SETUP_TOKEN_PREFIX } },
          ],
        },
      }),
    ).toBe(0);
  });

  it("serializes claimBootstrapAdmin against a racing claimSetupLink with distinct emails", async () => {
    envState.NODE_ENV = "test";
    envState.ADMIN_EMAIL = undefined;
    envState.SIGNUP_ENABLED = false;
    const events: Array<{ event: string; token?: string }> = [];
    await issueBootstrapTokenIfNeeded({ log: (e) => events.push(e) });
    const bootToken = events[0]?.token ?? "";
    const issuedLink = await issueSetupLink("setup-admin@example.test", { ttlSeconds: 3600 });
    expect(issuedLink.kind).toBe("ready");
    if (issuedLink.kind !== "ready") throw new Error("expected ready setup link");
    const setupToken = new URL(issuedLink.url).searchParams.get("token") ?? "";
    expect(setupToken.length).toBeGreaterThan(20);

    const [bootResult, setupResult] = await Promise.all([
      claimBootstrapAdmin({
        token: bootToken,
        name: "Boot Admin",
        email: "boot-race@example.test",
        password: "correct-horse-battery",
      }),
      claimSetupLink({
        token: setupToken,
        newPassword: "correct-horse-battery",
      }),
    ]);

    const bootWon = bootResult.kind === "claimed";
    const setupWon = setupResult.kind === "claimed";
    expect(Number(bootWon) + Number(setupWon)).toBe(1);
    const users = await prisma.user.findMany({ select: { email: true, role: true }, take: 10 });
    expect(users).toHaveLength(1);
    expect(users[0]?.role).toBe(FIRST_USER_ROLE);
    const state = await prisma.bootstrapState.findUnique({ where: { id: BOOTSTRAP_STATE_ID } });
    expect(state?.completedAt).toBeInstanceOf(Date);
    expect(await hasActiveBootstrapToken()).toBe(false);
    expect(
      await prisma.verification.count({
        where: {
          OR: [
            { identifier: BOOTSTRAP_TOKEN_IDENTIFIER },
            { identifier: { startsWith: SETUP_TOKEN_PREFIX } },
          ],
        },
      }),
    ).toBe(0);
  });
});
