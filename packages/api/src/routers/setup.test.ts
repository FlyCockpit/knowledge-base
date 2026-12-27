import type { LogRecord } from "@knowledge-base/env/log";
import { createRouterClient, ORPCError } from "@orpc/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { Context } from "../context";

vi.mock("@knowledge-base/db", async () => {
  const { mockDeep } = await import("vitest-mock-extended");
  return { default: mockDeep() };
});
const env = vi.hoisted(
  () => ({}) as { SETUP_KEY?: { reveal(): string }; FORCE_SSO?: boolean; ADMIN_EMAIL?: string },
);
vi.mock("@knowledge-base/env/server", () => ({
  env,
  get FORCE_SSO() {
    return env.FORCE_SSO === true;
  },
  get ADMIN_EMAIL() {
    return env.ADMIN_EMAIL;
  },
}));
const claimSetupLink = vi.hoisted(() => vi.fn());
const claimBootstrapAdmin = vi.hoisted(() => vi.fn());
vi.mock("../lib/setup-admin", () => ({
  BOOTSTRAP_TOKEN_MAX_LENGTH: 256,
  claimSetupLink,
  claimBootstrapAdmin,
}));
const consumeBudget = vi.hoisted(() => vi.fn());
const consumeBootstrapBudget = vi.hoisted(() => vi.fn());
const budgetOptions = vi.hoisted(() => [] as Array<{ keyPrefix: string; points: number }>);
vi.mock("../lib/procedure-budget", () => ({
  createProcedureBudget: (opts: { keyPrefix: string; points: number }) => {
    budgetOptions.push(opts);
    return opts.keyPrefix === "rl:setup-bootstrap" ? consumeBootstrapBudget : consumeBudget;
  },
}));

const { captureLog } = await import("@knowledge-base/env/log");
const { setupRouter } = await import("./setup");

const anonymous: Context = { session: null, clientIp: "203.0.113.9" };
const client = createRouterClient(setupRouter, { context: anonymous });
const input = { token: "tok", newPassword: "a-long-new-password" };

function code(error: unknown): string | undefined {
  return error instanceof ORPCError ? error.code : undefined;
}

let records: LogRecord[];
let restoreLog: () => void;

beforeEach(() => {
  vi.clearAllMocks();
  env.SETUP_KEY = { reveal: () => "k".repeat(32) };
  env.FORCE_SSO = false;
  env.ADMIN_EMAIL = undefined;
  consumeBudget.mockResolvedValue(undefined);
  consumeBootstrapBudget.mockResolvedValue(undefined);
  ({ records, restore: restoreLog } = captureLog());
});

afterEach(() => restoreLog());

function audits() {
  return records
    .filter((record) => record.site === "setup.first-admin-claim")
    .map(({ reason, userId }) => (userId ? { reason, userId } : { reason }));
}

function bootstrapAudits() {
  return records
    .filter((record) => record.site === "setup.bootstrap-first-admin")
    .map(({ reason, userId }) => (userId ? { reason, userId } : { reason }));
}

describe("setup.claimFirstAdmin", () => {
  it("does not exist while SETUP_KEY is unset, so removing the key kills unspent links", async () => {
    delete env.SETUP_KEY;
    await expect(client.claimFirstAdmin(input)).rejects.toSatisfy(
      (error) => code(error) === "NOT_FOUND",
    );
    expect(claimSetupLink).not.toHaveBeenCalled();
    expect(consumeBudget).not.toHaveBeenCalled();
  });

  it("is a 404 before any input validation while SETUP_KEY is unset", async () => {
    delete env.SETUP_KEY;
    const malformed = { token: 42 } as unknown as typeof input;
    await expect(client.claimFirstAdmin(malformed)).rejects.toSatisfy(
      (error) => code(error) === "NOT_FOUND",
    );
    expect(records).toEqual([]);
  });

  it("charges and audits a malformed call before rejecting it", async () => {
    for (const malformed of [{ token: 42 }, { token: "", newPassword: "x" }, null]) {
      await expect(client.claimFirstAdmin(malformed as unknown as typeof input)).rejects.toSatisfy(
        (error) => code(error) === "BAD_REQUEST",
      );
    }
    expect(consumeBudget).toHaveBeenCalledTimes(3);
    expect(claimSetupLink).not.toHaveBeenCalled();
    expect(audits()).toEqual(Array(3).fill({ reason: "invalid_request" }));
  });

  it("works anonymously: the link's token is the credential", async () => {
    claimSetupLink.mockResolvedValue({ kind: "claimed", userId: "u1" });
    expect(await client.claimFirstAdmin(input)).toEqual({ success: true });
    expect(claimSetupLink).toHaveBeenCalledWith(input);
    expect(audits()).toEqual([{ reason: "claimed", userId: "u1" }]);
    // Never the token or the password.
    const text = JSON.stringify(records);
    expect(text).not.toContain('"tok"');
    expect(text).not.toContain("a-long-new-password");
  });

  it("refuses under FORCE_SSO, leaving the link unspent, and audits it", async () => {
    env.FORCE_SSO = true;
    await expect(client.claimFirstAdmin(input)).rejects.toSatisfy(
      (error) => code(error) === "CONFLICT",
    );
    expect(claimSetupLink).not.toHaveBeenCalled();
    expect(audits()).toEqual([{ reason: "password_signin_disabled" }]);
  });

  it("answers SETUP_LINK_INVALID for a dead link", async () => {
    claimSetupLink.mockResolvedValue({ kind: "invalid_token" });
    await expect(client.claimFirstAdmin(input)).rejects.toSatisfy(
      (error) => code(error) === "SETUP_LINK_INVALID",
    );
    expect(audits()).toEqual([{ reason: "invalid_token" }]);
  });

  it("answers SETUP_EMAIL_TAKEN (409) when the address already has an account, and audits it", async () => {
    claimSetupLink.mockResolvedValue({ kind: "email_taken" });
    await expect(client.claimFirstAdmin(input)).rejects.toSatisfy(
      (error) =>
        error instanceof ORPCError && error.code === "SETUP_EMAIL_TAKEN" && error.status === 409,
    );
    expect(audits()).toEqual([{ reason: "email_taken" }]);
  });

  it("answers BAD_REQUEST for a password outside the policy", async () => {
    claimSetupLink.mockResolvedValue({ kind: "password_too_short" });
    await expect(client.claimFirstAdmin(input)).rejects.toSatisfy(
      (error) => code(error) === "BAD_REQUEST",
    );
  });

  it("charges the per-IP budget before the lookup and hash, and audits a refusal", async () => {
    consumeBudget.mockRejectedValue(new ORPCError("TOO_MANY_REQUESTS"));
    await expect(client.claimFirstAdmin(input)).rejects.toSatisfy(
      (error) => code(error) === "TOO_MANY_REQUESTS",
    );
    expect(consumeBudget).toHaveBeenCalledWith("203.0.113.9");
    expect(claimSetupLink).not.toHaveBeenCalled();
    expect(audits()).toEqual([{ reason: "rate_limited" }]);
  });

  it("audits an internal failure", async () => {
    claimSetupLink.mockRejectedValue(new Error("db down"));
    await expect(client.claimFirstAdmin(input)).rejects.toThrow();
    expect(audits()).toEqual([{ reason: "error" }]);
  });
});

describe("setup.bootstrapFirstAdmin", () => {
  const bootInput = {
    token: "secret-boot-token-value-43-chars-aaaaaaaaaa",
    name: "Primary Admin",
    email: "Admin@Example.COM",
    password: "a-very-long-secret-password",
    locale: "en-US",
  };

  it("configures a dedicated fail-closed rl:setup-bootstrap budget (5 / 15m)", () => {
    expect(budgetOptions).toContainEqual(
      expect.objectContaining({
        keyPrefix: "rl:setup-bootstrap",
        points: 5,
        durationSeconds: 15 * 60,
        blockDurationSeconds: 15 * 60,
        failClosed: true,
      }),
    );
  });

  it("charges the rate budget first and audits rate_limited without touching claimBootstrapAdmin", async () => {
    consumeBootstrapBudget.mockRejectedValueOnce(new ORPCError("TOO_MANY_REQUESTS"));
    await expect(client.bootstrapFirstAdmin(bootInput)).rejects.toSatisfy(
      (error) => code(error) === "TOO_MANY_REQUESTS",
    );
    expect(consumeBootstrapBudget).toHaveBeenCalledWith("203.0.113.9");
    expect(claimBootstrapAdmin).not.toHaveBeenCalled();
    expect(bootstrapAudits()).toEqual([{ reason: "rate_limited" }]);
  });

  it("refuses under FORCE_SSO with CONFLICT and audits password_signin_disabled", async () => {
    env.FORCE_SSO = true;
    await expect(client.bootstrapFirstAdmin(bootInput)).rejects.toSatisfy(
      (error) => code(error) === "CONFLICT",
    );
    expect(claimBootstrapAdmin).not.toHaveBeenCalled();
    expect(bootstrapAudits()).toEqual([{ reason: "password_signin_disabled" }]);
  });

  it("rejects malformed input with BAD_REQUEST after charging the budget", async () => {
    await expect(
      client.bootstrapFirstAdmin({ ...bootInput, email: "not-an-email" }),
    ).rejects.toSatisfy((error) => code(error) === "BAD_REQUEST");
    expect(consumeBootstrapBudget).toHaveBeenCalledTimes(1);
    expect(claimBootstrapAdmin).not.toHaveBeenCalled();
    expect(bootstrapAudits()).toEqual([{ reason: "invalid_request" }]);
  });

  it("creates the admin anonymously even when SETUP_KEY is unset and logs zero secrets", async () => {
    delete env.SETUP_KEY;
    env.ADMIN_EMAIL = "admin@example.com";
    claimBootstrapAdmin.mockResolvedValueOnce({ kind: "claimed", userId: "admin-1" });

    expect(await client.bootstrapFirstAdmin(bootInput)).toEqual({ success: true });
    expect(claimBootstrapAdmin).toHaveBeenCalledWith({
      token: bootInput.token,
      name: "Primary Admin",
      email: "admin@example.com",
      password: bootInput.password,
      locale: "en-US",
      adminEmail: "admin@example.com",
    });
    expect(bootstrapAudits()).toEqual([{ reason: "claimed", userId: "admin-1" }]);
    const serialized = JSON.stringify(records);
    expect(serialized).not.toContain(bootInput.token);
    expect(serialized).not.toContain(bootInput.password);
    expect(serialized).not.toContain("admin@example.com");
    expect(serialized).not.toContain("Primary Admin");
  });

  it.each([
    ["invalid_token", "BOOTSTRAP_TOKEN_INVALID", 400],
    ["email_not_allowed", "BOOTSTRAP_EMAIL_NOT_ALLOWED", 403],
    ["email_taken", "BOOTSTRAP_EMAIL_TAKEN", 409],
    ["password_too_short", "BAD_REQUEST", 400],
    ["password_too_long", "BAD_REQUEST", 400],
  ] as const)("maps %s to %s (%d)", async (kind, expectedCode, expectedStatus) => {
    claimBootstrapAdmin.mockResolvedValueOnce({ kind });
    await expect(client.bootstrapFirstAdmin(bootInput)).rejects.toSatisfy(
      (error) =>
        error instanceof ORPCError &&
        error.code === expectedCode &&
        error.status === expectedStatus,
    );
    expect(bootstrapAudits()).toEqual([{ reason: kind }]);
  });

  it("audits unexpected errors", async () => {
    claimBootstrapAdmin.mockRejectedValueOnce(new Error("db down"));
    await expect(client.bootstrapFirstAdmin(bootInput)).rejects.toThrow("db down");
    expect(bootstrapAudits()).toEqual([{ reason: "error" }]);
  });
});
