import { queueAfterTransactionHook, runWithTransaction } from "@better-auth/core/context";
import {
  configureLockSlots,
  releaseSlots,
  tryAcquireSlots,
  withLockSlot,
} from "@knowledge-base/db/lock-slots";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  OWNED_ACTIVE_KB_BLOCK_MESSAGE,
  registerAccountRemovalExecutor,
  resetAccountRemovalExecutorForTests,
} from "./account-deletion-policy";
import {
  adoptExistingUsers,
  BOOTSTRAP_STATE_ID,
  type BootstrapPolicy,
  createBootstrapDatabaseAdapter,
  DEFAULT_ROLE,
  decideUserCreate,
  FIRST_USER_ROLE,
  isAdminBootstrapSignupEnabled,
  isBootstrapComplete,
  isUserModel,
  lockBootstrapState,
  persistBootstrapAdoption,
  preserveRequestedRole,
  registerBootstrapCompletionListener,
  runBootstrappedUserCreate,
} from "./bootstrap";
import { canonicalizeEmail } from "./email";
import { proofIdentifier, proofRow } from "./reset-link-rules";
import { runWithAdminMutationActor } from "./session-authority";
import { runWithAllowedUserCreation, SIGNUP_DISABLED_MESSAGE } from "./user-creation-policy";

configureLockSlots(3);

const envState = vi.hoisted(() => ({
  NODE_ENV: "test",
  ADMIN_EMAIL: undefined as string | undefined,
  SIGNUP_ENABLED: false,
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

const activationSweep = vi.hoisted(() => vi.fn(async (_id: string) => {}));
vi.mock("@knowledge-base/db", () => ({ default: {} }));
vi.mock("./credential-revocation.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./credential-revocation.js")>()),
  revokeCredentialsAfterPasswordReset: activationSweep,
}));

const adapterConfigs = vi.hoisted(() => [] as unknown[]);
vi.mock("better-auth/adapters/prisma", () => ({
  prismaAdapter: (
    client: {
      insertUser: (data: Record<string, unknown>) => Promise<unknown>;
      insertAccount?: (data: Record<string, unknown>) => Promise<unknown>;
      findRow?: (args: { model: string; where: unknown }) => Promise<unknown>;
      findManyRows?: (args: {
        model: string;
        where?: unknown;
        sortBy?: { field: string; direction: "asc" | "desc" };
        limit?: number;
      }) => Promise<unknown[]>;
      consumeRow?: (args: { model: string; where: unknown }) => Promise<unknown>;
      deleteUser?: (args: { model: string; where: unknown }) => Promise<unknown>;
      deleteManyRows?: (args: { model: string; where: unknown }) => Promise<unknown>;
      updateRow?: (args: { model: string; where: unknown; update: unknown }) => Promise<unknown>;
    },
    config: unknown,
  ) => {
    adapterConfigs.push(config);
    return () => {
      const adapter = {
        options: { adapterConfig: { transaction: false } },
        create: async ({ model, data }: { model: string; data: Record<string, unknown> }) => {
          if (model.toLowerCase() === "account" && client.insertAccount)
            return client.insertAccount(data);
          if (model !== "user" && model !== "User") return { id: "other", ...data };
          return client.insertUser(data);
        },
        delete: async (args: { model: string; where: unknown }) =>
          client.deleteUser?.(args) ?? { id: "deleted" },
        deleteMany: async (args: { model: string; where: unknown }) =>
          client.deleteManyRows?.(args) ?? { count: 0 },
        findOne: async (args: { model: string; where: unknown }) => client.findRow?.(args) ?? null,
        findMany: async (args: {
          model: string;
          where?: unknown;
          sortBy?: { field: string; direction: "asc" | "desc" };
          limit?: number;
        }) => {
          if (client.findManyRows) return client.findManyRows(args);
          const row = await client.findRow?.({ model: args.model, where: args.where });
          return row ? [row] : [];
        },
        consumeOne: async (args: { model: string; where: unknown }) =>
          client.consumeRow?.(args) ?? null,
        update: async (args: { model: string; where: unknown; update: unknown }) =>
          client.updateRow?.(args) ?? {},
        updateMany: async (args: { model: string; where: unknown; update: unknown }) =>
          client.updateRow?.(args) ?? { count: 0 },
        transaction: async (callback: (trx: unknown) => Promise<unknown>) => callback(adapter),
      };
      return adapter;
    };
  },
}));

const MATCH = "owner@example.com";
const OTHER = "other@example.com";

const prodConfigured: BootstrapPolicy = {
  nodeEnv: "production",
  adminEmail: MATCH,
  signupEnabled: false,
};
const prodUnconfigured: BootstrapPolicy = {
  nodeEnv: "production",
  adminEmail: undefined,
  signupEnabled: false,
};
const devUnconfigured: BootstrapPolicy = {
  nodeEnv: "development",
  adminEmail: undefined,
  signupEnabled: false,
};
const devConfigured: BootstrapPolicy = {
  nodeEnv: "development",
  adminEmail: MATCH,
  signupEnabled: false,
};

function decide(overrides: {
  bootstrapComplete: boolean;
  policy: BootstrapPolicy;
  email?: string;
  creationMode?: "admin-bootstrap" | "admin-invite";
  requestedRole?: unknown;
  signupEnabled?: boolean;
}) {
  const signupEnabled = overrides.signupEnabled ?? overrides.policy.signupEnabled;
  return decideUserCreate({
    bootstrapComplete: overrides.bootstrapComplete,
    policy: { ...overrides.policy, signupEnabled },
    creationMode: overrides.creationMode,
    email: overrides.email,
    requestedRole: overrides.requestedRole,
  });
}

describe("canonicalizeEmail / role helpers", () => {
  it("trims and lowercases emails", () => {
    expect(canonicalizeEmail("  Owner@Example.COM  ")).toBe(MATCH);
    expect(canonicalizeEmail("")).toBeUndefined();
    expect(canonicalizeEmail(1)).toBeUndefined();
  });

  it("preserves invite roles and defaults empty values", () => {
    expect(preserveRequestedRole("admin")).toBe("admin");
    expect(preserveRequestedRole(["admin", "user"])).toBe("admin,user");
    expect(preserveRequestedRole("")).toBe(DEFAULT_ROLE);
    expect(preserveRequestedRole(undefined)).toBe(DEFAULT_ROLE);
  });

  it("recognizes Better Auth user model names", () => {
    expect(isUserModel("user")).toBe(true);
    expect(isUserModel("session")).toBe(false);
  });
});

describe("decideUserCreate matrix", () => {
  const envs = [
    { name: "production", configured: prodConfigured, unconfigured: prodUnconfigured },
    { name: "development", configured: devConfigured, unconfigured: devUnconfigured },
    {
      name: "test",
      configured: { ...devConfigured, nodeEnv: "test" },
      unconfigured: { ...devUnconfigured, nodeEnv: "test" },
    },
  ] as const;

  for (const node of envs) {
    for (const configured of [true, false]) {
      for (const signupEnabled of [true, false]) {
        for (const bootstrapComplete of [true, false]) {
          const policy = configured ? node.configured : node.unconfigured;
          const production = node.name === "production";
          const label = `${configured ? "configured" : "unconfigured"} × ${node.name} × signup ${signupEnabled ? "on" : "off"} × bootstrap ${bootstrapComplete ? "complete" : "incomplete"}`;

          it(`${label}: matching identity`, () => {
            const result = decide({
              bootstrapComplete,
              policy,
              email: MATCH,
              signupEnabled,
            });
            if (bootstrapComplete) {
              if (!signupEnabled) {
                expect(result).toEqual({ action: "reject", message: SIGNUP_DISABLED_MESSAGE });
              } else {
                expect(result).toEqual({
                  action: "create",
                  role: DEFAULT_ROLE,
                  completeBootstrap: false,
                });
              }
              return;
            }
            if (production && !configured) {
              expect(result).toEqual({ action: "reject", message: SIGNUP_DISABLED_MESSAGE });
              return;
            }
            if (production && configured) {
              expect(result).toEqual({
                action: "create",
                role: FIRST_USER_ROLE,
                canonicalEmail: MATCH,
                completeBootstrap: true,
              });
              return;
            }
            expect(result.action).toBe("create");
            if (result.action === "create") {
              expect(result.role).toBe(FIRST_USER_ROLE);
              expect(result.completeBootstrap).toBe(true);
            }
          });

          it(`${label}: other identity`, () => {
            const result = decide({
              bootstrapComplete,
              policy,
              email: OTHER,
              signupEnabled,
            });
            if (bootstrapComplete) {
              if (!signupEnabled) {
                expect(result).toEqual({ action: "reject", message: SIGNUP_DISABLED_MESSAGE });
              } else {
                expect(result).toEqual({
                  action: "create",
                  role: DEFAULT_ROLE,
                  completeBootstrap: false,
                });
              }
              return;
            }
            if (production) {
              expect(result).toEqual({ action: "reject", message: SIGNUP_DISABLED_MESSAGE });
              return;
            }
            expect(result).toEqual({
              action: "create",
              role: FIRST_USER_ROLE,
              completeBootstrap: true,
            });
          });
        }
      }
    }
  }

  it("configured identity after demotion never gains admin", () => {
    for (const policy of [prodConfigured, devConfigured, { ...devConfigured, nodeEnv: "test" }]) {
      for (const signupEnabled of [true, false]) {
        const result = decide({
          bootstrapComplete: true,
          policy,
          email: MATCH,
          signupEnabled,
        });
        if (!signupEnabled) {
          expect(result.action).toBe("reject");
        } else if (result.action === "create") {
          expect(result.role).toBe(DEFAULT_ROLE);
          expect(result.completeBootstrap).toBe(false);
        }
      }
    }
  });

  it("admin invite is allowed when signup is disabled after bootstrap", () => {
    const result = decide({
      bootstrapComplete: true,
      policy: prodConfigured,
      email: OTHER,
      creationMode: "admin-invite",
      requestedRole: "user",
      signupEnabled: false,
    });
    expect(result).toEqual({
      action: "create",
      role: "user",
      completeBootstrap: false,
    });
  });

  it("production requires the configured identity even when signup is enabled", () => {
    const result = decide({
      bootstrapComplete: false,
      policy: prodConfigured,
      email: OTHER,
      signupEnabled: true,
    });
    expect(result).toEqual({ action: "reject", message: SIGNUP_DISABLED_MESSAGE });
  });
});

describe("isAdminBootstrapSignupEnabled", () => {
  it("shows the signup form only while bootstrap is open and identity is admissible", () => {
    expect(
      isAdminBootstrapSignupEnabled({
        signupEnabled: false,
        bootstrapComplete: false,
        nodeEnv: "production",
        adminEmail: MATCH,
      }),
    ).toBe(true);
    expect(
      isAdminBootstrapSignupEnabled({
        signupEnabled: false,
        bootstrapComplete: false,
        nodeEnv: "production",
        adminEmail: undefined,
      }),
    ).toBe(false);
    expect(
      isAdminBootstrapSignupEnabled({
        signupEnabled: false,
        bootstrapComplete: false,
        nodeEnv: "development",
        adminEmail: undefined,
      }),
    ).toBe(true);
    expect(
      isAdminBootstrapSignupEnabled({
        signupEnabled: true,
        bootstrapComplete: false,
        nodeEnv: "production",
        adminEmail: MATCH,
      }),
    ).toBe(false);
    expect(
      isAdminBootstrapSignupEnabled({
        signupEnabled: false,
        bootstrapComplete: true,
        nodeEnv: "development",
        adminEmail: MATCH,
      }),
    ).toBe(false);
  });
});

type MemoryUser = { id: string; email?: unknown; role?: unknown };

function createMemoryBootstrapFixture(options?: {
  failNextInsert?: boolean;
  users?: MemoryUser[];
  completedAt?: Date | null;
  userId?: string | null;
  policy?: BootstrapPolicy;
}) {
  let state = {
    completedAt: options?.completedAt ?? null,
    userId: options?.userId ?? null,
  };
  const users: MemoryUser[] = [...(options?.users ?? [])];
  let chain = Promise.resolve();
  let failNextInsert = options?.failNextInsert ?? false;
  const policy = options?.policy ?? {
    nodeEnv: "development",
    adminEmail: undefined,
    signupEnabled: true,
  };

  const runTransaction = <T>(fn: () => Promise<T>): Promise<T> => {
    const run = async () => {
      const snapshot = {
        state: { ...state },
        users: users.map((user) => ({ ...user })),
      };
      try {
        return await fn();
      } catch (error) {
        state = snapshot.state;
        users.splice(0, users.length, ...snapshot.users);
        throw error;
      }
    };
    const next = chain.then(run, run);
    chain = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  };

  return {
    users,
    state: () => state,
    setFailNextInsert(value: boolean) {
      failNextInsert = value;
    },
    create: (data: Record<string, unknown>) =>
      runTransaction(async () =>
        runBootstrappedUserCreate({
          data,
          createUser: async (payload) => {
            if (failNextInsert) {
              failNextInsert = false;
              throw new Error("insert failed");
            }
            const user: MemoryUser = {
              id: `user_${users.length + 1}`,
              email: payload.email,
              role: payload.role,
            };
            users.push(user);
            return user;
          },
          lockState: async () => ({ completedAt: state.completedAt }),
          adoptExistingUsers: async () => {
            if (users.length === 0) return null;
            const configured = policy.adminEmail
              ? users.find((user) => canonicalizeEmail(user.email) === policy.adminEmail)
              : undefined;
            const at = new Date();
            state = { completedAt: at, userId: configured?.id ?? null };
            return { completedAt: at };
          },
          complete: async (userId, at) => {
            state = { completedAt: at, userId };
          },
          policy,
          creationMode: undefined,
        }),
      ),
  };
}

describe("runBootstrappedUserCreate transactional fixture", () => {
  it("runs two concurrent first-user creates: exactly one admin and one completed singleton", async () => {
    const fixture = createMemoryBootstrapFixture();
    const [first, second] = await Promise.all([
      fixture.create({ email: "a@example.com", name: "A" }),
      fixture.create({ email: "b@example.com", name: "B" }),
    ]);

    const created = [first, second];
    expect(created).toHaveLength(2);
    expect(fixture.users).toHaveLength(2);
    expect(fixture.users.filter((user) => user.role === FIRST_USER_ROLE)).toHaveLength(1);
    expect(fixture.users.filter((user) => user.role === DEFAULT_ROLE)).toHaveLength(1);
    expect(fixture.state().completedAt).toBeInstanceOf(Date);
    expect(fixture.state().userId).toBe(
      fixture.users.find((user) => user.role === FIRST_USER_ROLE)?.id,
    );
  });

  it("rolls the singleton back when the user insert fails", async () => {
    const fixture = createMemoryBootstrapFixture({ failNextInsert: true });
    await expect(fixture.create({ email: "a@example.com" })).rejects.toThrow("insert failed");
    expect(fixture.users).toHaveLength(0);
    expect(fixture.state()).toEqual({ completedAt: null, userId: null });

    const created = await fixture.create({ email: "a@example.com" });
    expect(created.role).toBe(FIRST_USER_ROLE);
    expect(fixture.state().completedAt).toBeInstanceOf(Date);
    expect(fixture.state().userId).toBe(created.id);
  });

  it("does not reopen bootstrap after the chosen user is deleted", async () => {
    const fixture = createMemoryBootstrapFixture({
      completedAt: new Date("2026-01-01T00:00:00Z"),
      userId: null,
    });
    const created = await fixture.create({ email: MATCH });
    expect(created.role).toBe(DEFAULT_ROLE);
    expect(fixture.state().completedAt).toEqual(new Date("2026-01-01T00:00:00Z"));
    expect(fixture.state().userId).toBeNull();
  });

  it("adopts existing users instead of promoting a second admin", async () => {
    const fixture = createMemoryBootstrapFixture({
      users: [{ id: "existing", email: MATCH, role: FIRST_USER_ROLE }],
      policy: { nodeEnv: "development", adminEmail: MATCH, signupEnabled: true },
    });
    const created = await fixture.create({ email: OTHER });
    expect(created.role).toBe(DEFAULT_ROLE);
    expect(fixture.users.filter((user) => user.role === FIRST_USER_ROLE)).toHaveLength(1);
    expect(fixture.state().completedAt).toBeInstanceOf(Date);
    expect(fixture.state().userId).toBe("existing");

    const later = await fixture.create({ email: "third@example.com" });
    expect(later.role).toBe(DEFAULT_ROLE);
    expect(fixture.users.filter((user) => user.role === FIRST_USER_ROLE)).toHaveLength(1);
  });
});

describe("isBootstrapComplete", () => {
  it("is false when the singleton is empty and no users exist", async () => {
    expect(
      await isBootstrapComplete({
        bootstrapState: { findUnique: async () => null },
        user: { findFirst: async () => null },
      }),
    ).toBe(false);
  });

  it("is true when completedAt is set", async () => {
    expect(
      await isBootstrapComplete({
        bootstrapState: { findUnique: async () => ({ completedAt: new Date("2026-01-01") }) },
        user: { findFirst: async () => null },
      }),
    ).toBe(true);
  });

  it("is true when users exist even if the singleton is empty", async () => {
    expect(
      await isBootstrapComplete({
        bootstrapState: { findUnique: async () => ({ completedAt: null }) },
        user: { findFirst: async () => ({ id: "existing" }) },
      }),
    ).toBe(true);
  });
});

describe("adoptExistingUsers", () => {
  it("stamps the configured identity when that user already exists", async () => {
    const users = [
      { id: "other", email: OTHER },
      { id: "owner", email: MATCH },
    ];
    let updated: { completedAt: Date; userId: string | null } | undefined;
    const snapshot = await adoptExistingUsers(
      {
        $queryRaw: async () => [],
        $executeRaw: async () => 0,
        bootstrapState: {
          upsert: async () => ({}),
          findUnique: async () => ({ completedAt: null }),
          update: async ({ data }) => {
            updated = data;
            return {};
          },
        },
        user: {
          findFirst: async ({ where }) => {
            const found = where?.email
              ? users.find((user) => user.email === where.email)
              : users[0];
            return found ? { id: found.id } : null;
          },
        },
      },
      prodConfigured,
    );
    expect(snapshot?.completedAt).toBeInstanceOf(Date);
    expect(updated?.userId).toBe("owner");
  });

  it("returns null when the user table is empty", async () => {
    const snapshot = await adoptExistingUsers(
      {
        $queryRaw: async () => [],
        $executeRaw: async () => 0,
        bootstrapState: {
          upsert: async () => ({}),
          findUnique: async () => ({ completedAt: null }),
          update: async () => ({}),
        },
        user: { findFirst: async () => null },
      },
      prodConfigured,
    );
    expect(snapshot).toBeNull();
  });
});

type FakeUser = { id: string; email?: unknown; role?: unknown };

function createFakePrisma(options?: {
  users?: FakeUser[];
  completedAt?: Date | null;
  userId?: string | null;
}) {
  let state = {
    completedAt: options?.completedAt ?? null,
    userId: options?.userId ?? null,
  };
  const users: FakeUser[] = [...(options?.users ?? [])];
  let nextId = users.length + 1;

  const tx = {
    $queryRaw: async () => [],
    $executeRaw: async () => 0,
    bootstrapState: {
      upsert: async () => ({}),
      findUnique: async () => ({ completedAt: state.completedAt }),
      update: async ({ data }: { data: { completedAt: Date; userId: string | null } }) => {
        state = { completedAt: data.completedAt, userId: data.userId };
        return {};
      },
    },
    user: {
      findFirst: async ({ where }: { where?: { email: string }; select: { id: true } }) => {
        const found = where?.email ? users.find((user) => user.email === where.email) : users[0];
        return found ? { id: found.id } : null;
      },
    },
    insertUser: async (data: Record<string, unknown>) => {
      const user: FakeUser = {
        id: `user_${nextId++}`,
        email: data.email,
        role: data.role,
      };
      users.push(user);
      return user;
    },
  };

  let chain = Promise.resolve();
  const runTransaction = <T>(fn: (client: typeof tx) => Promise<T>): Promise<T> => {
    const run = async () => {
      const snapshot = {
        state: { ...state },
        users: users.map((user) => ({ ...user })),
        nextId,
      };
      try {
        return await fn(tx);
      } catch (error) {
        state = snapshot.state;
        users.splice(0, users.length, ...snapshot.users);
        nextId = snapshot.nextId;
        throw error;
      }
    };
    const next = chain.then(run, run);
    chain = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  };

  return {
    ...tx,
    users,
    knowledgeBase: { count: async () => 0 },
    state: () => state,
    insertUser: tx.insertUser,
    $transaction: runTransaction,
  };
}

describe("createBootstrapDatabaseAdapter", () => {
  afterEach(() => {
    envState.NODE_ENV = "test";
    envState.ADMIN_EMAIL = undefined;
    envState.SIGNUP_ENABLED = false;
  });

  it("returns a Better Auth adapter factory", () => {
    const factory = createBootstrapDatabaseAdapter({
      knowledgeBase: { count: async () => 0 },
      $transaction: async (fn) => fn({} as never),
      $queryRaw: async () => [],
      $executeRaw: async () => 0,
      bootstrapState: {
        findUnique: async () => null,
        upsert: async () => ({}),
        update: async () => ({}),
      },
      user: { findFirst: async () => null },
    });
    expect(typeof factory).toBe("function");
    expect(BOOTSTRAP_STATE_ID).toBe("singleton");
  });

  it("applies decideUserCreate when create runs inside adapter.transaction", async () => {
    envState.SIGNUP_ENABLED = true;
    const prisma = createFakePrisma();
    const adapter = createBootstrapDatabaseAdapter(prisma)({} as never);
    const created = await adapter.transaction((trx) =>
      trx.create({ model: "user", data: { email: MATCH, name: "Owner" } }),
    );
    expect(created).toMatchObject({ email: MATCH, role: FIRST_USER_ROLE });
    expect(prisma.state().completedAt).toBeInstanceOf(Date);
    expect(prisma.users.filter((user) => user.role === FIRST_USER_ROLE)).toHaveLength(1);
  });

  it("rejects a production non-matching first signup on the transaction path", async () => {
    envState.NODE_ENV = "production";
    envState.ADMIN_EMAIL = MATCH;
    envState.SIGNUP_ENABLED = true;
    const prisma = createFakePrisma();
    const adapter = createBootstrapDatabaseAdapter(prisma)({} as never);
    await expect(
      adapter.transaction((trx) => trx.create({ model: "user", data: { email: OTHER } })),
    ).rejects.toThrow(SIGNUP_DISABLED_MESSAGE);
    expect(prisma.users).toHaveLength(0);
    expect(prisma.state().completedAt).toBeNull();
  });

  it("promotes the configured production identity on the transaction path", async () => {
    envState.NODE_ENV = "production";
    envState.ADMIN_EMAIL = MATCH;
    envState.SIGNUP_ENABLED = true;
    const prisma = createFakePrisma();
    const adapter = createBootstrapDatabaseAdapter(prisma)({} as never);
    const created = await adapter.transaction((trx) =>
      trx.create({ model: "user", data: { email: "  Owner@Example.COM  " } }),
    );
    expect(created).toMatchObject({ email: MATCH, role: FIRST_USER_ROLE });
    expect(prisma.state().userId).toBe((created as { id: string }).id);
  });

  it("rejects public create after completion when signup is disabled, including via transaction", async () => {
    envState.SIGNUP_ENABLED = false;
    const prisma = createFakePrisma({
      completedAt: new Date("2026-01-01T00:00:00Z"),
      userId: "existing",
      users: [{ id: "existing", email: MATCH, role: FIRST_USER_ROLE }],
    });
    const adapter = createBootstrapDatabaseAdapter(prisma)({} as never);
    await expect(
      adapter.transaction((trx) => trx.create({ model: "user", data: { email: OTHER } })),
    ).rejects.toThrow(SIGNUP_DISABLED_MESSAGE);
    expect(prisma.users).toHaveLength(1);
  });

  it("stamps an empty singleton when users already exist and does not promote a second admin", async () => {
    envState.SIGNUP_ENABLED = true;
    envState.ADMIN_EMAIL = MATCH;
    const prisma = createFakePrisma({
      users: [{ id: "existing", email: MATCH, role: FIRST_USER_ROLE }],
    });
    const adapter = createBootstrapDatabaseAdapter(prisma)({} as never);
    const created = await adapter.create({ model: "user", data: { email: OTHER } });
    expect(created).toMatchObject({ email: OTHER, role: DEFAULT_ROLE });
    expect(prisma.state().completedAt).toBeInstanceOf(Date);
    expect(prisma.state().userId).toBe("existing");
    expect(prisma.users.filter((user) => user.role === FIRST_USER_ROLE)).toHaveLength(1);

    const later = await adapter.create({ model: "user", data: { email: "third@example.com" } });
    expect(later).toMatchObject({ role: DEFAULT_ROLE });
  });

  it("keeps the singleton completed when a post-adoption public create is rejected", async () => {
    envState.SIGNUP_ENABLED = false;
    envState.ADMIN_EMAIL = MATCH;
    const prisma = createFakePrisma({
      users: [{ id: "existing", email: MATCH, role: FIRST_USER_ROLE }],
    });
    const adapter = createBootstrapDatabaseAdapter(prisma)({} as never);
    await expect(adapter.create({ model: "user", data: { email: OTHER } })).rejects.toThrow(
      SIGNUP_DISABLED_MESSAGE,
    );
    expect(prisma.users).toHaveLength(1);
    expect(prisma.state().completedAt).toBeInstanceOf(Date);
    expect(prisma.state().userId).toBe("existing");
  });

  it("keeps the singleton completed when a post-adoption create inside transaction is rejected", async () => {
    envState.SIGNUP_ENABLED = false;
    envState.ADMIN_EMAIL = MATCH;
    const prisma = createFakePrisma({
      users: [{ id: "existing", email: MATCH, role: FIRST_USER_ROLE }],
    });
    const adapter = createBootstrapDatabaseAdapter(prisma)({} as never);
    await expect(
      adapter.transaction((trx) => trx.create({ model: "user", data: { email: OTHER } })),
    ).rejects.toThrow(SIGNUP_DISABLED_MESSAGE);
    expect(prisma.users).toHaveLength(1);
    expect(prisma.state().completedAt).toBeInstanceOf(Date);
    expect(prisma.state().userId).toBe("existing");
  });
});

describe("persistBootstrapAdoption", () => {
  it("is a no-op when no users exist", async () => {
    const prisma = createFakePrisma();
    await persistBootstrapAdoption(prisma);
    expect(prisma.state()).toEqual({ completedAt: null, userId: null });
  });
});

function createRemovalGuardPrisma(options?: { ownedActiveKbs?: number }) {
  const deleteManyCalls: Array<{ model: string; where: unknown }> = [];
  const client = {
    $transaction: async (fn: (tx: unknown) => Promise<unknown>) => fn(client),
    $queryRaw: async () => [],
    $executeRaw: async () => 0,
    bootstrapState: {
      upsert: async () => ({}),
      findUnique: async () => ({ completedAt: new Date() }),
      update: async () => ({}),
    },
    user: { findFirst: async () => null },
    knowledgeBase: {
      count: async () => options?.ownedActiveKbs ?? 0,
    },
    deleteManyRows: async (args: { model: string; where: unknown }) => {
      deleteManyCalls.push(args);
      return { count: 1 };
    },
  };
  return { client, deleteManyCalls };
}

describe("account-removal adapter guard", () => {
  it("blocks the account cascade before credential rows die when the user owns ACTIVE KBs", async () => {
    const { client, deleteManyCalls } = createRemovalGuardPrisma({ ownedActiveKbs: 1 });
    const adapter = createBootstrapDatabaseAdapter(client as never)({} as never);
    await expect(
      adapter.deleteMany({
        model: "account",
        where: [{ field: "userId", value: "u1" }],
      }),
    ).rejects.toThrow(OWNED_ACTIVE_KB_BLOCK_MESSAGE);
    expect(deleteManyCalls).toHaveLength(0);
  });

  it("passes the account cascade through when ordinary deletion is allowed", async () => {
    const { client, deleteManyCalls } = createRemovalGuardPrisma({ ownedActiveKbs: 0 });
    const adapter = createBootstrapDatabaseAdapter(client as never)({} as never);
    await expect(
      adapter.deleteMany({
        model: "account",
        where: [{ field: "userId", value: "u1" }],
      }),
    ).resolves.toEqual({ count: 1 });
    expect(deleteManyCalls).toHaveLength(1);
  });

  it("never consults the policy for session-scoped deletions (legitimate revocations)", async () => {
    const { client, deleteManyCalls } = createRemovalGuardPrisma();
    client.knowledgeBase.count = async () => {
      throw new Error("session revocation must not consult the KB ownership policy");
    };
    const adapter = createBootstrapDatabaseAdapter(client as never)({} as never);
    await expect(
      adapter.deleteMany({
        model: "session",
        where: [{ field: "userId", value: "u1" }],
      }),
    ).resolves.toEqual({ count: 1 });
    expect(deleteManyCalls).toHaveLength(1);
  });

  it("guards inside adapter.transaction as well", async () => {
    const { client, deleteManyCalls } = createRemovalGuardPrisma({ ownedActiveKbs: 2 });
    const adapter = createBootstrapDatabaseAdapter(client as never)({} as never);
    await expect(
      adapter.transaction((trx) =>
        trx.deleteMany({
          model: "account",
          where: [{ field: "userId", value: "u1" }],
        }),
      ),
    ).rejects.toThrow(OWNED_ACTIVE_KB_BLOCK_MESSAGE);
    expect(deleteManyCalls).toHaveLength(0);
  });
});

describe("ban writes through the Better Auth adapter", () => {
  function banPrisma() {
    const steps: string[] = [];
    const client = {
      $transaction: async (fn: (tx: unknown) => Promise<unknown>) => {
        steps.push("begin");
        const result = await fn(client);
        steps.push("commit");
        return result;
      },
      $queryRaw: async () => [],
      $executeRaw: async (strings: TemplateStringsArray) => {
        if (strings.join("").includes("pg_advisory_xact_lock")) steps.push("authority-lock");
        return 0;
      },
      $executeRawUnsafe: async (sql: string, ...params: unknown[]) => {
        if (
          sql.startsWith("CREATE TEMP") ||
          sql.startsWith("INSERT INTO pg_temp") ||
          sql.startsWith("WITH outgoing")
        )
          return 0;
        if (sql.includes('SET "twoFactorGraceStartedAt" = u."createdAt"')) {
          steps.push(`grace-materialize:${String(params.at(-1))}`);
          return 0;
        }
        steps.push(
          `${sql.startsWith("WITH revoked") ? "lapse" : sql.match(/UPDATE "(\w+)"/)?.[1]}:${String(params[0])}`,
        );
        return 1;
      },
      bootstrapState: {
        upsert: async () => ({}),
        findUnique: async () => ({ completedAt: new Date() }),
        update: async () => ({}),
      },
      user: { findFirst: async () => null },
      knowledgeBase: { count: async () => 0 },
      updateRow: async (args: { update: unknown }) => {
        steps.push(`user-update:${JSON.stringify(args.update)}`);
        return { id: "u1" };
      },
    };
    return { client, steps };
  }

  function administrativeFixture() {
    const { client, steps } = banPrisma();
    const actor = {
      role: "admin",
      emailVerified: true,
      banned: false,
      banExpires: null as Date | null,
      twoFactorEnabled: true,
      createdAt: new Date("2025-01-01"),
      twoFactorGraceStartedAt: null as Date | null,
      forcedTwoFactorValue: null as string | null,
    };
    const query = vi.fn(async (strings: TemplateStringsArray, ...values: unknown[]) => {
      if (strings.join("").includes('FROM "user"')) {
        steps.push(`actor:${String(values[0])}`);
        return [{ ...actor }];
      }
      return [];
    });
    const write = vi.fn(async () => ({ id: "target" }));
    const target = {
      ...client,
      $queryRaw: query,
      updateRow: write,
      deleteUser: write,
      deleteManyRows: write,
      insertUser: write,
    };
    let committed = 0;
    const transaction = vi.fn(async (fn: (tx: typeof target) => Promise<unknown>) => {
      const result = await fn(target);
      committed++;
      return result;
    });
    const adapter = createBootstrapDatabaseAdapter({
      ...target,
      $transaction: transaction,
    } as never)({} as never);
    return { actor, steps, query, write, adapter, committed: () => committed };
  }

  const adminMutations = [
    [
      "set-role",
      (adapter: ReturnType<typeof administrativeFixture>["adapter"]) =>
        adapter.update({
          model: "user",
          where: [{ field: "id", value: "target" }],
          update: { role: "admin" },
        }),
    ],
    [
      "ban-user",
      (adapter: ReturnType<typeof administrativeFixture>["adapter"]) =>
        adapter.update({
          model: "user",
          where: [{ field: "id", value: "target" }],
          update: { banned: true, banExpires: new Date(Date.now() + 1000) },
        }),
    ],
    [
      "unban-user",
      (adapter: ReturnType<typeof administrativeFixture>["adapter"]) =>
        adapter.update({
          model: "user",
          where: [{ field: "id", value: "target" }],
          update: { banned: false },
        }),
    ],
    [
      "revoke-session",
      (adapter: ReturnType<typeof administrativeFixture>["adapter"]) =>
        adapter.delete({ model: "session", where: [{ field: "token", value: "target-session" }] }),
    ],
    [
      "revoke-user-sessions",
      (adapter: ReturnType<typeof administrativeFixture>["adapter"]) =>
        adapter.deleteMany({ model: "session", where: [{ field: "userId", value: "target" }] }),
    ],
    [
      "invite-admin",
      (adapter: ReturnType<typeof administrativeFixture>["adapter"]) =>
        runWithAllowedUserCreation("admin-invite", () =>
          adapter.create({ model: "user", data: { email: OTHER, role: "admin" } }),
        ),
    ],
  ] as const;

  it.each(adminMutations)(
    "%s rejects an admitted actor demoted while waiting for authority",
    async (_name, mutate) => {
      const fixture = administrativeFixture();
      fixture.actor.role = "user";
      await expect(
        runWithAdminMutationActor("acting-admin", () => mutate(fixture.adapter)),
      ).rejects.toMatchObject({ status: "FORBIDDEN" });
      expect(fixture.write).not.toHaveBeenCalled();
      expect(fixture.steps.indexOf("authority-lock")).toBeLessThan(
        fixture.steps.indexOf("actor:acting-admin"),
      );
    },
  );

  it.each([
    { banned: true },
    { emailVerified: false },
    { twoFactorEnabled: false },
    { banned: true, banExpires: new Date(Date.now() + 60_000) },
  ])("rejects a live actor who no longer meets admin policy: %j", async (change) => {
    const fixture = administrativeFixture();
    Object.assign(fixture.actor, change);
    await expect(
      runWithAdminMutationActor("acting-admin", () => adminMutations[0][1](fixture.adapter)),
    ).rejects.toMatchObject({ status: "FORBIDDEN" });
    expect(fixture.write).not.toHaveBeenCalled();
  });

  it.each(adminMutations)(
    "%s preserves admitted live admin writes in the same transaction",
    async (_name, mutate) => {
      const fixture = administrativeFixture();
      await runWithAdminMutationActor("acting-admin", () => mutate(fixture.adapter));
      expect(fixture.write).toHaveBeenCalledOnce();
      expect(fixture.query).toHaveBeenCalledWith(expect.any(Array), "acting-admin");
      expect(fixture.committed()).toBeGreaterThan(0);
    },
  );

  it("keeps explicitly disabled forced 2FA effective for live admins", async () => {
    const fixture = administrativeFixture();
    fixture.actor.twoFactorEnabled = false;
    fixture.actor.forcedTwoFactorValue = "false";
    await runWithAdminMutationActor("acting-admin", () => adminMutations[0][1](fixture.adapter));
    expect(fixture.write).toHaveBeenCalledOnce();
  });

  it("refuses a deleted acting administrator", async () => {
    const fixture = administrativeFixture();
    fixture.query.mockResolvedValue([]);
    await expect(
      runWithAdminMutationActor("acting-admin", () => adminMutations[0][1](fixture.adapter)),
    ).rejects.toMatchObject({ status: "FORBIDDEN" });
    expect(fixture.write).not.toHaveBeenCalled();
  });

  it("keeps expired temporary bans non-blocking", async () => {
    const fixture = administrativeFixture();
    fixture.actor.banned = true;
    fixture.actor.banExpires = new Date(Date.now() - 1000);
    await runWithAdminMutationActor("acting-admin", () => adminMutations[0][1](fixture.adapter));
    expect(fixture.write).toHaveBeenCalledOnce();
  });

  it.each([false, true])(
    "rechecks grace before commit, including transactional callback waits (%s)",
    async (nested) => {
      const fixture = administrativeFixture();
      const now = Date.now();
      const clock = vi.spyOn(Date, "now").mockReturnValue(now);
      fixture.actor.twoFactorEnabled = false;
      fixture.actor.twoFactorGraceStartedAt = new Date(now - 86_400_000 + 1);
      if (!nested)
        fixture.write.mockImplementation(async () => {
          clock.mockReturnValue(now + 2);
          return { id: "target" };
        });
      try {
        await expect(
          runWithAdminMutationActor("acting-admin", () =>
            nested
              ? fixture.adapter.transaction(async (tx) => {
                  await tx.delete({ model: "session", where: [] });
                  clock.mockReturnValue(now + 2);
                })
              : adminMutations[0][1](fixture.adapter),
          ),
        ).rejects.toMatchObject({ status: "FORBIDDEN" });
        // Nested mode commits only the pre-existing bootstrap adoption transaction.
        expect(fixture.committed()).toBe(nested ? 1 : 0);
      } finally {
        clock.mockRestore();
      }
    },
  );

  it("requires a bound acting administrator for admin-invite creation", async () => {
    const fixture = administrativeFixture();
    await expect(
      runWithAllowedUserCreation("admin-invite", () =>
        fixture.adapter.create({ model: "user", data: { email: OTHER, role: "admin" } }),
      ),
    ).rejects.toMatchObject({ status: "FORBIDDEN" });
    expect(fixture.write).not.toHaveBeenCalled();
  });

  it("tombstones the user's MCP grants inside the same authority-locked transaction", async () => {
    const { client, steps } = banPrisma();
    const adapter = createBootstrapDatabaseAdapter(client as never)({} as never);
    await adapter.update({
      model: "user",
      where: [{ field: "id", value: "u1" }],
      update: { banned: true, banReason: null },
    });
    expect(steps).toEqual([
      "begin",
      "authority-lock",
      // A covered user's NULL grace start is written down before any write.
      "grace-materialize:u1",
      "lapse:u1",
      'user-update:{"banned":true,"banReason":null}',
      "lapse:u1",
      "mcp_personal_token:u1",
      "mcp_grant:u1",
      "api_key:u1",
      "commit",
    ]);
  });

  it("a temporary (dated) ban suspends grants instead of tombstoning them", async () => {
    const { client, steps } = banPrisma();
    const adapter = createBootstrapDatabaseAdapter(client as never)({} as never);
    await adapter.update({
      model: "user",
      where: [{ field: "id", value: "u1" }],
      update: { banned: true, banReason: null, banExpires: new Date(Date.now() + 60_000) },
    });
    expect(steps.filter((step) => step.startsWith("mcp_"))).toEqual([]);
    expect(steps).toContain("authority-lock");
  });

  it("does not touch grants for unban or unrelated user updates", async () => {
    const { client, steps } = banPrisma();
    const adapter = createBootstrapDatabaseAdapter(client as never)({} as never);
    await adapter.update({
      model: "user",
      where: [{ field: "id", value: "u1" }],
      update: { banned: false },
    });
    await adapter.update({
      model: "user",
      where: [{ field: "id", value: "u1" }],
      update: { name: "n" },
    });
    expect(steps.filter((step) => step.startsWith("mcp_"))).toEqual([]);
  });
});

describe("lockBootstrapState", () => {
  it("inserts the singleton then takes FOR UPDATE before reading completion", async () => {
    const calls: string[] = [];
    const tx = {
      $executeRaw: async (strings: TemplateStringsArray, ...values: unknown[]) => {
        calls.push(`insert:${String.raw({ raw: strings }, ...values)}`);
        return 0;
      },
      $queryRaw: async (strings: TemplateStringsArray, ...values: unknown[]) => {
        calls.push(`lock:${String.raw({ raw: strings }, ...values)}`);
        return [];
      },
      bootstrapState: {
        upsert: async () => {
          calls.push("upsert");
          return { id: BOOTSTRAP_STATE_ID };
        },
        findUnique: async () => {
          calls.push("read");
          return { completedAt: null };
        },
        update: async () => ({}) as never,
      },
      user: { findFirst: async () => null },
    };
    const snapshot = await lockBootstrapState(tx);
    expect(snapshot).toEqual({ completedAt: null });
    expect(calls[0]?.startsWith("insert:")).toBe(true);
    expect(calls[0]).toContain("ON CONFLICT");
    expect(calls[1]?.startsWith("lock:")).toBe(true);
    expect(calls[1]).toContain("FOR UPDATE");
    expect(calls[2]).toBe("read");
  });
});

it("keeps the base Prisma adapter transaction option off beneath the explicit bootstrap wrapper", () => {
  createBootstrapDatabaseAdapter({} as never)({});
  expect(adapterConfigs.at(-1)).toEqual({ provider: "postgresql" });
});

describe("reset consume transaction and password-write slot integration", () => {
  function resetPrisma({ proved = true, active = false } = {}) {
    const steps: string[] = [];
    const token = "spend-token";
    const identifier = `reset-password:${token}`;
    let state = { link: true, sibling: true, proof: proved, verified: active, password: "old" };
    const tx = {
      bootstrapState: { findUnique: async () => ({ completedAt: new Date() }) },
      $queryRaw: async () => [],
      $executeRaw: async (sql: TemplateStringsArray, ...values: unknown[]) => {
        if (sql.join("").includes("pg_advisory_xact_lock")) {
          steps.push(values[0] === "set-password-link:u1" ? "setup" : "authority");
        }
        return 0;
      },
      user: {
        findUnique: async () => ({ emailVerified: state.verified, accounts: [], sessions: [] }),
        updateMany: async () => {
          steps.push("verify");
          state.verified = true;
          return { count: 1 };
        },
      },
      verification: {
        findFirst: async ({ where }: { where: { identifier: string } }) => {
          if (where.identifier === identifier && state.link) return { id: "v1", value: "u1" };
          if (where.identifier === proofIdentifier(token) && state.proof)
            return proofRow(
              token,
              "u1",
              "ada@example.com",
              "mailbox",
              new Date(Date.now() + 60_000),
            );
          return null;
        },
        deleteMany: async ({ where }: { where: { identifier: string | { not: string } } }) => {
          if (typeof where.identifier === "string") {
            state.proof = false;
            steps.push("spend-proof");
          } else {
            state.sibling = false;
            steps.push("retire-sibling");
          }
          return { count: 1 };
        },
      },
      findRow: async () => (state.link ? { identifier, value: "u1" } : null),
      deleteManyRows: async ({ model }: { model: string }) => {
        if (model === "verification") steps.push("dedupe-reset");
        return { count: 1 };
      },
      consumeRow: async () => {
        steps.push("consume");
        state.link = false;
        return { id: "v1" };
      },
      updateRow: async () => {
        steps.push("password");
        state.password = "new";
        return { id: "a1" };
      },
    };
    const transaction = vi.fn(async (run: (client: typeof tx) => Promise<unknown>) => {
      const before = { ...state };
      steps.push("begin");
      try {
        const result = await run(tx);
        steps.push("commit");
        return result;
      } catch (error) {
        state = before;
        steps.push("rollback");
        throw error;
      }
    });
    const adapter = createBootstrapDatabaseAdapter({ ...tx, $transaction: transaction } as never)(
      {},
    );
    return { adapter, transaction, steps, state: () => state };
  }

  it("reuses the transaction and reserved slot for consume, proof, sibling retirement and password", async () => {
    const f = resetPrisma();
    await withLockSlot(
      async () => {
        await f.adapter.transaction(async (tx) => {
          // Nested adapter.transaction must reuse the current adapter/client.
          await tx.transaction(async (same) => {
            expect(same).toBe(tx);
            expect(tryAcquireSlots()).toBe(false);
            await same.consumeOne({ model: "verification", where: [{ field: "id", value: "v1" }] });
            await same.update({ model: "account", where: [], update: { password: "new" } });
          });
        });
      },
      { nested: 1 },
    );
    expect(f.transaction).toHaveBeenCalledTimes(2); // adoption, then one spending transaction
    expect(f.steps).toEqual([
      "begin",
      "commit",
      "begin",
      "setup",
      "authority",
      "retire-sibling",
      "spend-proof",
      "verify",
      "consume",
      "password",
      "commit",
    ]);
    expect(f.state()).toEqual({
      link: false,
      sibling: false,
      proof: false,
      verified: true,
      password: "new",
    });
  });

  it("password failure rolls back consumption, proof, verification and sibling retirement together", async () => {
    const f = resetPrisma();
    await expect(
      f.adapter.transaction(async (tx) => {
        await tx.consumeOne({ model: "verification", where: [] });
        await tx.update({ model: "account", where: [], update: { password: "new" } });
        throw new Error("password transaction failed");
      }),
    ).rejects.toThrow("password transaction failed");
    expect(f.state()).toEqual({
      link: true,
      sibling: true,
      proof: true,
      verified: false,
      password: "old",
    });
    expect(f.steps.at(-1)).toBe("rollback");
  });

  it("an active account's unproved link is refused under setup then authority before consumption", async () => {
    const f = resetPrisma({ proved: false, active: true });
    await expect(
      f.adapter.transaction((tx) => tx.consumeOne({ model: "verification", where: [] })),
    ).rejects.toMatchObject({ body: { code: "INVALID_TOKEN" } });
    expect(f.steps).toEqual(["begin", "commit", "begin", "setup", "authority", "rollback"]);
    expect(f.state().link).toBe(true);
  });

  it("refuses reset admission after authority instead of taking setup in reverse order", async () => {
    const f = resetPrisma();
    await expect(
      f.adapter.transaction(async (tx) => {
        await tx.deleteMany({ model: "session", where: [] });
        await tx.consumeOne({ model: "verification", where: [] });
      }),
    ).rejects.toThrow("Reset cannot acquire setup after authority");
    expect(f.steps).not.toContain("setup");
    expect(f.state().link).toBe(true);
  });

  it("Better Auth 1.7.29 deleteMany before consumeOne admits once under setup then authority", async () => {
    const f = resetPrisma();
    await f.adapter.transaction(async (tx) => {
      await tx.deleteMany({
        model: "verification",
        where: [
          { field: "identifier", value: "reset-password:spend-token" },
          { field: "id", operator: "ne", value: "v1" },
        ],
      });
      await tx.consumeOne({ model: "verification", where: [{ field: "id", value: "v1" }] });
      await tx.update({ model: "account", where: [], update: { password: "new" } });
    });
    expect(f.steps).toEqual([
      "begin",
      "commit",
      "begin",
      "setup",
      "authority",
      "retire-sibling",
      "spend-proof",
      "verify",
      "dedupe-reset",
      "consume",
      "password",
      "commit",
    ]);
    expect(f.state()).toEqual({
      link: false,
      sibling: false,
      proof: false,
      verified: true,
      password: "new",
    });
  });

  it("Better Auth 1.7.29 deleteMany refuses an unproved link for an active account before deleting duplicates", async () => {
    const f = resetPrisma({ proved: false, active: true });
    await expect(
      f.adapter.transaction(async (tx) => {
        await tx.deleteMany({
          model: "verification",
          where: [
            { field: "identifier", value: "reset-password:spend-token" },
            { field: "id", operator: "ne", value: "v1" },
          ],
        });
      }),
    ).rejects.toMatchObject({ body: { code: "INVALID_TOKEN" } });
    expect(f.steps).toEqual(["begin", "commit", "begin", "setup", "authority", "rollback"]);
    expect(f.state().link).toBe(true);
  });

  it("Better Auth 1.7.29 duplicate reset rows select newest, reject expired newest, and roll back duplicate deletion on failure", async () => {
    type Row = {
      id: string;
      identifier: string;
      value: string;
      createdAt: Date;
      expiresAt: Date;
    };
    const token = "dup-token";
    const identifier = `reset-password:${token}`;
    const future = new Date(Date.now() + 60_000);
    const past = new Date(Date.now() - 60_000);

    function multiRowFixture(initialRows: Row[]) {
      let rows = initialRows.map((r) => ({ ...r }));
      let verified = false;
      let password = "old";
      let proof = true;
      const steps: string[] = [];
      const sortNewest = (list: Row[]) =>
        [...list].sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
      const tx = {
        bootstrapState: { findUnique: async () => ({ completedAt: new Date() }) },
        $queryRaw: async () => [],
        $executeRaw: async (sql: TemplateStringsArray, ...values: unknown[]) => {
          if (sql.join("").includes("pg_advisory_xact_lock")) {
            steps.push(values[0] === "set-password-link:u1" ? "setup" : "authority");
          }
          return 0;
        },
        user: {
          findUnique: async () => ({ emailVerified: verified, accounts: [], sessions: [] }),
          updateMany: async () => {
            verified = true;
            steps.push("verify");
            return { count: 1 };
          },
        },
        verification: {
          findFirst: async ({
            where,
            orderBy,
          }: {
            where: { identifier: string; value?: string; expiresAt?: { gt: Date } };
            orderBy?: { createdAt: "asc" | "desc" };
          }) => {
            if (where.identifier === proofIdentifier(token) && proof) {
              return proofRow(token, "u1", "ada@example.com", "mailbox", future);
            }
            let matches = rows.filter((r) => r.identifier === where.identifier);
            if (where.value) matches = matches.filter((r) => r.value === where.value);
            if (where.expiresAt?.gt) {
              const gt = where.expiresAt.gt.getTime();
              matches = matches.filter((r) => r.expiresAt.getTime() > gt);
            }
            if (orderBy?.createdAt === "desc") matches = sortNewest(matches);
            return matches[0] ?? null;
          },
          deleteMany: async ({ where }: { where: { identifier: string | { not: string } } }) => {
            if (typeof where.identifier === "string") {
              proof = false;
              steps.push("spend-proof");
            } else {
              rows = rows.filter((r) => r.identifier === where.identifier.not);
              steps.push("retire-sibling");
            }
            return { count: 1 };
          },
        },
        findManyRows: async ({
          where,
          sortBy,
          limit,
        }: {
          where?: Array<{ field: string; value: string }>;
          sortBy?: { field: string; direction: "asc" | "desc" };
          limit?: number;
        }) => {
          const idFilter = where?.find((c) => c.field === "identifier")?.value;
          let matches = idFilter ? rows.filter((r) => r.identifier === idFilter) : [...rows];
          if (sortBy?.field === "createdAt" && sortBy.direction === "desc") {
            matches = sortNewest(matches);
          }
          return limit ? matches.slice(0, limit) : matches;
        },
        findRow: async ({ where }: { where: Array<{ field: string; value: string }> }) => {
          const id = where.find((c) => c.field === "id")?.value;
          return rows.find((r) => r.id === id) ?? null;
        },
        deleteManyRows: async ({
          where,
        }: {
          where: Array<{ field: string; operator?: string; value: string }>;
        }) => {
          const idFilter = where.find((c) => c.field === "identifier")?.value;
          const keepId = where.find((c) => c.field === "id" && c.operator === "ne")?.value;
          const before = rows.length;
          rows = rows.filter((r) => !(r.identifier === idFilter && r.id !== keepId));
          steps.push(`dedupe:${before - rows.length}`);
          return { count: before - rows.length };
        },
        consumeRow: async ({ where }: { where: Array<{ field: string; value: string }> }) => {
          const id = where.find((c) => c.field === "id")?.value;
          const idx = rows.findIndex((r) => r.id === id);
          if (idx === -1) return null;
          const [found] = rows.splice(idx, 1);
          if (found!.expiresAt.getTime() <= Date.now()) {
            rows.push(found!);
            return null;
          }
          steps.push(`consume:${found!.id}`);
          return found;
        },
        updateRow: async () => {
          password = "new";
          steps.push("password");
          return { id: "a1" };
        },
      };
      const adapter = createBootstrapDatabaseAdapter({
        ...tx,
        $transaction: async (run: (c: typeof tx) => Promise<unknown>) => {
          const snapRows = rows.map((r) => ({ ...r }));
          const snapVerified = verified;
          const snapPassword = password;
          const snapProof = proof;
          try {
            return await run(tx);
          } catch (error) {
            rows = snapRows;
            verified = snapVerified;
            password = snapPassword;
            proof = snapProof;
            steps.push("rollback");
            throw error;
          }
        },
      } as never)({} as never);
      return {
        adapter,
        steps,
        snapshot: () => ({ rows: rows.map((r) => r.id), verified, password, proof }),
      };
    }

    // 1. Two valid rows sharing an identifier: newest is selected, older duplicate deleted, both cleared.
    const ok = multiRowFixture([
      { id: "old", identifier, value: "u1", createdAt: new Date(1000), expiresAt: future },
      { id: "new", identifier, value: "u1", createdAt: new Date(2000), expiresAt: future },
    ]);
    await ok.adapter.transaction(async (tx) => {
      await tx.deleteMany({
        model: "verification",
        where: [
          { field: "identifier", value: identifier },
          { field: "id", operator: "ne", value: "new" },
        ],
      });
      await tx.consumeOne({ model: "verification", where: [{ field: "id", value: "new" }] });
      await tx.update({ model: "account", where: [], update: { password: "new" } });
    });
    expect(ok.steps).toEqual([
      "setup",
      "authority",
      "retire-sibling",
      "spend-proof",
      "verify",
      "dedupe:1",
      "consume:new",
      "password",
    ]);
    expect(ok.snapshot()).toEqual({ rows: [], verified: true, password: "new", proof: false });

    // 2. Password failure rolls back duplicate deletion, consumption, proof and verification together.
    const fail = multiRowFixture([
      { id: "old", identifier, value: "u1", createdAt: new Date(1000), expiresAt: future },
      { id: "new", identifier, value: "u1", createdAt: new Date(2000), expiresAt: future },
    ]);
    await expect(
      fail.adapter.transaction(async (tx) => {
        await tx.deleteMany({
          model: "verification",
          where: [
            { field: "identifier", value: identifier },
            { field: "id", operator: "ne", value: "new" },
          ],
        });
        await tx.consumeOne({ model: "verification", where: [{ field: "id", value: "new" }] });
        throw new Error("password write boom");
      }),
    ).rejects.toThrow("password write boom");
    expect(fail.snapshot()).toEqual({
      rows: ["old", "new"],
      verified: false,
      password: "old",
      proof: true,
    });

    // 3. Expired newest row (with an older unexpired row for another user): newest is selected,
    // consumeOne returns null, and rollback keeps rows untouched.
    const expiredNewest = multiRowFixture([
      { id: "old", identifier, value: "u2", createdAt: new Date(1000), expiresAt: future },
      { id: "new", identifier, value: "u1", createdAt: new Date(2000), expiresAt: past },
    ]);
    await expect(
      expiredNewest.adapter.transaction(async (tx) => {
        await tx.deleteMany({
          model: "verification",
          where: [
            { field: "identifier", value: identifier },
            { field: "id", operator: "ne", value: "new" },
          ],
        });
        const consumed = await tx.consumeOne({
          model: "verification",
          where: [{ field: "id", value: "new" }],
        });
        if (!consumed) throw new Error("EXPIRED_NEWEST");
      }),
    ).rejects.toThrow("EXPIRED_NEWEST");
    expect(expiredNewest.snapshot().rows).toEqual(["old", "new"]);
  });

  it("Better Auth 1.7.29 transactional deleteMany on user rolls back raw cascade and delegates to AccountRemovalExecutor", async () => {
    const events: string[] = [];
    let authorityHeld = false;
    let sessionsDeleted = false;
    let accountsDeleted = false;
    let rawUserDeleted = false;
    const tx = {
      bootstrapState: { findUnique: async () => ({ completedAt: new Date() }) },
      knowledgeBase: { count: async () => 0 },
      $queryRaw: async () => [],
      $executeRaw: async (sql: TemplateStringsArray) => {
        if (sql.join("").includes("pg_advisory_xact_lock")) {
          authorityHeld = true;
          events.push("lock-authority");
        }
        return 0;
      },
      deleteManyRows: async ({ model }: { model: string }) => {
        events.push(`raw-delete:${model}`);
        if (model === "session") sessionsDeleted = true;
        if (model === "account") accountsDeleted = true;
        if (model === "user") rawUserDeleted = true;
        return { count: 1 };
      },
    };
    const adapter = createBootstrapDatabaseAdapter({
      ...tx,
      $transaction: async (run: (c: typeof tx) => Promise<unknown>) => {
        const snapSessions = sessionsDeleted;
        const snapAccounts = accountsDeleted;
        try {
          const out = await run(tx);
          authorityHeld = false;
          events.push("tx-commit");
          return out;
        } catch (error) {
          sessionsDeleted = snapSessions;
          accountsDeleted = snapAccounts;
          authorityHeld = false;
          events.push("tx-rollback");
          throw error;
        }
      },
    } as never)({} as never);

    try {
      // 1. Registered executor runs AFTER the raw cascade rolls back (no authority deadlock).
      const executed: string[] = [];
      registerAccountRemovalExecutor(async (userId) => {
        expect(authorityHeld).toBe(false);
        events.push(`executor:${userId}`);
        executed.push(userId);
      });
      await adapter.transaction(async (trx) => {
        await trx.deleteMany({ model: "session", where: [{ field: "userId", value: "u1" }] });
        await trx.deleteMany({ model: "account", where: [{ field: "userId", value: "u1" }] });
        await trx.deleteMany({ model: "user", where: [{ field: "id", value: "u1" }] });
      });
      expect(executed).toEqual(["u1"]);
      expect(rawUserDeleted).toBe(false);
      expect(events).toEqual([
        "tx-commit", // persistBootstrapAdoption
        "lock-authority",
        "raw-delete:session",
        "raw-delete:account",
        "tx-rollback",
        "executor:u1",
      ]);

      // 2. When executor refuses (e.g. last active admin), sessions and accounts remain intact.
      registerAccountRemovalExecutor(async () => {
        throw new Error("LAST_ACTIVE_ADMIN");
      });
      await expect(
        adapter.transaction(async (trx) => {
          await trx.deleteMany({ model: "session", where: [{ field: "userId", value: "admin1" }] });
          await trx.deleteMany({ model: "account", where: [{ field: "userId", value: "admin1" }] });
          await trx.deleteMany({ model: "user", where: [{ field: "id", value: "admin1" }] });
        }),
      ).rejects.toThrow("LAST_ACTIVE_ADMIN");
      expect(sessionsDeleted).toBe(false);
      expect(accountsDeleted).toBe(false);
      expect(rawUserDeleted).toBe(false);

      // 3. Non-exact user selectors fail closed for both delete and deleteMany.
      for (const badWhere of [
        [],
        [{ field: "id", operator: "ne", value: "u1" }],
        [{ field: "id", mode: "insensitive", value: "u1" }],
        [{ field: "id", connector: "OR", value: "u1" }],
        [
          { field: "id", value: "u1" },
          { field: "role", value: "user" },
        ],
      ]) {
        await expect(adapter.delete({ model: "user", where: badWhere })).rejects.toThrow(
          "User deletion requires an exact user id",
        );
        await expect(adapter.deleteMany({ model: "user", where: badWhere })).rejects.toThrow(
          "User deletion requires an exact user id",
        );
      }
    } finally {
      resetAccountRemovalExecutorForTests();
    }
  });

  it("an outer consumeOne also runs admission in one centrally admitted transaction", async () => {
    const f = resetPrisma();
    await withLockSlot(() => f.adapter.consumeOne({ model: "verification", where: [] }), {
      nested: 1,
    });
    expect(f.transaction).toHaveBeenCalledOnce();
    expect(f.steps).toEqual([
      "begin",
      "setup",
      "authority",
      "retire-sibling",
      "spend-proof",
      "verify",
      "consume",
      "commit",
    ]);
  });
});

describe("bound activation transactions", () => {
  function activationPrisma({ active = false, credential = true } = {}) {
    const steps: string[] = [];
    let state = {
      verified: active,
      password: credential ? "old" : null,
      linked: false,
      links: true,
    };
    const tx = {
      bootstrapState: { findUnique: async () => ({ completedAt: new Date() }) },
      $queryRaw: async () => [],
      $executeRaw: async (sql: TemplateStringsArray, ...values: unknown[]) => {
        if (sql.join("").includes("pg_advisory_xact_lock")) {
          steps.push(typeof values[0] === "number" ? "authority" : String(values[0]));
        }
        return 0;
      },
      $executeRawUnsafe: async (sql: string) => {
        if (sql.startsWith('UPDATE "mcp_personal_token"')) steps.push("revoke");
        return 0;
      },
      user: {
        findUnique: async () => ({
          emailVerified: state.verified,
          accounts: state.linked
            ? [{ providerId: "sso" }]
            : credential
              ? [{ providerId: "credential" }]
              : [],
          sessions: [],
        }),
      },
      account: {
        updateMany: async () => {
          steps.push("clear-password");
          state.password = null;
          return { count: 1 };
        },
      },
      deviceCode: { deleteMany: async () => ({ count: 0 }) },
      session: { deleteMany: async () => ({ count: 0 }) },
      verification: {
        deleteMany: async () => {
          steps.push("delete-links");
          state.links = false;
          return { count: 1 };
        },
      },
      findRow: vi.fn(async () => ({ id: "InviteA" })),
      updateRow: vi.fn(async () => {
        steps.push("verify");
        state.verified = true;
        return { id: "InviteA", emailVerified: true };
      }),
      insertAccount: async () => {
        steps.push("insert-idp");
        state.linked = true;
        return { id: "idp" };
      },
    };
    const transaction = vi.fn(async (run: (client: typeof tx) => Promise<unknown>) => {
      const before = { ...state };
      steps.push("begin");
      try {
        const result = await run(tx);
        steps.push("commit");
        return result;
      } catch (error) {
        state = before;
        steps.push("rollback");
        throw error;
      }
    });
    const adapter = createBootstrapDatabaseAdapter({ ...tx, $transaction: transaction } as never)(
      {},
    );
    return { adapter, tx, transaction, steps, state: () => state };
  }

  for (const method of ["update", "updateMany"] as const) {
    for (const where of [
      [],
      [{ field: "name", value: "InviteA" }],
      [{ field: "id", value: "InviteA", operator: "ne" }],
      [{ field: "id", value: "InviteA", mode: "insensitive" }],
      [{ field: "email", value: "invite@example.test", mode: "insensitive" }],
      [{ field: "email", value: ["invite@example.test"] }],
      [{ field: "id", value: ["InviteA"] }],
      [{ field: "id", value: "" }],
      [
        { field: "id", value: "InviteA" },
        { field: "email", value: "invite@example.test" },
      ],
      { id: "InviteA" },
    ]) {
      it(`${method} refuses unsupported selector ${JSON.stringify(where)} before lookup/checkout`, async () => {
        const f = activationPrisma();
        await expect(async () =>
          f.adapter[method]({ model: "user", where, update: { emailVerified: true } }),
        ).rejects.toThrow("Activation requires an exact user selector");
        expect(f.transaction).not.toHaveBeenCalled();
        expect(f.tx.findRow).not.toHaveBeenCalled();
        expect(f.tx.updateRow).not.toHaveBeenCalled();
      });
    }
    for (const field of ["id", "email"]) {
      it(`${method} verifies using exact ${field} with password -> setup -> authority on one client`, async () => {
        const f = activationPrisma();
        await f.adapter[method]({
          model: "user",
          where: [{ field, value: "InviteA", operator: "eq", mode: "sensitive" }],
          update: { emailVerified: true },
        });
        expect(f.steps).toEqual([
          "begin",
          "password-write:InviteA",
          "set-password-link:InviteA",
          "authority",
          "verify",
          "delete-links",
          "commit",
        ]);
        expect(f.transaction).toHaveBeenCalledOnce();
        expect(f.state().links).toBe(false);
      });
    }
  }

  it("failed verification rolls back its link retirement and retries", async () => {
    const f = activationPrisma();
    const write = (tx: typeof f.adapter) =>
      tx.update({
        model: "user",
        where: [{ field: "id", value: "InviteA" }],
        update: { emailVerified: true },
      });
    await expect(
      f.adapter.transaction(async (tx) => {
        await write(tx);
        throw new Error("failed write");
      }),
    ).rejects.toThrow("failed write");
    expect(f.state()).toMatchObject({ verified: false, links: true });
    await f.adapter.transaction(write);
    expect(f.state()).toMatchObject({ verified: true, links: false });
  });

  it("reports real transactions to pinned Better Auth, discards failed hooks and flushes successful hooks after release", async () => {
    const f = activationPrisma();
    const hook = vi.fn(async () => {
      const acquired = tryAcquireSlots();
      expect(acquired).not.toBe(false);
      if (acquired) releaseSlots();
    });
    const write = async () => {
      await queueAfterTransactionHook(hook);
      throw new Error("rolled back");
    };
    await expect(runWithTransaction(f.adapter as never, write)).rejects.toThrow("rolled back");
    expect(hook).not.toHaveBeenCalled();
    await runWithTransaction(f.adapter as never, () => queueAfterTransactionHook(hook));
    expect(hook).toHaveBeenCalledOnce();
  });

  it.each([true, false])(
    "clears pending invite (credential=%s) before IdP insert and completes sweep after commit",
    async (credential) => {
      activationSweep.mockClear();
      const f = activationPrisma({ credential });
      activationSweep.mockImplementationOnce(async () => {
        f.steps.push("post-sweep");
        expect(f.state().password).toBeNull();
      });
      await f.adapter.create({ model: "account", data: { userId: "InviteA", providerId: "sso" } });
      expect(f.steps).toEqual([
        "begin",
        "password-write:InviteA",
        "set-password-link:InviteA",
        "authority",
        "clear-password",
        "revoke",
        "insert-idp",
        "delete-links",
        "commit",
        "post-sweep",
      ]);
      expect(activationSweep).toHaveBeenCalledExactlyOnceWith("InviteA");
    },
  );

  it("does not clear active SSO credentials", async () => {
    activationSweep.mockClear();
    const f = activationPrisma({ active: true });
    await f.adapter.create({ model: "account", data: { userId: "InviteA", providerId: "sso" } });
    expect(f.state().password).toBe("old");
    expect(f.steps).not.toContain("clear-password");
    expect(activationSweep).not.toHaveBeenCalled();
  });

  it("nested IdP insertion uses the same client, rolls back clearing, and sweeps only after successful commit", async () => {
    activationSweep.mockClear();
    const f = activationPrisma();
    const create = (tx: typeof f.adapter) =>
      tx.create({ model: "account", data: { userId: "InviteA", providerId: "sso" } });
    await expect(
      f.adapter.transaction(async (tx) => {
        await create(tx);
        throw new Error("IdP insert failed");
      }),
    ).rejects.toThrow("IdP insert failed");
    expect(f.state()).toEqual({ verified: false, password: "old", linked: false, links: true });
    expect(activationSweep).not.toHaveBeenCalled();
    await f.adapter.transaction(create);
    expect(f.state()).toEqual({ verified: false, password: null, linked: true, links: false });
    expect(activationSweep).toHaveBeenCalledOnce();
  });

  it("refuses taking activation locks after authority instead of inverting the order", async () => {
    const f = activationPrisma();
    await expect(
      f.adapter.transaction(async (tx) => {
        await tx.deleteMany({ model: "session", where: [] });
        await tx.update({
          model: "user",
          where: [{ field: "id", value: "InviteA" }],
          update: { emailVerified: true },
        });
      }),
    ).rejects.toThrow("Activation cannot acquire password/setup after authority");
    expect(f.steps).not.toContain("password-write:InviteA");
  });

  it("activation reuses the password handler's reserved nested slot at pool minimum three", async () => {
    const f = activationPrisma();
    f.tx.updateRow.mockImplementationOnce(async () => {
      expect(tryAcquireSlots()).toBe(false);
      return { id: "InviteA", emailVerified: true };
    });
    await withLockSlot(
      () =>
        f.adapter.update({
          model: "user",
          where: [{ field: "id", value: "InviteA" }],
          update: { emailVerified: true },
        }),
      { nested: 1 },
    );
    const acquired = tryAcquireSlots(2);
    expect(acquired).toBe(true);
    if (acquired) releaseSlots(2);
  });

  it("fresh OAuth JIT user and account creation reuse the bootstrap transaction without activation locks", async () => {
    envState.SIGNUP_ENABLED = true;
    try {
      const prisma = createFakePrisma();
      const adapter = createBootstrapDatabaseAdapter(prisma)({});
      await adapter.transaction(async (tx) => {
        const user = (await tx.create({ model: "user", data: { email: "jit@example.test" } })) as {
          id: string;
        };
        await tx.create({ model: "account", data: { userId: user.id, providerId: "sso" } });
      });
      expect(prisma.users).toHaveLength(1);
      expect(prisma.state().completedAt).toBeInstanceOf(Date);
    } finally {
      envState.SIGNUP_ENABLED = false;
    }
  });

  it("defers bootstrap completion listeners until the outermost transaction commits", async () => {
    const listener = vi.fn();
    const unregister = registerBootstrapCompletionListener(listener);
    try {
      const prisma = createFakePrisma();
      const adapter = createBootstrapDatabaseAdapter(prisma)({});

      await expect(
        adapter.transaction(async (tx) => {
          await tx.create({ model: "user", data: { email: MATCH } });
          // Must not fire before commit in case a later statement rolls back.
          expect(listener).not.toHaveBeenCalled();
          throw new Error("OAuth account insert failed");
        }),
      ).rejects.toThrow("OAuth account insert failed");

      expect(prisma.users).toHaveLength(0);
      expect(prisma.state().completedAt).toBeNull();
      expect(listener).not.toHaveBeenCalled();

      await adapter.transaction(async (tx) => {
        await tx.create({ model: "user", data: { email: MATCH } });
        expect(listener).not.toHaveBeenCalled();
      });

      expect(prisma.users).toHaveLength(1);
      expect(prisma.state().completedAt).toBeInstanceOf(Date);
      expect(listener).toHaveBeenCalledTimes(1);
    } finally {
      unregister();
    }
  });
});
