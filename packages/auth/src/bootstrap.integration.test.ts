import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  type KbPostgresDatabase,
  openKbPostgresClusterFromEnv,
} from "../../test-utils/src/kb/index.js";

import {
  BOOTSTRAP_STATE_ID,
  createBootstrapDatabaseAdapter,
  DEFAULT_ROLE,
  FIRST_USER_ROLE,
  lockBootstrapState,
  runBootstrappedUserCreate,
} from "./bootstrap.js";
import { BOOTSTRAP_TOKEN_IDENTIFIER, SETUP_TOKEN_PREFIX } from "./user-creation-policy.js";

const envState = vi.hoisted(() => ({
  NODE_ENV: "test",
  ADMIN_EMAIL: undefined as string | undefined,
  SIGNUP_ENABLED: true,
}));

vi.mock("@knowledge-base/env/server", () => ({
  env: envState,
  get ADMIN_EMAIL() {
    return envState.ADMIN_EMAIL;
  },
  get SIGNUP_ENABLED() {
    return envState.SIGNUP_ENABLED;
  },
}));

const cluster = await openKbPostgresClusterFromEnv();
let db: KbPostgresDatabase;
let prisma: ReturnType<KbPostgresDatabase["createPrismaClient"]>;

beforeAll(async () => {
  db = await cluster.createDatabase();
  db.applyPrismaSchema();
  prisma = db.createPrismaClient("applier");
});

beforeEach(async () => {
  envState.NODE_ENV = "test";
  envState.ADMIN_EMAIL = undefined;
  envState.SIGNUP_ENABLED = true;
  if (!prisma) return;
  await prisma.user.deleteMany({ where: { email: { endsWith: "@example.com" } } });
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

afterEach(() => {
  envState.NODE_ENV = "test";
  envState.ADMIN_EMAIL = undefined;
  envState.SIGNUP_ENABLED = true;
});

afterAll(async () => {
  await prisma?.$disconnect();
  await db?.close();
  await cluster.close();
});

describe("bootstrap against disposable Postgres", () => {
  it("allows exactly one bootstrap admin across two concurrent signups", async () => {
    const signup = (email: string) =>
      prisma.$transaction((tx) =>
        runBootstrappedUserCreate({
          data: { email, name: email },
          createUser: (data) =>
            tx.user.create({
              data: {
                name: String(data.name ?? "User"),
                email: String(data.email),
                emailVerified: false,
                role: String(data.role),
              },
            }),
          lockState: () => lockBootstrapState(tx),
          complete: async (userId, at) => {
            await tx.bootstrapState.update({
              where: { id: BOOTSTRAP_STATE_ID },
              data: { completedAt: at, userId },
            });
          },
          policy: { nodeEnv: "test", adminEmail: undefined, signupEnabled: true },
          creationMode: undefined,
        }),
      );
    const created = await Promise.all([signup("a@example.com"), signup("b@example.com")]);
    expect(created).toHaveLength(2);
    const users = await prisma.user.findMany();
    expect(users).toHaveLength(2);
    expect(users.filter((user) => user.role === FIRST_USER_ROLE)).toHaveLength(1);
    expect(users.filter((user) => user.role === DEFAULT_ROLE)).toHaveLength(1);
    const state = await prisma.bootstrapState.findUnique({ where: { id: BOOTSTRAP_STATE_ID } });
    expect(state?.completedAt).toBeInstanceOf(Date);
    expect(state?.userId).toBe(users.find((user) => user.role === FIRST_USER_ROLE)?.id);
  });

  it("leaves no completed singleton when the first-user transaction aborts", async () => {
    await expect(
      prisma.$transaction(async (tx) => {
        await runBootstrappedUserCreate({
          data: { email: "abort@example.com", name: "Abort" },
          createUser: async (data) => {
            await tx.user.create({
              data: {
                name: String(data.name ?? "Abort"),
                email: String(data.email),
                emailVerified: false,
              },
            });
            throw new Error("abort after insert");
          },
          lockState: () => lockBootstrapState(tx),
          complete: async (userId, at) => {
            await tx.bootstrapState.update({
              where: { id: BOOTSTRAP_STATE_ID },
              data: { completedAt: at, userId },
            });
          },
          policy: { nodeEnv: "test", adminEmail: undefined, signupEnabled: true },
          creationMode: undefined,
        });
      }),
    ).rejects.toThrow("abort after insert");
    expect(await prisma.user.count()).toBe(0);
    const state = await prisma.bootstrapState.findUnique({ where: { id: BOOTSTRAP_STATE_ID } });
    expect(state?.completedAt ?? null).toBeNull();
  });

  it("atomically purges both bootstrap-admin:active and setup-admin:* when Better-Auth completes bootstrap", async () => {
    await prisma.verification.createMany({
      data: [
        {
          identifier: BOOTSTRAP_TOKEN_IDENTIFIER,
          value: "a".repeat(64),
          expiresAt: new Date(Date.now() + 60_000),
        },
        {
          identifier: `${SETUP_TOKEN_PREFIX}hash1`,
          value: "owner@example.com",
          expiresAt: new Date(Date.now() + 60_000),
        },
      ],
    });
    const adapter = createBootstrapDatabaseAdapter(prisma)({} as never);
    await adapter.create({
      model: "user",
      data: {
        name: "Owner",
        email: "owner@example.com",
        emailVerified: true,
      },
    });
    const remaining = await prisma.verification.findMany({
      where: {
        OR: [
          { identifier: BOOTSTRAP_TOKEN_IDENTIFIER },
          { identifier: { startsWith: SETUP_TOKEN_PREFIX } },
        ],
      },
    });
    expect(remaining).toEqual([]);
    const state = await prisma.bootstrapState.findUnique({ where: { id: BOOTSTRAP_STATE_ID } });
    expect(state?.completedAt).toBeInstanceOf(Date);
  });
});
