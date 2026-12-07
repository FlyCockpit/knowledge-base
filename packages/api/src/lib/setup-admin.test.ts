vi.mock("@knowledge-base/env/shared", () => ({ env: { DATABASE_POOL_MAX: 10 } }));

import { createHash } from "node:crypto";
import type { MockInstance } from "vitest";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@knowledge-base/db", async () => {
  const { mockDeep } = await import("vitest-mock-extended");
  return { default: mockDeep() };
});
const policy = {
  nodeEnv: "production",
  adminEmail: "owner@example.com" as string | undefined,
};
vi.mock("@knowledge-base/env/server", () => ({
  env: {
    BETTER_AUTH_URL: "https://app.example.com",
    get NODE_ENV() {
      return policy.nodeEnv;
    },
  },
  get ADMIN_EMAIL() {
    return policy.adminEmail;
  },
  SIGNUP_ENABLED: false,
}));
const hashPassword = vi.fn(async (password: string) => `hashed:${password}`);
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
const lockIdentityAuthority = vi.fn(async () => {});
vi.mock("@knowledge-base/db/authority-lock", () => ({ lockIdentityAuthority }));
const recordTwoFactorGraceStartAtCreation = vi.fn(async () => {});
vi.mock("@knowledge-base/auth/ban", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  recordTwoFactorGraceStartAtCreation,
}));

const { default: prisma } = await import("@knowledge-base/db");
const {
  BOOTSTRAP_TOKEN_IDENTIFIER,
  BOOTSTRAP_TOKEN_TTL_SECONDS,
  bootstrapAdminName,
  bootstrapSetupUrl,
  claimBootstrapAdmin,
  claimSetupLink,
  hasActiveBootstrapToken,
  issueBootstrapTokenIfNeeded,
  issueSetupLink,
  setupTokenIdentifier,
  verifyBootstrapTokenDigest,
} = await import("./setup-admin");

const db = prisma as unknown as {
  $transaction: MockInstance;
  $executeRaw: MockInstance;
  $executeRawUnsafe: MockInstance;
  $queryRaw: MockInstance;
  bootstrapState: { findUnique: MockInstance; update: MockInstance };
  user: { findFirst: MockInstance; findUnique: MockInstance; create: MockInstance };
  account: { create: MockInstance };
  verification: { findFirst: MockInstance; deleteMany: MockInstance; create: MockInstance };
};

/** The SQL text of a tagged-template raw call. */
function sqlOf(call: unknown[] | undefined): string {
  const strings = call?.[0] as TemplateStringsArray | undefined;
  return strings ? strings.join("?") : "";
}

/** First invocation order of each mock. */
function order(...mocks: MockInstance[]): number[] {
  return mocks.map((mock) => mock.mock.invocationCallOrder[0] ?? -1);
}

const NOW = new Date("2026-11-23T12:00:00Z");
const TTL = 3600;
const issue = (email = "owner@example.com") => issueSetupLink(email, { ttlSeconds: TTL, now: NOW });
const bootstrapDone = () =>
  db.bootstrapState.findUnique.mockResolvedValue({ completedAt: new Date("2026-01-01") });
const liveLink = (email = "owner@example.com") =>
  db.verification.findFirst.mockResolvedValue({ id: "v1", value: email });

beforeEach(() => {
  vi.clearAllMocks();
  policy.nodeEnv = "production";
  policy.adminEmail = "owner@example.com";
  db.$transaction.mockImplementation(async (operation: (tx: unknown) => unknown) => operation(db));
  db.$executeRaw.mockResolvedValue(1);
  db.$executeRawUnsafe.mockResolvedValue(1);
  db.$queryRaw.mockResolvedValue([]);
  db.bootstrapState.findUnique.mockResolvedValue({ completedAt: null });
  db.bootstrapState.update.mockResolvedValue({});
  db.user.findFirst.mockResolvedValue(null);
  db.user.findUnique.mockResolvedValue(null);
  db.user.create.mockResolvedValue({ id: "new-admin" });
  db.account.create.mockResolvedValue({ id: "acc" });
  db.verification.findFirst.mockResolvedValue(null);
  db.verification.deleteMany.mockResolvedValue({ count: 0 });
  db.verification.create.mockResolvedValue({ id: "v1" });
});

describe("issueSetupLink", () => {
  it("writes no user, only the hash of a one-hour setup token naming the address", async () => {
    const result = await issue();

    expect(result.kind).toBe("ready");
    expect(db.user.create).not.toHaveBeenCalled();
    expect(db.account.create).not.toHaveBeenCalled();
    expect(db.bootstrapState.update).not.toHaveBeenCalled();
    if (result.kind !== "ready") throw new Error("expected ready");
    const link = new URL(result.url);
    expect(`${link.origin}${link.pathname}`).toBe("https://app.example.com/en-US/reset-password");
    expect(link.searchParams.get("setup")).toBe("1");
    const token = link.searchParams.get("token") ?? "";
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const written = db.verification.create.mock.calls[0]?.[0].data;
    // Only the hash is stored, under a prefix no Better-Auth endpoint reads.
    expect(written).toEqual({
      identifier: `setup-admin:${createHash("sha256").update(token).digest("base64url")}`,
      value: "owner@example.com",
      expiresAt: new Date(NOW.getTime() + TTL * 1000),
    });
    expect(written.identifier).not.toContain(token);
    expect(result.expiresAt).toEqual(written.expiresAt);
    expect(result.email).toBe("owner@example.com");
  });

  it("replaces every earlier link: one live link at a time", async () => {
    await issue();
    expect(db.verification.deleteMany).toHaveBeenCalledWith({
      where: { identifier: { startsWith: "setup-admin:" } },
    });
    const [deleted, created] = order(db.verification.deleteMany, db.verification.create);
    expect(deleted).toBeLessThan(created ?? 0);
  });

  it("decides under the BootstrapState row lock", async () => {
    await issue();
    expect(sqlOf(db.$executeRaw.mock.calls[0])).toContain("INSERT INTO bootstrap_state");
    expect(sqlOf(db.$queryRaw.mock.calls[0])).toContain("FOR UPDATE");
    const [locked, written] = order(db.$queryRaw, db.verification.create);
    expect(locked).toBeLessThan(written ?? 0);
  });

  it("is closed for good once bootstrap completed", async () => {
    bootstrapDone();
    expect(await issue()).toEqual({ kind: "bootstrap_complete" });
    expect(db.verification.create).not.toHaveBeenCalled();
    expect(db.verification.deleteMany).not.toHaveBeenCalled();
  });

  it("adopts users of a database without a completed singleton and refuses", async () => {
    db.user.findFirst.mockResolvedValue({ id: "existing" });
    expect(await issue()).toEqual({ kind: "bootstrap_complete" });
    expect(db.bootstrapState.update).toHaveBeenCalledWith({
      where: { id: "singleton" },
      data: { completedAt: expect.any(Date), userId: "existing" },
    });
    expect(db.verification.create).not.toHaveBeenCalled();
  });

  it("in production admits only the ADMIN_EMAIL identity", async () => {
    expect(await issue("someone@example.com")).toEqual({ kind: "email_not_allowed" });
    policy.adminEmail = undefined;
    expect(await issue("owner@example.com")).toEqual({ kind: "email_not_allowed" });
    expect(db.verification.create).not.toHaveBeenCalled();
  });

  it("outside production admits any address, like the first sign-up", async () => {
    policy.nodeEnv = "development";
    policy.adminEmail = undefined;
    expect((await issue("dev@example.com")).kind).toBe("ready");
    expect(db.verification.create.mock.calls[0]?.[0].data.value).toBe("dev@example.com");
  });
});

describe("claimSetupLink", () => {
  const claim = (overrides: Partial<Parameters<typeof claimSetupLink>[0]> = {}) =>
    claimSetupLink({ token: "tok", newPassword: "correct horse battery", ...overrides });

  it("creates the admin, its credential account and completes bootstrap in one transaction", async () => {
    liveLink();

    expect(await claim()).toEqual({ kind: "claimed", userId: "new-admin" });

    expect(db.$transaction).toHaveBeenCalledTimes(1);
    expect(db.user.create).toHaveBeenCalledWith({
      data: {
        email: "owner@example.com",
        name: "owner",
        emailVerified: true,
        role: "admin",
      },
      select: { id: true },
    });
    expect(db.account.create).toHaveBeenCalledWith({
      data: {
        userId: "new-admin",
        providerId: "credential",
        accountId: "new-admin",
        password: "hashed:correct horse battery",
      },
      select: { id: true },
    });
    expect(recordTwoFactorGraceStartAtCreation).toHaveBeenCalledWith(
      expect.any(Function),
      "new-admin",
    );
    expect(db.bootstrapState.update).toHaveBeenCalledWith({
      where: { id: "singleton" },
      data: { completedAt: expect.any(Date), userId: "new-admin" },
    });
    expect(db.verification.deleteMany).toHaveBeenCalledWith({
      where: { identifier: { startsWith: "setup-admin:" } },
    });
    expect(db.verification.deleteMany).toHaveBeenCalledWith({
      where: { identifier: BOOTSTRAP_TOKEN_IDENTIFIER },
    });
  });

  it("takes the identity authority lock, then the bootstrap lock, then re-reads the link", async () => {
    liveLink();
    await claim();
    const [authority, bootstrapRow, created] = order(
      lockIdentityAuthority as unknown as MockInstance,
      db.$queryRaw,
      db.user.create,
    );
    expect(authority).toBeLessThan(bootstrapRow ?? 0);
    expect(bootstrapRow).toBeLessThan(created ?? 0);
    // The re-read happens under the bootstrap lock, so a link an issuer
    // replaced while holding that lock is never taken as live.
    const reread = db.verification.findFirst.mock.invocationCallOrder[1] ?? -1;
    expect(bootstrapRow).toBeLessThan(reread);
    // Looked up once before hashing, once more under the locks.
    expect(db.verification.findFirst).toHaveBeenCalledTimes(2);
    expect(db.verification.findFirst).toHaveBeenLastCalledWith({
      where: { identifier: setupTokenIdentifier("tok"), expiresAt: { gt: expect.any(Date) } },
      select: { value: true },
    });
  });

  it("refuses an unknown, expired or replaced link before hashing anything", async () => {
    expect(await claim()).toEqual({ kind: "invalid_token" });
    expect(db.$transaction).not.toHaveBeenCalled();
    expect(db.user.create).not.toHaveBeenCalled();
  });

  it("re-checks expiry with a fresh clock under the locks", async () => {
    db.verification.findFirst.mockResolvedValueOnce({ id: "v1" }).mockResolvedValueOnce(null);
    expect(await claim()).toEqual({ kind: "invalid_token" });
    expect(db.user.create).not.toHaveBeenCalled();
  });

  it("refuses once bootstrap completed, even with a live link", async () => {
    liveLink();
    bootstrapDone();
    expect(await claim()).toEqual({ kind: "invalid_token" });
    expect(db.user.create).not.toHaveBeenCalled();
    expect(db.bootstrapState.update).not.toHaveBeenCalled();
  });

  it("refuses when users already exist (adopted completion)", async () => {
    liveLink();
    db.user.findFirst.mockResolvedValue({ id: "existing" });
    expect(await claim()).toEqual({ kind: "invalid_token" });
    expect(db.user.create).not.toHaveBeenCalled();
  });

  it("refuses when ADMIN_EMAIL changed since the link was issued", async () => {
    liveLink("owner@example.com");
    policy.adminEmail = "new-owner@example.com";
    expect(await claim()).toEqual({ kind: "invalid_token" });
    expect(db.user.create).not.toHaveBeenCalled();
  });

  it("enforces Better-Auth's password length policy", async () => {
    liveLink();
    expect(await claim({ newPassword: "short" })).toEqual({ kind: "password_too_short" });
    expect(await claim({ newPassword: "x".repeat(129) })).toEqual({ kind: "password_too_long" });
    expect(db.$transaction).not.toHaveBeenCalled();
  });

  it("rolls back as invalid when the address was taken under it", async () => {
    liveLink();
    db.user.create.mockRejectedValueOnce(Object.assign(new Error("unique"), { code: "P2002" }));
    expect(await claim()).toEqual({ kind: "invalid_token" });
  });

  it("rethrows any other failure", async () => {
    liveLink();
    db.account.create.mockRejectedValueOnce(new Error("db down"));
    await expect(claim()).rejects.toThrow("db down");
  });
});

describe("bootstrapAdminName", () => {
  it("uses the local part, bounded, with a fallback", () => {
    expect(bootstrapAdminName("owner@example.com")).toBe("owner");
    expect(bootstrapAdminName("@example.com")).toBe("Admin");
    expect(bootstrapAdminName(`${"a".repeat(150)}@example.com`)).toHaveLength(100);
  });
});

describe("verifyBootstrapTokenDigest", () => {
  const token = "a".repeat(43);
  const digest = createHash("sha256").update(token, "utf8").digest("hex");

  it("accepts an exact matching token digest and rejects wrong, empty, or malformed values", () => {
    expect(verifyBootstrapTokenDigest(token, digest)).toBe(true);
    expect(verifyBootstrapTokenDigest(`${"a".repeat(42)}b`, digest)).toBe(false);
    expect(verifyBootstrapTokenDigest("", digest)).toBe(false);
    expect(verifyBootstrapTokenDigest("a".repeat(257), digest)).toBe(false);
    expect(verifyBootstrapTokenDigest(token, null)).toBe(false);
    expect(verifyBootstrapTokenDigest(token, "not-a-hex-digest")).toBe(false);
    expect(verifyBootstrapTokenDigest(123, digest)).toBe(false);
  });
});

describe("hasActiveBootstrapToken", () => {
  it("checks for an unexpired singleton bootstrap token", async () => {
    expect(await hasActiveBootstrapToken(NOW)).toBe(false);
    db.verification.findFirst.mockResolvedValueOnce({ id: "v1" });
    expect(await hasActiveBootstrapToken(NOW)).toBe(true);
    expect(db.verification.findFirst).toHaveBeenLastCalledWith({
      where: { identifier: BOOTSTRAP_TOKEN_IDENTIFIER, expiresAt: { gt: NOW } },
      orderBy: { createdAt: "desc" },
      select: { id: true },
    });
  });
});

describe("issueBootstrapTokenIfNeeded", () => {
  it("stores only the SHA-256 hex digest and emits one structured issued event when bootstrap is open", async () => {
    const events: unknown[] = [];
    const result = await issueBootstrapTokenIfNeeded({
      now: NOW,
      log: (event) => events.push(event),
    });

    expect(result).toEqual({
      kind: "issued",
      expiresAt: new Date(NOW.getTime() + BOOTSTRAP_TOKEN_TTL_SECONDS * 1000),
    });
    expect(events).toHaveLength(1);
    const issued = events[0] as {
      event: string;
      token: string;
      setupUrl: string;
      ttlMinutes: number;
    };
    expect(issued.event).toBe("issued");
    expect(issued.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(issued.setupUrl).toBe(bootstrapSetupUrl());
    expect(issued.ttlMinutes).toBe(30);

    const written = db.verification.create.mock.calls[0]?.[0].data;
    expect(written).toEqual({
      identifier: BOOTSTRAP_TOKEN_IDENTIFIER,
      value: createHash("sha256").update(issued.token, "utf8").digest("hex"),
      expiresAt: new Date(NOW.getTime() + BOOTSTRAP_TOKEN_TTL_SECONDS * 1000),
    });
    expect(written.value).not.toContain(issued.token);
    const [deleted, created] = order(db.verification.deleteMany, db.verification.create);
    expect(deleted).toBeLessThan(created ?? 0);
  });

  it("stays silent and purges leftover tokens once bootstrap is complete or users exist", async () => {
    bootstrapDone();
    const events: unknown[] = [];
    expect(await issueBootstrapTokenIfNeeded({ log: (e) => events.push(e) })).toEqual({
      kind: "admin_exists",
    });
    expect(events).toEqual([]);
    expect(db.verification.create).not.toHaveBeenCalled();
    expect(db.verification.deleteMany).toHaveBeenCalledWith({
      where: { identifier: BOOTSTRAP_TOKEN_IDENTIFIER },
    });

    vi.clearAllMocks();
    db.$transaction.mockImplementation(async (operation: (tx: unknown) => unknown) =>
      operation(db),
    );
    db.bootstrapState.findUnique.mockResolvedValue({ completedAt: null });
    db.user.findFirst.mockResolvedValue({ id: "existing-user" });
    expect(await issueBootstrapTokenIfNeeded({ log: (e) => events.push(e) })).toEqual({
      kind: "admin_exists",
    });
    expect(events).toEqual([]);
    expect(db.verification.create).not.toHaveBeenCalled();
  });

  it("emits force-sso recovery guidance without issuing a token when FORCE_SSO is on", async () => {
    const events: unknown[] = [];
    expect(
      await issueBootstrapTokenIfNeeded({ forceSso: true, log: (e) => events.push(e) }),
    ).toEqual({ kind: "force_sso" });
    expect(events).toEqual([{ event: "force-sso" }]);
    expect(db.verification.create).not.toHaveBeenCalled();
    expect(db.verification.deleteMany).toHaveBeenCalledWith({
      where: { identifier: BOOTSTRAP_TOKEN_IDENTIFIER },
    });
  });
});

describe("claimBootstrapAdmin", () => {
  const TOKEN = "B".repeat(43);
  const DIGEST = createHash("sha256").update(TOKEN, "utf8").digest("hex");
  const FUTURE = new Date(NOW.getTime() + 60_000);
  const PAST = new Date(NOW.getTime() - 1_000);

  const claimBoot = (overrides: Partial<Parameters<typeof claimBootstrapAdmin>[0]> = {}) =>
    claimBootstrapAdmin({
      token: TOKEN,
      name: "  Primary Admin  ",
      email: "  Owner@Example.COM ",
      password: "correct horse battery staple",
      locale: "es-MX",
      adminEmail: undefined,
      clock: () => NOW,
      ...overrides,
    });

  it("verifies token digest before hashing or touching locks", async () => {
    db.verification.findFirst.mockResolvedValueOnce({ value: DIGEST, expiresAt: FUTURE });
    expect(await claimBoot({ token: "wrong-token" })).toEqual({ kind: "invalid_token" });
    expect(hashPassword).not.toHaveBeenCalled();
    expect(db.$transaction).not.toHaveBeenCalled();

    db.verification.findFirst.mockResolvedValueOnce({ value: DIGEST, expiresAt: PAST });
    expect(await claimBoot()).toEqual({ kind: "invalid_token" });
    expect(hashPassword).not.toHaveBeenCalled();
  });

  it("creates verified admin, starts 2FA grace, completes BootstrapState, and purges all bootstrap tokens under lock order", async () => {
    db.verification.findFirst.mockResolvedValue({ value: DIGEST, expiresAt: FUTURE });

    expect(await claimBoot()).toEqual({ kind: "claimed", userId: "new-admin" });

    const [authority, bootstrapRow, created] = order(
      lockIdentityAuthority as unknown as MockInstance,
      db.$queryRaw,
      db.user.create,
    );
    expect(authority).toBeLessThan(bootstrapRow ?? 0);
    expect(bootstrapRow).toBeLessThan(created ?? 0);
    expect(db.user.create).toHaveBeenCalledWith({
      data: {
        email: "owner@example.com",
        name: "Primary Admin",
        emailVerified: true,
        role: "admin",
        locale: "es-MX",
      },
      select: { id: true },
    });
    expect(recordTwoFactorGraceStartAtCreation).toHaveBeenCalledWith(
      expect.any(Function),
      "new-admin",
    );
    expect(db.account.create).toHaveBeenCalledWith({
      data: {
        userId: "new-admin",
        providerId: "credential",
        accountId: "new-admin",
        password: "hashed:correct horse battery staple",
      },
      select: { id: true },
    });
    expect(db.bootstrapState.update).toHaveBeenCalledWith({
      where: { id: "singleton" },
      data: { completedAt: NOW, userId: "new-admin" },
    });
    expect(db.verification.deleteMany).toHaveBeenCalledWith({
      where: { identifier: BOOTSTRAP_TOKEN_IDENTIFIER },
    });
    expect(db.verification.deleteMany).toHaveBeenCalledWith({
      where: { identifier: { startsWith: "setup-admin:" } },
    });
  });

  it("enforces ADMIN_EMAIL when set without burning the token on mismatch", async () => {
    db.verification.findFirst.mockResolvedValue({ value: DIGEST, expiresAt: FUTURE });
    expect(
      await claimBoot({ email: "other@example.com", adminEmail: "owner@example.com" }),
    ).toEqual({ kind: "email_not_allowed" });
    expect(db.user.create).not.toHaveBeenCalled();
    expect(db.verification.deleteMany).not.toHaveBeenCalled();
  });

  it("refuses once bootstrap completed and purges leftover tokens", async () => {
    db.verification.findFirst.mockResolvedValue({ value: DIGEST, expiresAt: FUTURE });
    bootstrapDone();
    expect(await claimBoot()).toEqual({ kind: "invalid_token" });
    expect(db.user.create).not.toHaveBeenCalled();
    expect(db.verification.deleteMany).toHaveBeenCalledWith({
      where: { identifier: BOOTSTRAP_TOKEN_IDENTIFIER },
    });
    expect(db.verification.deleteMany).toHaveBeenCalledWith({
      where: { identifier: { startsWith: "setup-admin:" } },
    });
  });

  it("enforces password policy without burning the token", async () => {
    db.verification.findFirst.mockResolvedValue({ value: DIGEST, expiresAt: FUTURE });
    expect(await claimBoot({ password: "short" })).toEqual({ kind: "password_too_short" });
    expect(await claimBoot({ password: "x".repeat(129) })).toEqual({ kind: "password_too_long" });
    expect(db.$transaction).not.toHaveBeenCalled();
  });

  it("returns email_taken on unique violation without promoting", async () => {
    db.verification.findFirst.mockResolvedValue({ value: DIGEST, expiresAt: FUTURE });
    db.user.create.mockRejectedValueOnce(Object.assign(new Error("unique"), { code: "P2002" }));
    expect(await claimBoot()).toEqual({ kind: "email_taken" });
  });
});
