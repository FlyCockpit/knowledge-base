vi.mock("@knowledge-base/env/shared", () => ({ env: { DATABASE_POOL_MAX: 10 } }));

import { createHmac } from "node:crypto";
import prisma from "@knowledge-base/db";
import { captureLog } from "@knowledge-base/env/log";
import { betterAuth } from "better-auth";
import { createAuthEndpoint, createAuthMiddleware } from "better-auth/api";
import { setSessionCookie } from "better-auth/cookies";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  quarantineUntrustedPasswordWrite,
  revokeCredentialsAfterPasswordChange,
  revokeCredentialsAfterPasswordReset,
  revokeResetLinksAfterPasswordChange,
} from "./credential-revocation";
import { auth, drainVerificationMail, passwordPepper } from "./index";

const { Secret } = await vi.hoisted(() => import("@knowledge-base/env/secret"));
const serverEnvMock = vi.hoisted(() => ({
  corsOrigin: "https://web.example.test" as string | undefined,
  resolveAppName: vi.fn(() => "KnowledgeBase"),
}));

vi.mock("@knowledge-base/env/server", () => ({
  env: {
    NODE_ENV: "test",
    BETTER_AUTH_URL: "https://api.example.test",
    PUBLIC_APP_URL: "https://web.example.test",
    BETTER_AUTH_SECRET: new Secret("sso-unit-fixture-secret-sso-unit-fixture-secret"),
    get CORS_ORIGIN() {
      return serverEnvMock.corsOrigin;
    },
  },
  ADMIN_EMAIL: undefined,
  SIGNUP_ENABLED: true,
  SSO_ENABLED: false,
  FORCE_SSO: false,
  resolveAppName: () => serverEnvMock.resolveAppName(),
}));
vi.mock("@knowledge-base/mailer", () => ({
  isEmailConfigured: () => false,
  renderResetPassword: vi.fn(),
  renderTwoFactorOtp: vi.fn(),
  renderVerifyEmail: vi.fn(),
  sendEmail: vi.fn(),
}));
vi.mock("./credential-revocation", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./credential-revocation")>()),
  quarantineUntrustedPasswordWrite: vi.fn(),
  revokeCredentialsAfterPasswordChange: vi.fn(),
  revokeCredentialsAfterPasswordReset: vi.fn(),
  revokeResetLinksAfterPasswordChange: vi.fn(),
}));
const resetLinks = vi.hoisted(() => ({ deleteMany: vi.fn() }));
const queryAuthority = vi.hoisted(() => vi.fn());
const passwordLockTransaction = vi.hoisted(() => vi.fn());
const sessionRows = vi.hoisted(() => ({ findFirst: vi.fn(), deleteMany: vi.fn() }));

vi.mock("@knowledge-base/db", () => {
  const delegate = new Proxy(
    {},
    {
      get: (_target, method) =>
        method === "then"
          ? undefined
          : vi.fn(async () => (method === "findMany" ? [] : method === "count" ? 0 : null)),
    },
  );
  return {
    default: new Proxy(
      {},
      {
        get: (_target, prop) =>
          prop === "then"
            ? undefined
            : prop === "verification"
              ? resetLinks
              : prop === "session"
                ? sessionRows
                : prop === "$transaction"
                  ? passwordLockTransaction
                  : prop === "$queryRaw"
                    ? queryAuthority
                    : delegate,
      },
    ),
  };
});

// The reset-link and activation rules have their own tests; here only that
// the production config calls them at the right moments.
const linkRules = vi.hoisted(() => ({
  isResetLinkRedeemable: vi.fn(async (_token: string) => true),
  recordResetLinkProof: vi.fn(async (_input: unknown) => true),
}));
vi.mock("./password-reset-links.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./password-reset-links")>()),
  ...linkRules,
}));
const activation = vi.hoisted(() => ({
  afterAccountCreate: vi.fn(async (_account: unknown) => {}),
  afterUserUpdate: vi.fn(async (_user: unknown, _context: unknown) => {}),
}));
vi.mock("./account-activation.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./account-activation")>()),
  ...activation,
}));

async function fixture() {
  const base = await auth.$context;
  const now = new Date();
  const data = {
    user: {
      id: "user",
      email: "user@example.test",
      emailVerified: true,
      name: "User",
      createdAt: now,
      updatedAt: now,
      twoFactorEnabled: true,
      locale: "es-MX",
      authorityVersion: 0,
    },
    session: {
      id: "session",
      userId: "user",
      token: "new-session-token",
      expiresAt: new Date(Date.now() + 60_000),
      createdAt: now,
      updatedAt: now,
    },
  };
  const deleteSession = vi.fn(async (_token: string) => {});
  const createVerificationValue = vi.fn(base.internalAdapter.createVerificationValue);
  createVerificationValue.mockImplementation(async (input) => ({
    ...input,
    id: "verification",
    createdAt: input.createdAt ?? now,
    updatedAt: input.updatedAt ?? now,
  }));
  const findVerificationValue = vi.fn(base.internalAdapter.findVerificationValue);
  findVerificationValue.mockResolvedValue(null);
  const deleteVerificationByIdentifier = vi.fn(async (_identifier: string) => {});
  const findOne = vi.fn(base.adapter.findOne);
  findOne.mockResolvedValue(null);
  const context = {
    ...base,
    newSession: data as typeof base.newSession,
    responseHeaders: new Headers({ location: "https://web.example.test/es-MX/dashboard?tab=kb" }),
    internalAdapter: {
      ...base.internalAdapter,
      deleteSession,
      createVerificationValue,
      findVerificationValue,
      deleteVerificationByIdentifier,
    },
    adapter: { ...base.adapter, findOne },
    setNewSession: vi.fn((value: typeof base.newSession) => {
      context.newSession = value;
    }),
  };
  context.responseHeaders.append("set-cookie", `${base.authCookies.sessionToken.name}=live-token`);
  context.responseHeaders.append("set-cookie", `${base.authCookies.sessionData.name}=live-cache`);
  const run = (path = "/callback/:id", id = "sso", cookie = "") => {
    const input = {
      path,
      params: { id },
      headers: new Headers({ cookie }),
      context,
      returnHeaders: true,
    };
    const result: Promise<unknown> = auth.options.hooks.after(input);
    return result;
  };
  return {
    context,
    data,
    run,
    deleteSession,
    createVerificationValue,
    findVerificationValue,
    deleteVerificationByIdentifier,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(revokeCredentialsAfterPasswordReset).mockReset();
  vi.mocked(revokeCredentialsAfterPasswordChange).mockReset();
  vi.mocked(revokeResetLinksAfterPasswordChange).mockReset().mockResolvedValue(undefined);
  resetLinks.deleteMany.mockReset().mockResolvedValue({ count: 0 });
  queryAuthority.mockReset().mockResolvedValue([{ identity: null, authorityVersion: 0 }]);
  sessionRows.findFirst.mockReset().mockResolvedValue(null);
  sessionRows.deleteMany.mockReset().mockResolvedValue({ count: 1 });
  passwordLockTransaction
    .mockReset()
    .mockImplementation(async (run) => run({ $queryRaw: async () => [{ locked: true }] }));
  vi.mocked(quarantineUntrustedPasswordWrite).mockReset();
});
afterEach(() => vi.restoreAllMocks());

/** Exercise the actual pinned reset endpoint and configured hooks, with only IO mocked. */
async function resetFixture(emailVerified = true) {
  const f = await fixture();
  const resetAuth = betterAuth({
    baseURL: "https://api.example.test",
    secret: f.context.secret,
    database: auth.options.database,
    advanced: auth.options.advanced,
    emailAndPassword: auth.options.emailAndPassword,
    hooks: { before: auth.options.hooks.before },
    logger: auth.options.logger,
  });
  const context = await resetAuth.$context;
  let tokenLive = true;
  let password = "old-password-hash";
  let sessionLive = true;
  const verification = {
    id: "reset-verification",
    identifier: "reset-password:retry-token",
    value: f.data.user.id,
    expiresAt: new Date(Date.now() + 60_000),
    createdAt: new Date(),
    updatedAt: new Date(),
  };
  vi.spyOn(context.internalAdapter, "findSession").mockResolvedValue(null);
  const lookup = vi
    .spyOn(context.internalAdapter, "findVerificationValue")
    .mockImplementation(async (id) =>
      tokenLive && id === verification.identifier ? verification : null,
    );
  const consume = vi
    .spyOn(context.internalAdapter, "consumeVerificationValue")
    .mockImplementation(async () => {
      if (!tokenLive) return null;
      tokenLive = false;
      return verification;
    });
  vi.spyOn(context.internalAdapter, "findUserById").mockResolvedValue({
    ...f.data.user,
    emailVerified,
  });
  vi.spyOn(context.internalAdapter, "findCredentialAccount").mockResolvedValue({
    id: "account",
    userId: "user",
    providerId: "credential",
    accountId: "user",
    password,
    createdAt: new Date(),
    updatedAt: new Date(),
  });
  const deleteSessions = vi
    .spyOn(context.internalAdapter, "deleteUserSessions")
    .mockImplementation(async () => {
      sessionLive = false;
    });
  const updatePassword = vi
    .spyOn(context.internalAdapter, "updatePassword")
    .mockImplementation(async (_id, hash) => {
      password = hash;
    });
  vi.spyOn(context.password, "hash").mockResolvedValue("new-password-hash");
  context.adapter.transaction = async (run) => run(context.adapter);
  const post = (token = "retry-token", query = false) =>
    resetAuth.handler(
      new Request(
        `https://api.example.test/api/auth/reset-password${query ? `?token=${token}` : ""}`,
        {
          method: "POST",
          headers: { "content-type": "application/json", origin: "https://web.example.test" },
          body: JSON.stringify({
            newPassword: "long-enough-new-password",
            ...(query ? {} : { token }),
          }),
        },
      ),
    );
  return {
    post,
    lookup,
    verification,
    consume,
    deleteSessions,
    updatePassword,
    state: () => ({ tokenLive, password, sessionLive }),
  };
}

describe("password reset", () => {
  it("maps pre-sweep token lookup failure to 503 with the password and token intact", async () => {
    const f = await resetFixture();
    f.lookup.mockRejectedValueOnce(new Error("private verification lookup detail"));
    const response = await f.post();
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({
      message:
        "We couldn't finish securing your account. Nothing was changed — try the link again.",
    });
    expect(f.state()).toEqual({
      tokenLive: true,
      password: "old-password-hash",
      sessionLive: true,
    });
    expect(f.consume).not.toHaveBeenCalled();
    expect(f.updatePassword).not.toHaveBeenCalled();
    expect(f.deleteSessions).not.toHaveBeenCalled();
    expect(revokeCredentialsAfterPasswordReset).not.toHaveBeenCalled();
    expect((await f.post()).status).toBe(200);
  });

  it("refuses before password/token/session writes on revocation failure; the SAME link retries", async () => {
    const f = await resetFixture();
    vi.mocked(revokeCredentialsAfterPasswordReset).mockRejectedValueOnce(
      new Error("private database detail"),
    );
    const first = await f.post();
    expect(first.status).toBe(503);
    expect(await first.json()).toMatchObject({
      message:
        "We couldn't finish securing your account. Nothing was changed — try the link again.",
    });
    expect(f.state()).toEqual({
      tokenLive: true,
      password: "old-password-hash",
      sessionLive: true,
    });
    expect(f.consume).not.toHaveBeenCalled();
    expect(f.updatePassword).not.toHaveBeenCalled();
    expect(f.deleteSessions).not.toHaveBeenCalled();
    expect((await f.post()).status).toBe(200);
    expect(f.state()).toEqual({
      tokenLive: false,
      password: "new-password-hash",
      sessionLive: false,
    });
    expect(revokeCredentialsAfterPasswordReset).toHaveBeenCalledTimes(3);
  });

  it.each(["invalid", "expired"])(
    "leaves %s tokens to the pinned endpoint without revoking anyone",
    async (kind) => {
      const f = await resetFixture();
      if (kind === "expired") f.verification.expiresAt = new Date(0);
      expect((await f.post(kind === "invalid" ? "unknown" : "retry-token")).status).toBe(400);
      expect(revokeCredentialsAfterPasswordReset).not.toHaveBeenCalled();
      expect(f.state().password).toBe("old-password-hash");
    },
  );

  it("protects the pinned endpoint's query-token fallback too", async () => {
    const f = await resetFixture();
    vi.mocked(revokeCredentialsAfterPasswordReset).mockRejectedValueOnce(new Error("lock timeout"));
    expect((await f.post("retry-token", true)).status).toBe(503);
    expect(f.consume).not.toHaveBeenCalled();
  });

  it("after-sweep still revokes any credential present after the password transaction", async () => {
    const f = await resetFixture();
    let active = false;
    vi.mocked(revokeCredentialsAfterPasswordReset).mockImplementation(async () => {
      active = false;
    });
    f.deleteSessions.mockImplementation(async () => {
      active = true;
    });
    expect((await f.post()).status).toBe(200);
    expect(active).toBe(false);
    expect(revokeCredentialsAfterPasswordReset).toHaveBeenCalledTimes(2);
  });

  it("propagates post-sweep failure without post-commit verification or unlocked link deletion", async () => {
    const f = await resetFixture(false);
    const context = await auth.$context;
    // The pinned endpoint calls the hook after its password transaction commits.
    const resetContextUser = { ...(await fixture()).data.user, emailVerified: false };
    const updateUser = vi
      .spyOn(context.internalAdapter, "updateUser")
      .mockResolvedValue(resetContextUser);
    const error = new Error("post-sweep exhausted");
    vi.mocked(revokeCredentialsAfterPasswordReset)
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(error);
    expect((await f.post()).status).toBe(500);
    expect(f.state()).toMatchObject({ tokenLive: false, password: "new-password-hash" });
    // A proved link verifies inside the spending transaction (admitResetSpend);
    // this callback never asserts the address.
    expect(updateUser).not.toHaveBeenCalled();
    // Sibling retirement belongs to consumeOne's transaction, covered by
    // bootstrap/password-reset-links tests and real Postgres races.
    expect(prisma.verification.deleteMany).not.toHaveBeenCalled();
  });

  it("revokes every session and checks cached snapshots against live authority", () => {
    expect(auth.options.emailAndPassword.revokeSessionsOnPasswordReset).toBe(true);
    expect(auth.options.session.cookieCache.enabled).toBe(true);
    expect(auth.options.session.cookieCache.version).toBeTypeOf("function");
    expect("secondaryStorage" in auth.options).toBe(false);
  });

  it.each([true, false])(
    "revokes standing credentials when emailVerified is %s, and never verifies the address",
    async (emailVerified) => {
      const { data } = await fixture();
      const context = await auth.$context;
      const updateUser = vi
        .spyOn(context.internalAdapter, "updateUser")
        .mockResolvedValue(data.user);
      await auth.options.emailAndPassword.onPasswordReset({
        user: { ...data.user, emailVerified },
      });
      expect(revokeCredentialsAfterPasswordReset).toHaveBeenCalledExactlyOnceWith(data.user.id);
      expect(updateUser).not.toHaveBeenCalled();
    },
  );

  it.each([true, false])(
    "logs and rethrows revocation failure for emailVerified=%s",
    async (emailVerified) => {
      const { data } = await fixture();
      const context = await auth.$context;
      const updateUser = vi
        .spyOn(context.internalAdapter, "updateUser")
        .mockResolvedValue(data.user);
      const log = captureLog();
      const error = new Error("revocation unavailable");
      vi.mocked(revokeCredentialsAfterPasswordReset).mockRejectedValueOnce(error);
      await expect(
        auth.options.emailAndPassword.onPasswordReset({ user: { ...data.user, emailVerified } }),
      ).rejects.toBe(error);
      log.restore();
      expect(log.records).toEqual([
        expect.objectContaining({
          level: "error",
          reason: "SECURITY.password_reset",
          userId: data.user.id,
          errorClass: "Error",
        }),
      ]);
      expect(JSON.stringify(log.records)).not.toContain(error.message);
      expect(updateUser).not.toHaveBeenCalled();
    },
  );
});

describe("SSO second-factor after hook", () => {
  it("replaces the callback redirect and scrubs session cookies through the HTTP hook pipeline", async () => {
    const f = await fixture();
    const callbackAuth = betterAuth({
      baseURL: "https://api.example.test",
      secret: f.context.secret,
      database: auth.options.database,
      advanced: auth.options.advanced,
      hooks: { after: auth.options.hooks.after },
      plugins: [
        {
          id: "callback-fixture",
          endpoints: {
            callbackOAuth: createAuthEndpoint("/callback/:id", { method: "GET" }, async (ctx) => {
              ctx.context.setNewSession(f.data);
              ctx.setCookie(ctx.context.authCookies.sessionToken.name, "live-token");
              ctx.setCookie(ctx.context.authCookies.sessionData.name, "live-cache");
              throw ctx.redirect("https://web.example.test/es-MX/dashboard");
            }),
          },
        },
      ],
    });
    const context = await callbackAuth.$context;
    context.internalAdapter.deleteSession = f.deleteSession;
    context.internalAdapter.createVerificationValue = f.createVerificationValue;
    context.adapter.findOne = vi.fn(async () => null);
    const response = await callbackAuth.handler(
      new Request("https://api.example.test/api/auth/callback/sso"),
    );
    expect(response.status).toBe(302);
    expect(new URL(response.headers.get("location")!).pathname).toBe("/es-MX/login");
    const cookies = response.headers.getSetCookie();
    expect(
      cookies.some((cookie) => cookie.includes("live-token") || cookie.includes("live-cache")),
    ).toBe(false);
    expect(cookies.some((cookie) => cookie.includes(".two_factor="))).toBe(true);
    expect(f.deleteSession).toHaveBeenCalledExactlyOnceWith("new-session-token");
  });

  it("deletes the new session, clears its cookies, and creates a signed plugin challenge", async () => {
    const f = await fixture();
    const before = Date.now();
    const error = await f.run().catch((error: unknown) => error);
    expect(error).toMatchObject({ statusCode: 302 });
    if (!(error instanceof Error) || !("headers" in error)) throw new Error("Expected redirect");
    const headers = new Headers(error.headers as Headers);
    const target = new URL(headers.get("location")!);
    expect(target.origin + target.pathname).toBe("https://web.example.test/es-MX/login");
    expect(target.searchParams.get("twoFactor")).toBe("true");
    expect(target.searchParams.get("redirectTo")).toBe("/es-MX/dashboard?tab=kb");
    expect(f.deleteSession).toHaveBeenCalledExactlyOnceWith("new-session-token");
    expect(f.context.newSession).toBeNull();
    expect(f.createVerificationValue).toHaveBeenCalledTimes(2);
    const pending = f.createVerificationValue.mock.calls[0]![0];
    expect(pending).toMatchObject({ value: "user", identifier: expect.stringMatching(/^2fa-/) });
    expect(pending.expiresAt.getTime()).toBeGreaterThanOrEqual(before + 600_000);
    expect(f.createVerificationValue.mock.calls[1]![0]).toMatchObject({
      value: "0",
      identifier: `2fa-attempts-${pending.identifier}`,
      expiresAt: pending.expiresAt,
    });
    const cookies = [...f.context.responseHeaders.getSetCookie(), ...headers.getSetCookie()];
    expect(
      cookies.some((cookie) => cookie.includes("live-token") || cookie.includes("live-cache")),
    ).toBe(false);
    for (const name of [
      f.context.authCookies.sessionToken.name,
      f.context.authCookies.sessionData.name,
    ])
      expect(
        cookies.some((cookie) => cookie.startsWith(`${name}=`) && cookie.includes("Max-Age=0")),
      ).toBe(true);
    const pendingCookie = cookies.find((cookie) => cookie.includes(".two_factor="))!;
    expect(pendingCookie).toContain("Max-Age=600");
    expect(pendingCookie).toContain("HttpOnly");
    expect(pendingCookie).toContain("Secure");
    expect(pendingCookie).toContain("SameSite=None");
    const inspect = createAuthMiddleware(async (ctx) =>
      ctx.getSignedCookie(ctx.context.createAuthCookie("two_factor").name, ctx.context.secret),
    );
    const inspectInput = {
      context: f.context,
      headers: new Headers({ cookie: pendingCookie.split(";")[0]! }),
    };
    await expect(inspect(inspectInput)).resolves.toBe(pending.identifier);
  });

  it.each(["/sign-in/email", "/two-factor/verify-totp", "/oauth2/authorize"])(
    "leaves %s unchanged",
    async (path) => {
      const f = await fixture();
      await f.run(path);
      expect(f.deleteSession).not.toHaveBeenCalled();
      expect(f.createVerificationValue).not.toHaveBeenCalled();
      expect(f.context.newSession).toBe(f.data);
    },
  );

  it("leaves other providers, unenrolled users, and callbacks without a new session unchanged", async () => {
    const f = await fixture();
    await f.run("/callback/:id", "other");
    f.data.user.twoFactorEnabled = false;
    await f.run();
    f.context.newSession = null;
    await f.run();
    expect(f.deleteSession).not.toHaveBeenCalled();
    expect(f.createVerificationValue).not.toHaveBeenCalled();
  });

  it.each([
    ["es-MX", "es-MX"],
    ["unsupported", "en-US"],
  ])("uses locale %s and the signed-in home for a foreign callback", async (locale, lang) => {
    const f = await fixture();
    f.data.user.locale = locale;
    f.context.responseHeaders.set("location", "https://foreign.example/es-MX/private");
    const error = await f.run().catch((error: unknown) => error);
    expect(error).toMatchObject({
      headers: expect.objectContaining({}),
      statusCode: 302,
    });
    if (!(error instanceof Error) || !("headers" in error)) throw new Error("Expected redirect");
    const target = new URL(new Headers(error.headers as Headers).get("location")!);
    expect(target.pathname).toBe(`/${lang}/login`);
    expect(target.searchParams.get("redirectTo")).toBe(`/${lang}/kbs`);
  });

  it.each(["valid", "expired", "wrong-user", "forged"])(
    "checks a %s trusted device",
    async (kind) => {
      const f = await fixture();
      const trustId = "trust-device-fixture";
      f.findVerificationValue.mockResolvedValue({
        id: "verification",
        identifier: trustId,
        value: kind === "wrong-user" ? "other" : "user",
        expiresAt: new Date(Date.now() + (kind === "expired" ? -60_000 : 60_000)),
        createdAt: new Date(),
        updatedAt: new Date(),
      });
      const token = createHmac("sha256", f.context.secret)
        .update(`user!${trustId}`)
        .digest("base64url");
      const sign = createAuthMiddleware(async (ctx) => {
        const cookie = ctx.context.createAuthCookie("trust_device");
        await ctx.setSignedCookie(
          cookie.name,
          `${kind === "forged" ? "forged" : token}!${trustId}`,
          ctx.context.secret,
          cookie.attributes,
        );
      });
      const signInput = { context: f.context, returnHeaders: true };
      const signed: unknown = await sign(signInput);
      if (
        !signed ||
        typeof signed !== "object" ||
        !("headers" in signed) ||
        !(signed.headers instanceof Headers)
      )
        throw new Error("Expected cookie headers");
      const result = await f
        .run("/callback/:id", "sso", signed.headers.getSetCookie()[0]!.split(";")[0])
        .catch((error: unknown) => error);
      if (kind !== "valid") {
        expect(result).toMatchObject({ statusCode: 302 });
        expect(f.deleteSession).toHaveBeenCalledExactlyOnceWith("new-session-token");
        expect(f.context.newSession).toBeNull();
        expect(f.createVerificationValue).toHaveBeenCalledWith(
          expect.objectContaining({
            identifier: expect.stringMatching(/^2fa-/),
            value: "user",
          }),
        );
        return;
      }
      if (
        !result ||
        typeof result !== "object" ||
        !("headers" in result) ||
        !(result.headers instanceof Headers)
      )
        throw new Error("Expected hook headers");
      expect(f.deleteSession).not.toHaveBeenCalled();
      expect(f.context.newSession).toBe(f.data);
      expect(f.deleteVerificationByIdentifier).toHaveBeenCalledWith(trustId);
      expect(f.createVerificationValue).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          identifier: expect.stringMatching(/^trust-device-/),
          value: "user",
        }),
      );
      expect(
        result.headers.getSetCookie().some((cookie) => cookie.includes(".trust_device=")),
      ).toBe(true);
    },
  );
});

describe("ID-token social sign-in guard", () => {
  const post = (body: unknown) =>
    auth.handler(
      new Request("https://api.example.test/api/auth/sign-in/social", {
        method: "POST",
        headers: { "content-type": "application/json", origin: "https://web.example.test" },
        body: JSON.stringify(body),
      }),
    );

  it("refuses ID-token sign-in before any provider verification", async () => {
    const response = await post({ provider: "sso", idToken: { token: "header.payload.sig" } });
    expect(response.status).toBe(403);
    expect(response.headers.getSetCookie()).toEqual([]);
  });

  it("does not refuse the redirect form of social sign-in", async () => {
    const response = await post({ provider: "sso", callbackURL: "/en-US/dashboard" });
    expect(response.status).not.toBe(403);
  });
});

// Admin invites (packages/api users.invite) create the account server-side
// under the "admin-invite" grant, whose locale is the invitee's language. A
// server-side createUser carries no locale header, so the grant must win.
describe("user-create hook locale", () => {
  type Before = (
    user: Record<string, unknown>,
    context: { path?: string; headers?: Headers } | null,
  ) => Promise<{ data: Record<string, unknown> }>;
  const before = () => auth.options.databaseHooks?.user?.create?.before as unknown as Before;
  const user = { email: "invitee@example.test", name: "Invitee", emailVerified: true };

  it("seeds an invited user's locale from the grant, unverified", async () => {
    const { runWithAllowedUserCreation } = await import("./user-creation-policy");
    const { ADMIN_CREATE_USER_PATH } = await import("./user-columns");
    const result = await runWithAllowedUserCreation(
      "admin-invite",
      () => before()(user, { path: ADMIN_CREATE_USER_PATH, headers: new Headers() }),
      { locale: "es-MX" },
    );
    expect(result.data).toMatchObject({ locale: "es-MX", emailVerified: false });
  });

  it("keeps the client's locale header for a sign-up without a grant locale", async () => {
    const { APP_LOCALE_HEADER } = await import("@knowledge-base/config/locales");
    const headers = new Headers({ [APP_LOCALE_HEADER]: "es-MX" });
    const result = await before()(user, { path: "/sign-up/email", headers });
    expect(result.data).toMatchObject({ locale: "es-MX", emailVerified: true });
    const { runWithAllowedUserCreation } = await import("./user-creation-policy");
    const bootstrap = await runWithAllowedUserCreation("admin-bootstrap", () =>
      before()(user, { path: "/sign-up/email", headers }),
    );
    expect(bootstrap.data).toMatchObject({ locale: "es-MX" });
  });
});

it("uses the password pepper for Better Auth hashing and verification", async () => {
  const context = await auth.$context;
  const sealed = await context.password.hash("fixture-password");
  expect(sealed.startsWith(`pw1:${passwordPepper.fingerprint}:`)).toBe(true);
  expect(await context.password.verify({ hash: sealed, password: "fixture-password" })).toBe(true);
  expect(await context.password.verify({ hash: sealed, password: "incorrect" })).toBe(false);
});

describe("Better Auth write session authority", () => {
  async function writeFixture(withCache = true) {
    const { data: sample } = await fixture();
    const data = { ...sample, user: { ...sample.user, role: "admin" } };
    const writeAuth = betterAuth({
      baseURL: "https://api.example.test",
      secret: "write-session-fixture-secret-write-session-fixture-secret",
      database: auth.options.database,
      advanced: auth.options.advanced,
      // Use the origin cache policy unchanged. The live authority read below
      // models the version query completing just before the session is revoked.
      session: auth.options.session,
      user: auth.options.user,
      hooks: auth.options.hooks,
      plugins: [
        ...auth.options.plugins.filter((plugin) => plugin.id === "admin"),
        {
          id: "cookie-fixture",
          endpoints: {
            // The pinned client/device credential surfaces do not authorize by
            // browser session; isolate that distinction from their separate IO.
            ...Object.fromEntries(
              [
                "/oauth2/token",
                "/oauth2/introspect",
                "/oauth2/revoke",
                "/device/code",
                "/device/token",
              ].map((path) => [
                path,
                createAuthEndpoint(path, { method: "POST" }, async (ctx) =>
                  ctx.json({ status: true }),
                ),
              ]),
            ),
            seed: createAuthEndpoint("/fixture-session", { method: "GET" }, async (ctx) => {
              await setSessionCookie(ctx, data);
              return ctx.json({ status: true });
            }),
          },
        },
      ],
    });
    const context = await writeAuth.$context;
    const findSession = vi.spyOn(context.internalAdapter, "findSession").mockResolvedValue(data);
    const updateUser = vi.spyOn(context.internalAdapter, "updateUser").mockResolvedValue(data.user);
    vi.spyOn(context.internalAdapter, "updateSession").mockResolvedValue(data.session);
    vi.spyOn(context.internalAdapter, "findVerificationValue").mockResolvedValue(null);
    const seeded = await writeAuth.handler(
      new Request("https://api.example.test/api/auth/fixture-session"),
    );
    const cookie = seeded.headers
      .getSetCookie()
      .map((entry) => entry.split(";")[0])
      .filter(
        (entry) => withCache || entry?.startsWith(`${context.authCookies.sessionToken.name}=`),
      )
      .join("; ");
    const post = (path = "/update-user", expected?: string, revokeOtherSessions = false) =>
      writeAuth.handler(
        new Request(`https://api.example.test/api/auth${path}`, {
          method: "POST",
          headers: {
            cookie,
            "content-type": "application/json",
            origin: "https://web.example.test",
            ...(expected ? { "X-Expected-User": expected } : {}),
          },
          body: JSON.stringify({
            name: "Updated",
            userId: "target-user",
            token: "invalid",
            newPassword: "long-enough-password",
            currentPassword: "current-password",
            revokeOtherSessions,
          }),
        }),
      );
    const changePassword = (revokeOtherSessions = false) =>
      writeAuth.api.changePassword({
        headers: new Headers({ cookie, origin: "https://web.example.test" }),
        body: {
          currentPassword: "current-password",
          newPassword: "long-enough-password",
          revokeOtherSessions,
        },
      });
    return { context, data, findSession, updateUser, post, changePassword };
  }

  it.each([false, true])(
    "rejects a switched cookie before update even when banned: %s",
    async (banned) => {
      const f = await writeFixture();
      f.findSession.mockResolvedValue({ ...f.data, user: { ...f.data.user, banned } });
      const response = await f.post("/update-user", "previous-user");
      expect(response.status).toBe(409);
      expect(await response.json()).toMatchObject({ code: "IDENTITY_CHANGED" });
      expect(f.updateUser).not.toHaveBeenCalled();
    },
  );
  it.each([true, false])(
    "looks up a matching write once per request and leaves sign-out usable (cache: %s)",
    async (withCache) => {
      const f = await writeFixture(withCache);
      for (let attempt = 0; attempt < 2; attempt++) {
        f.findSession.mockClear();
        expect((await f.post("/update-user", f.data.user.id)).status).toBe(200);
        expect(f.findSession).toHaveBeenCalledExactlyOnceWith(f.data.session.token);
      }
      expect(f.updateUser).toHaveBeenCalledTimes(2);
      f.findSession.mockClear().mockResolvedValue(null);
      expect((await f.post("/update-user", f.data.user.id)).status).toBe(401);
      expect(f.updateUser).toHaveBeenCalledTimes(2);
      expect((await f.post("/sign-out", "previous-user")).status).toBe(200);
    },
  );
  it("fails closed when the expected cookie owner lookup is unavailable", async () => {
    const f = await writeFixture();
    f.findSession.mockRejectedValue(new Error("offline"));
    expect((await f.post("/update-user", "previous-user")).status).toBe(503);
    expect(f.updateUser).not.toHaveBeenCalled();
  });

  it.each(["success", "wrong password"])(
    "change-password without other-session revocation leaves credentials alone: %s",
    async (kind) => {
      const f = await writeFixture();
      let committed = false;
      f.context.adapter.transaction = async (run) => {
        const result = await run(f.context.adapter);
        committed = true;
        return result;
      };
      const account = {
        id: "account",
        userId: "user",
        providerId: "credential",
        accountId: "user",
        password: "old-hash",
        createdAt: new Date(),
        updatedAt: new Date(),
      };
      vi.spyOn(f.context.internalAdapter, "findCredentialAccount").mockResolvedValue(account);
      vi.spyOn(f.context.password, "hash").mockResolvedValue("new-hash");
      vi.spyOn(f.context.password, "verify").mockResolvedValue(kind !== "wrong password");
      const updateAccount = vi
        .spyOn(f.context.internalAdapter, "updateAccount")
        .mockResolvedValue({ ...account, password: "new-hash" });
      expect((await f.post("/change-password")).status).toBe(kind === "success" ? 200 : 400);
      if (kind === "wrong password") {
        expect(committed).toBe(false);
        expect(updateAccount).not.toHaveBeenCalled();
      } else {
        expect(committed).toBe(true);
        expect(updateAccount).toHaveBeenCalledExactlyOnceWith("account", { password: "new-hash" });
      }
      expect(revokeCredentialsAfterPasswordChange).not.toHaveBeenCalled();
      // The reset-link sweep runs on EVERY successful change, fenced by the
      // password-write lock's acquisition instant (undefined unfenced here);
      // a failed change sweeps nothing.
      if (kind === "wrong password") {
        expect(revokeResetLinksAfterPasswordChange).not.toHaveBeenCalled();
      } else {
        expect(revokeResetLinksAfterPasswordChange).toHaveBeenCalledExactlyOnceWith("user", {
          createdAtLte: undefined,
        });
      }
    },
  );

  it.each(["success", "sweep failure", "wrong password"])(
    "change-password with explicit revocation sweeps only after commit and logs/rethrows failure: %s",
    async (kind) => {
      const f = await writeFixture();
      vi.spyOn(f.context.internalAdapter, "deleteUserSessions").mockResolvedValue(undefined);
      vi.spyOn(f.context.internalAdapter, "createSession").mockResolvedValue({
        ...f.data.session,
        token: "rotated-token",
      });
      let committed = false;
      f.context.adapter.transaction = async (run) => {
        const result = await run(f.context.adapter);
        committed = true;
        return result;
      };
      const account = {
        id: "account",
        userId: "user",
        providerId: "credential",
        accountId: "user",
        password: "old-hash",
        createdAt: new Date(),
        updatedAt: new Date(),
      };
      vi.spyOn(f.context.internalAdapter, "findCredentialAccount").mockResolvedValue(account);
      vi.spyOn(f.context.password, "hash").mockResolvedValue("new-hash");
      vi.spyOn(f.context.password, "verify").mockResolvedValue(kind !== "wrong password");
      const updateAccount = vi
        .spyOn(f.context.internalAdapter, "updateAccount")
        .mockResolvedValue({ ...account, password: "new-hash" });
      const failure = new Error("sweep failure with sensitive text");
      vi.mocked(revokeCredentialsAfterPasswordChange).mockImplementation(async () => {
        expect(committed).toBe(true);
        if (kind === "sweep failure") throw failure;
      });
      const log = captureLog();
      try {
        if (kind === "sweep failure") {
          await expect(f.changePassword(true)).rejects.toBe(failure);
          expect(log.records).toContainEqual(
            expect.objectContaining({
              level: "error",
              reason: "SECURITY.password_change",
              userId: "user",
              errorClass: "Error",
            }),
          );
          expect(JSON.stringify(log.records)).not.toContain(failure.message);
        } else {
          expect((await f.post("/change-password", undefined, true)).status).toBe(
            kind === "success" ? 200 : 400,
          );
        }
        if (kind === "wrong password") {
          expect(committed).toBe(false);
          expect(updateAccount).not.toHaveBeenCalled();
          expect(revokeCredentialsAfterPasswordChange).not.toHaveBeenCalled();
          expect(revokeResetLinksAfterPasswordChange).not.toHaveBeenCalled();
        } else {
          expect(updateAccount).toHaveBeenCalledExactlyOnceWith("account", {
            password: "new-hash",
          });
          expect(revokeCredentialsAfterPasswordChange).toHaveBeenCalledExactlyOnceWith({
            userId: "user",
            keepSessionToken: "rotated-token",
          });
          if (kind === "sweep failure") {
            // Both sweeps still run after a committed change: the credential
            // sweep's failure is logged and rethrown after the reset sweep
            // has also been attempted (fenced, same lock slot).
            expect(revokeResetLinksAfterPasswordChange).toHaveBeenCalledExactlyOnceWith("user", {
              createdAtLte: undefined,
            });
          } else {
            // Runs with the credential sweep, in the same after-hook turn.
            expect(revokeResetLinksAfterPasswordChange).toHaveBeenCalledExactlyOnceWith("user", {
              createdAtLte: undefined,
            });
          }
        }
      } finally {
        log.restore();
      }
    },
  );

  it.each(["missing", "expired"])(
    "refuses a %s row even with an accepted cache, clearing cookies without renewal",
    async (kind) => {
      const f = await writeFixture();
      f.findSession.mockClear().mockResolvedValue(
        kind === "missing"
          ? null
          : {
              ...f.data,
              session: { ...f.data.session, expiresAt: new Date(0) },
            },
      );
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const response = await f.post();
        expect(response.status).toBe(401);
        const cookies = response.headers.getSetCookie();
        for (const name of [
          f.context.authCookies.sessionToken.name,
          f.context.authCookies.sessionData.name,
        ]) {
          const entries = cookies.filter((entry) => entry.startsWith(`${name}=`));
          expect(entries.length).toBeGreaterThan(0);
          expect(entries.every((entry) => /Max-Age=0/i.test(entry))).toBe(true);
        }
      }
      expect(f.findSession).toHaveBeenCalledWith(f.data.session.token);
      expect(f.updateUser).not.toHaveBeenCalled();
    },
  );

  it("permits a live session to update and renew its cache", async () => {
    const f = await writeFixture();
    f.findSession.mockClear();
    const response = await f.post();
    expect(response.status).toBe(200);
    expect(f.findSession).toHaveBeenCalledExactlyOnceWith(f.data.session.token);
    expect(f.updateUser).toHaveBeenCalledOnce();
    expect(
      response.headers
        .getSetCookie()
        .some(
          (entry) =>
            entry.startsWith(`${f.context.authCookies.sessionData.name}=`) &&
            !/Max-Age=0/i.test(entry),
        ),
    ).toBe(true);
  });

  it("leaves anonymous reset errors to the reset endpoint despite a stale session cookie", async () => {
    const f = await writeFixture();
    f.findSession.mockResolvedValue(null);
    expect((await f.post("/reset-password")).status).toBe(400);
  });

  it("keeps admin impersonation disabled even for a live admin session (item d is inapplicable)", async () => {
    const f = await writeFixture();
    const createSession = vi.spyOn(f.context.internalAdapter, "createSession");
    const response = await f.post("/admin/impersonate-user");
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({
      code: "YOU_ARE_NOT_ALLOWED_TO_IMPERSONATE_USERS",
    });
    expect(createSession).not.toHaveBeenCalled();
  });

  it.each([
    "/oauth2/token",
    "/oauth2/introspect",
    "/oauth2/revoke",
    "/device/code",
    "/device/token",
  ])(
    "leaves %s client/device authorization independent of an incidental stale browser cookie",
    async (path) => {
      const f = await writeFixture();
      f.findSession.mockClear().mockResolvedValue(null);
      const response = await f.post(path);
      expect(response.status).toBe(200);
      expect(f.findSession).not.toHaveBeenCalled();
      expect(response.headers.getSetCookie()).toEqual([]);
    },
  );
});

describe("reset links and activation wiring", () => {
  it("refuses an unredeemable reset link as INVALID_TOKEN before the sweep and the spend", async () => {
    const f = await resetFixture();
    linkRules.isResetLinkRedeemable.mockResolvedValueOnce(false);
    const response = await f.post();
    expect(response.status).toBe(400);
    expect(((await response.json()) as { code?: string }).code).toBe("INVALID_TOKEN");
    expect(linkRules.isResetLinkRedeemable).toHaveBeenCalledWith("retry-token");
    expect(revokeCredentialsAfterPasswordReset).not.toHaveBeenCalled();
    expect(f.consume).not.toHaveBeenCalled();
    expect(f.state().password).toBe("old-password-hash");
    // A redeemable one goes on to the sweep and the spend.
    expect((await f.post()).status).toBe(200);
  });

  it("answers a failed redeemability check like a failed sweep: 503, nothing changed", async () => {
    const f = await resetFixture();
    linkRules.isResetLinkRedeemable.mockRejectedValueOnce(new Error("private lock timeout"));
    const log = captureLog();
    const response = await f.post();
    log.restore();
    expect(response.status).toBe(503);
    expect(f.consume).not.toHaveBeenCalled();
    expect(revokeCredentialsAfterPasswordReset).not.toHaveBeenCalled();
    expect(f.state()).toMatchObject({ tokenLive: true, password: "old-password-hash" });
    expect(JSON.stringify(log.records)).not.toContain("private lock timeout");
    // The same link then works.
    expect((await f.post()).status).toBe(200);
  });

  it("records a mailed forgot-password link only after the detached mail went out", async () => {
    const { sendEmail, renderResetPassword } = await import("@knowledge-base/mailer");
    vi.mocked(renderResetPassword).mockReturnValue({ subject: "s", html: "h" });
    const send = auth.options.emailAndPassword?.sendResetPassword;
    if (!send) throw new Error("missing sendResetPassword");
    const user = { id: "u1", email: "ada@example.test" } as never;
    // Never awaited: the callback resolves while the SMTP send is still hung,
    // so the response timing cannot reveal whether the address exists
    // (verification-mail.ts). The mail and its mailbox proof land after.
    vi.mocked(sendEmail).mockImplementation(() => new Promise(() => {}));
    await send({ user, url: "https://x/r", token: "tok" });
    expect(linkRules.recordResetLinkProof).not.toHaveBeenCalled();
    // Still in flight at the bound: the detached send is running, not awaited.
    expect(await drainVerificationMail(20)).toBe(1);

    // A detached failure is logged by class only and still records no proof.
    const log = captureLog();
    try {
      vi.mocked(sendEmail).mockRejectedValueOnce(new Error("smtp down for ada-secret"));
      await send({ user, url: "https://x/r", token: "tok" });
      await vi.waitFor(() =>
        expect(log.records.some((r) => r.site === "auth.reset-email")).toBe(true),
      );
      expect(linkRules.recordResetLinkProof).not.toHaveBeenCalled();
      expect(JSON.stringify(log.records)).not.toContain("ada-secret");
      expect(JSON.stringify(log.records)).not.toContain("smtp down");
    } finally {
      log.restore();
    }

    // SMTP up: the mailed link carries its mailbox proof after the send.
    vi.mocked(sendEmail).mockResolvedValueOnce(undefined);
    await send({ user, url: "https://x/r", token: "tok" });
    await vi.waitFor(() =>
      expect(linkRules.recordResetLinkProof).toHaveBeenCalledWith({
        token: "tok",
        userId: "u1",
        email: "ada@example.test",
        proof: "mailbox",
      }),
    );
  });

  it("refuses email changes and admin-asserted verification; activation hooks are wired", async () => {
    const hooks = auth.options.databaseHooks;
    const before = hooks?.user?.update?.before as unknown as (
      data: Record<string, unknown>,
      ctx: { path?: string },
    ) => Promise<unknown>;
    await expect(
      before({ email: "new@example.test" }, { path: "/admin/update-user" }),
    ).rejects.toMatchObject({
      body: { code: "EMAIL_CHANGE_UNSUPPORTED" },
    });
    await expect(
      before({ emailVerified: true }, { path: "/admin/update-user" }),
    ).rejects.toMatchObject({
      body: { code: "EMAIL_VERIFICATION_BY_MAIL_ONLY" },
    });
    await expect(
      before({ emailVerified: true }, { path: "/verify-email" }),
    ).resolves.toBeUndefined();
    const ctx = {};
    await hooks?.user?.update?.after?.({ id: "u1", emailVerified: true } as never, ctx as never);
    expect(activation.afterUserUpdate).toHaveBeenCalledWith({ id: "u1", emailVerified: true }, ctx);
    await hooks?.account?.create?.after?.({ userId: "u1", providerId: "sso" } as never);
    expect(activation.afterAccountCreate).toHaveBeenCalledWith({ userId: "u1", providerId: "sso" });
  });

  it("refuses Better Auth's /admin/create-user outside users.invite", async () => {
    const create = auth.options.databaseHooks?.user?.create?.before as unknown as (
      user: Record<string, unknown>,
      ctx: { path?: string; headers?: Headers },
    ) => Promise<unknown>;
    await expect(
      create(
        { email: "x@example.test", name: "X" },
        { path: "/admin/create-user", headers: new Headers() },
      ),
    ).rejects.toMatchObject({ body: { code: "ADMIN_CREATE_USER_UNSUPPORTED" } });
  });
});

// Base adapter fallback contract. The KB bootstrap wrapper supplies explicit
// transactions; these two real-handler tests pin failure direction if absent.
describe("password reset without adapter transactions", { timeout: 20_000 }, () => {
  it.each([400, 500])(
    "fails closed when the password write fails after the token was spent (%i)",
    async (status) => {
      const { APIError } = await import("better-auth/api");
      const { betterAuth: realBetterAuth } =
        await vi.importActual<typeof import("better-auth")>("better-auth");
      const { memoryAdapter } = await import("better-auth/adapters/memory");
      const now = new Date();
      const db: Record<string, Record<string, unknown>[]> = {
        user: [
          {
            id: "u1",
            email: "reset@example.test",
            name: "Reset",
            emailVerified: true,
            createdAt: now,
            updatedAt: now,
          },
        ],
        account: [],
        session: [
          {
            id: "s1",
            userId: "u1",
            token: "session-token",
            expiresAt: new Date(now.getTime() + 3_600_000),
            createdAt: now,
            updatedAt: now,
          },
        ],
        verification: [
          {
            id: "v1",
            identifier: "reset-password:the-token",
            value: "u1",
            expiresAt: new Date(now.getTime() + 3_600_000),
            createdAt: now,
            updatedAt: now,
          },
        ],
      };
      const memory = memoryAdapter(db);
      // Like chess's Prisma adapter: `transaction` just runs the work, so every
      // write commits as it happens. The account (password) write fails.
      const nonTransactional = ((adapterOptions: Parameters<typeof memory>[0]) => {
        const inner = memory(adapterOptions);
        const adapter: typeof inner = new Proxy(inner, {
          get(target, key, receiver) {
            if (key === "transaction")
              return (work: (trx: typeof inner) => unknown) => work(adapter);
            const value = Reflect.get(target, key, receiver);
            if ((key === "update" || key === "updateMany") && typeof value === "function") {
              return (args: { model: string }) => {
                if (args.model === "account") {
                  if (status === 400)
                    throw new APIError("BAD_REQUEST", { message: "password write failed" });
                  throw new Error("password write failed");
                }
                return Reflect.apply(value, target, [args]);
              };
            }
            return value;
          },
        });
        return adapter;
      }) as typeof memory;
      vi.mocked(revokeCredentialsAfterPasswordReset).mockClear();
      const instance = realBetterAuth({
        baseURL: "https://app.example.test",
        secret: "disposable-unit-test-secret-with-no-external-use",
        database: nonTransactional,
        rateLimit: { enabled: false },
        user: auth.options.user,
        emailAndPassword: { ...auth.options.emailAndPassword, enabled: true },
        logger: { disabled: true },
      } as Parameters<typeof realBetterAuth>[0]);
      const ctx = await instance.$context;
      const oldHash = await ctx.password.hash("old-password-12345");
      db.account?.push({
        id: "a1",
        userId: "u1",
        accountId: "u1",
        providerId: "credential",
        password: oldHash,
        createdAt: now,
        updatedAt: now,
      });

      const res = await instance.handler(
        new Request("https://app.example.test/api/auth/reset-password", {
          method: "POST",
          headers: { "content-type": "application/json", origin: "https://app.example.test" },
          body: JSON.stringify({ token: "the-token", newPassword: "new-password-12345" }),
        }),
      );

      expect(res.status).toBe(status);
      expect(db.verification).toHaveLength(0); // the link is spent
      expect(db.session).toHaveLength(0); // existing sessions were deleted
      expect(db.account?.[0]?.password).toBe(oldHash); // the old password stays
      expect(revokeCredentialsAfterPasswordReset).not.toHaveBeenCalled();
    },
  );
});

describe("password change revocation target", () => {
  it.each(["success", "sweep failure"])(
    "rotated change sweeps after commit and propagates %s",
    async (kind) => {
      const base = await auth.$context;
      const failure = new Error("sweep failure");
      vi.mocked(revokeCredentialsAfterPasswordChange).mockImplementation(async () => {
        if (kind === "sweep failure") throw failure;
      });
      const call = () =>
        Reflect.apply(auth.options.hooks.after, undefined, [
          {
            path: "/change-password",
            body: { revokeOtherSessions: true },
            context: { ...base, returned: { token: "rotated-token", user: { id: "user" } } },
          },
        ]);
      if (kind === "sweep failure") await expect(call()).rejects.toBe(failure);
      else await call();
      expect(revokeCredentialsAfterPasswordChange).toHaveBeenCalledExactlyOnceWith({
        userId: "user",
        keepSessionToken: "rotated-token",
      });
      // The hook runs under the mounted password-write lock; its acquisition
      // instant fences the sweep. The direct hook call here has none, so the
      // sweep still runs (undefined = unfenced). Each sweep is attempted
      // independently: the credential sweep's failure propagates only after
      // the reset sweep has also run.
      expect(revokeResetLinksAfterPasswordChange).toHaveBeenCalledWith("user", {
        createdAtLte: undefined,
      });
    },
  );

  it("a success with revokeOtherSessions false runs only the reset-link sweep", async () => {
    const base = await auth.$context;
    await Reflect.apply(auth.options.hooks.after, undefined, [
      {
        path: "/change-password",
        body: { revokeOtherSessions: false },
        context: { ...base, returned: { token: "rotated-token", user: { id: "user" } } },
      },
    ]);
    expect(revokeCredentialsAfterPasswordChange).not.toHaveBeenCalled();
    expect(revokeResetLinksAfterPasswordChange).toHaveBeenCalledExactlyOnceWith("user", {
      createdAtLte: undefined,
    });
  });

  it("a reset-link sweep failure is logged as SECURITY and propagates", async () => {
    const base = await auth.$context;
    const failure = new Error("reset sweep failed with sensitive detail");
    vi.mocked(revokeResetLinksAfterPasswordChange).mockRejectedValueOnce(failure);
    const log = captureLog();
    try {
      await expect(
        Reflect.apply(auth.options.hooks.after, undefined, [
          {
            path: "/change-password",
            body: { revokeOtherSessions: false },
            context: { ...base, returned: { token: "rotated-token", user: { id: "user" } } },
          },
        ]),
      ).rejects.toBe(failure);
      expect(log.records).toContainEqual(
        expect.objectContaining({
          level: "error",
          reason: "SECURITY.password_change",
          userId: "user",
          errorClass: "Error",
        }),
      );
      expect(JSON.stringify(log.records)).not.toContain(failure.message);
    } finally {
      log.restore();
    }
  });

  it("both sweeps failing after a committed change logs each and propagates the first", async () => {
    const base = await auth.$context;
    const credentialFailure = new Error("credential sweep failed with sensitive detail");
    const resetFailure = new Error("reset sweep failed with sensitive detail");
    vi.mocked(revokeCredentialsAfterPasswordChange).mockRejectedValueOnce(credentialFailure);
    vi.mocked(revokeResetLinksAfterPasswordChange).mockRejectedValueOnce(resetFailure);
    const log = captureLog();
    try {
      await expect(
        Reflect.apply(auth.options.hooks.after, undefined, [
          {
            path: "/change-password",
            body: { revokeOtherSessions: true },
            context: { ...base, returned: { token: "rotated-token", user: { id: "user" } } },
          },
        ]),
      ).rejects.toBe(credentialFailure);
      expect(revokeResetLinksAfterPasswordChange).toHaveBeenCalledExactlyOnceWith("user", {
        createdAtLte: undefined,
      });
      // One SECURITY record per failed sweep, each without its message.
      const security = log.records.filter(
        (record) =>
          record.level === "error" &&
          "reason" in record &&
          record.reason === "SECURITY.password_change",
      );
      expect(security).toHaveLength(2);
      expect(JSON.stringify(log.records)).not.toContain(credentialFailure.message);
      expect(JSON.stringify(log.records)).not.toContain(resetFailure.message);
    } finally {
      log.restore();
    }
  });

  it("a rejected change runs neither sweep", async () => {
    const base = await auth.$context;
    await Reflect.apply(auth.options.hooks.after, undefined, [
      {
        path: "/change-password",
        body: { revokeOtherSessions: true },
        context: { ...base, returned: new Error("wrong password") },
      },
    ]);
    expect(revokeCredentialsAfterPasswordChange).not.toHaveBeenCalled();
    expect(revokeResetLinksAfterPasswordChange).not.toHaveBeenCalled();
  });
});

describe("production password account/session hooks", () => {
  it.each(["create", "update"] as const)(
    "account %s.after awaits quarantine after the password-write lock lapses",
    async (kind) => {
      const hooks = auth.options.databaseHooks!.account![kind]!;
      const { withPasswordWriteLock } = await import("./password-write-lock");
      let releaseQuarantine!: () => void;
      const quarantineGate = new Promise<void>((resolve) => {
        releaseQuarantine = resolve;
      });
      let started!: () => void;
      const quarantineStarted = new Promise<void>((resolve) => {
        started = resolve;
      });
      vi.mocked(quarantineUntrustedPasswordWrite).mockImplementationOnce(async () => {
        started();
        await quarantineGate;
      });
      const errorLog = vi.spyOn(console, "error").mockImplementation(() => {});
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
      try {
        const account = {
          id: "account",
          userId: "user",
          accountId: "user",
          providerId: "credential",
          password: "hash",
          createdAt: new Date(),
          updatedAt: new Date(),
        };
        let settled = false;
        const write = withPasswordWriteLock(
          "/admin/set-user-password",
          new Request("https://api.example.test/api/auth/admin/set-user-password", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ userId: "user" }),
          }),
          async () => {
            await Reflect.apply(hooks.before!, undefined, [account, null]);
            await vi.advanceTimersByTimeAsync(25_000);
            await Reflect.apply(hooks.after!, undefined, [account, null]);
            return new Response("written");
          },
          { getSession: async () => null },
        ).then(
          () => {
            settled = true;
            return { completed: true };
          },
          (error: unknown) => {
            settled = true;
            return error;
          },
        );
        expect(
          await Promise.race([quarantineStarted.then(() => true), write.then(() => false)]),
        ).toBe(true);
        expect(quarantineUntrustedPasswordWrite).toHaveBeenCalledExactlyOnceWith("user", {
          hash: passwordPepper.hash,
        });
        await vi.advanceTimersByTimeAsync(0);
        expect(settled).toBe(false);
        releaseQuarantine();
        await expect(write).resolves.toMatchObject({
          status: "CONFLICT",
          body: { code: "PASSWORD_WRITE_UNCONFIRMED" },
        });
      } finally {
        releaseQuarantine();
        errorLog.mockRestore();
        vi.useRealTimers();
      }
    },
  );

  it("session.after removes a rotation whose parent was revoked after its before-check", async () => {
    const hooks = auth.options.databaseHooks!.session!.create!;
    const context = {
      path: "/two-factor/disable",
      context: { session: { session: { id: "parent" } } },
    };
    const session = {
      id: "replacement",
      userId: "user",
      token: "replacement-token",
      expiresAt: new Date(),
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    sessionRows.findFirst.mockResolvedValueOnce({ id: "parent" }).mockResolvedValueOnce(null);
    await Reflect.apply(hooks.before!, undefined, [session, context]);
    await expect(Reflect.apply(hooks.after!, undefined, [session, context])).rejects.toThrow(
      /Session refused/,
    );
    expect(sessionRows.deleteMany).toHaveBeenCalledExactlyOnceWith({
      where: { id: "replacement" },
    });
  });

  it("refuses password-bearing creates, updates and parentless sessions outside their proof", async () => {
    const hooks = auth.options.databaseHooks!;
    const account = {
      id: "account",
      userId: "user",
      accountId: "user",
      providerId: "credential",
      password: "hash",
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    await expect(hooks.account!.create!.before!(account, null)).rejects.toThrow(
      /password-write lock/,
    );
    await expect(hooks.account!.update!.before!({ password: "hash" })).rejects.toThrow(
      /password-write lock/,
    );
    await expect(
      hooks.session!.create!.before!(
        {
          id: "session",
          userId: "user",
          token: "token",
          expiresAt: new Date(),
          createdAt: new Date(),
          updatedAt: new Date(),
        },
        null,
      ),
    ).rejects.toThrow(/Session refused/);
    await expect(
      hooks.account!.create!.before!({ ...account, password: null }, null),
    ).resolves.toBeUndefined();
  });
});

describe("__Host- auth cookies and session IP minimization", () => {
  it("configures __Host- cookies on HTTPS/production and disables session IP tracking", async () => {
    expect(auth.options.advanced).toEqual({
      ipAddress: { disableIpTracking: true },
      useSecureCookies: false,
      cookiePrefix: "__Host-better-auth",
      defaultCookieAttributes: {
        sameSite: "none",
        secure: true,
        httpOnly: true,
        path: "/",
      },
    });
    const { resolveAuthCookieConfig, shouldUseHostAuthCookies } = await import("./cookie-config");
    expect(
      shouldUseHostAuthCookies({ betterAuthUrl: "https://kb.example.test", nodeEnv: "production" }),
    ).toBe(true);
    expect(
      shouldUseHostAuthCookies({ betterAuthUrl: "http://127.0.0.1:3000", nodeEnv: "production" }),
    ).toBe(true);
    expect(
      shouldUseHostAuthCookies({
        betterAuthUrl: "http://localhost:3000",
        nodeEnv: "development",
      }),
    ).toBe(false);
    expect(
      resolveAuthCookieConfig({
        betterAuthUrl: "https://kb.example.test",
        nodeEnv: "production",
        isCrossOrigin: false,
      }),
    ).toEqual({
      useSecureCookies: false,
      cookiePrefix: "__Host-better-auth",
      defaultCookieAttributes: { httpOnly: true, secure: true, path: "/" },
    });
    expect(
      resolveAuthCookieConfig({
        betterAuthUrl: "https://knowledge-base.localhost",
        nodeEnv: "development",
        isCrossOrigin: false,
      }),
    ).toEqual({
      useSecureCookies: false,
      cookiePrefix: "__Host-better-auth",
      defaultCookieAttributes: { httpOnly: true, secure: true, path: "/" },
    });
    expect(
      resolveAuthCookieConfig({
        betterAuthUrl: "https://api.example.test",
        nodeEnv: "production",
        isCrossOrigin: true,
      }),
    ).toEqual({
      useSecureCookies: false,
      cookiePrefix: "__Host-better-auth",
      defaultCookieAttributes: { sameSite: "none", secure: true, httpOnly: true, path: "/" },
    });
    expect(
      resolveAuthCookieConfig({
        betterAuthUrl: "http://localhost:3000",
        nodeEnv: "development",
        isCrossOrigin: false,
      }),
    ).toEqual({
      useSecureCookies: false,
      cookiePrefix: "better-auth",
      defaultCookieAttributes: { httpOnly: true, secure: false, path: "/" },
    });
    expect(
      resolveAuthCookieConfig({
        betterAuthUrl: "http://localhost:3000",
        nodeEnv: "development",
        isCrossOrigin: true,
      }),
    ).toEqual({
      useSecureCookies: false,
      cookiePrefix: "better-auth",
      defaultCookieAttributes: { sameSite: "none", secure: true, httpOnly: true, path: "/" },
    });
  });

  it("emits RFC 6265bis __Host- cookies (including cookieCache), rejects legacy __Secure- cookies, and falls back on plain HTTP", async () => {
    const { memoryAdapter } = await import("better-auth/adapters/memory");
    const { admin: realAdmin, twoFactor: realTwoFactor } = await import("better-auth/plugins");
    const { resolveAuthCookieConfig } = await import("./cookie-config");

    const httpsDb: Record<string, Record<string, unknown>[]> = {
      user: [],
      account: [],
      session: [],
      twoFactor: [],
    };
    const httpsAuth = betterAuth({
      appName: "KnowledgeBase",
      baseURL: "https://kb.example.test",
      secret: "disposable-unit-test-secret-with-no-external-use",
      database: memoryAdapter(httpsDb),
      session: { cookieCache: { enabled: true, maxAge: 60 } },
      advanced: {
        ipAddress: { disableIpTracking: true },
        ...resolveAuthCookieConfig({
          betterAuthUrl: "https://kb.example.test",
          nodeEnv: "production",
          isCrossOrigin: false,
        }),
      },
      emailAndPassword: { enabled: true },
      rateLimit: { enabled: false },
      plugins: [realAdmin({ defaultRole: "user" }), realTwoFactor({ issuer: "KnowledgeBase" })],
    });
    const ctx = await httpsAuth.$context;
    for (const cookieKey of ["session_token", "session_data", "two_factor", "admin_session"]) {
      const cookie = ctx.createAuthCookie(cookieKey);
      expect(cookie.name).toBe(`__Host-better-auth.${cookieKey}`);
      expect(cookie.attributes.secure).toBe(true);
      expect(cookie.attributes.httpOnly).toBe(true);
      expect(cookie.attributes.path).toBe("/");
      expect(cookie.attributes.domain).toBeUndefined();
    }

    const signedUp = await httpsAuth.handler(
      new Request("https://kb.example.test/api/auth/sign-up/email", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: "https://kb.example.test",
          "x-forwarded-for": "198.51.100.7",
          "cf-connecting-ip": "203.0.113.201",
          "x-real-ip": "203.0.113.202",
        },
        body: JSON.stringify({
          name: "Host Cookie",
          email: "host-cookie@example.test",
          password: "test-password-12345",
        }),
      }),
    );
    expect(signedUp.status).toBe(200);
    // Session IP tracking is disabled even when forwarded IP headers are sent.
    expect(httpsDb.session?.[0]?.ipAddress).toBe("");

    const setCookies = signedUp.headers.getSetCookie();
    const sessionSetCookie = setCookies.find((c) =>
      c.startsWith("__Host-better-auth.session_token="),
    );
    expect(sessionSetCookie).toBeDefined();
    expect(sessionSetCookie).toMatch(/;\s*Secure(?:;|$)/i);
    expect(sessionSetCookie).toMatch(/;\s*HttpOnly(?:;|$)/i);
    expect(sessionSetCookie).toMatch(/;\s*Path=\/(?:;|$)/i);
    expect(sessionSetCookie).not.toMatch(/;\s*Domain=/i);

    const hostPair = sessionSetCookie!.split(";")[0]!;
    const okSession = await httpsAuth.handler(
      new Request("https://kb.example.test/api/auth/get-session", {
        headers: { cookie: hostPair },
      }),
    );
    expect(await okSession.json()).toMatchObject({
      user: { email: "host-cookie@example.test" },
    });
    const cacheSetCookie = okSession.headers
      .getSetCookie()
      .find((c) => c.startsWith("__Host-better-auth.session_data="));
    expect(cacheSetCookie).toBeDefined();
    expect(cacheSetCookie).toMatch(/;\s*Secure(?:;|$)/i);
    expect(cacheSetCookie).toMatch(/;\s*HttpOnly(?:;|$)/i);
    expect(cacheSetCookie).toMatch(/;\s*Path=\/(?:;|$)/i);
    expect(cacheSetCookie).not.toMatch(/;\s*Domain=/i);

    // Legacy pre-upgrade `__Secure-` cookies carrying the same value are not
    // accepted (one-time browser sign-out on upgrade).
    const legacyPair = hostPair.replace(/^__Host-/, "__Secure-");
    const legacySession = await httpsAuth.handler(
      new Request("https://kb.example.test/api/auth/get-session", {
        headers: { cookie: legacyPair },
      }),
    );
    expect(await legacySession.json()).toBeNull();

    // Sign-out expires the __Host- cookie with matching host-prefix attributes.
    const signedOut = await httpsAuth.handler(
      new Request("https://kb.example.test/api/auth/sign-out", {
        method: "POST",
        headers: {
          origin: "https://kb.example.test",
          cookie: hostPair,
        },
      }),
    );
    expect(signedOut.status).toBe(200);
    const expired = signedOut.headers
      .getSetCookie()
      .find((c) => c.startsWith("__Host-better-auth.session_token=;"));
    expect(expired).toBeDefined();
    expect(expired).toMatch(/Max-Age=0/i);
    expect(expired).toMatch(/;\s*Secure(?:;|$)/i);
    expect(expired).toMatch(/;\s*Path=\/(?:;|$)/i);
    expect(expired).not.toMatch(/;\s*Domain=/i);

    // Plain-HTTP dev/test falls back to unprefixed cookies without Secure.
    const httpDb: Record<string, Record<string, unknown>[]> = {
      user: [],
      account: [],
      session: [],
    };
    const httpAuth = betterAuth({
      baseURL: "http://localhost:3000",
      secret: "disposable-unit-test-secret-with-no-external-use",
      database: memoryAdapter(httpDb),
      advanced: {
        ipAddress: { disableIpTracking: true },
        ...resolveAuthCookieConfig({
          betterAuthUrl: "http://localhost:3000",
          nodeEnv: "development",
          isCrossOrigin: false,
        }),
      },
      emailAndPassword: { enabled: true },
      rateLimit: { enabled: false },
    });
    const httpSignedUp = await httpAuth.handler(
      new Request("http://localhost:3000/api/auth/sign-up/email", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: "http://localhost:3000",
        },
        body: JSON.stringify({
          name: "Http Dev",
          email: "http-dev@example.test",
          password: "test-password-12345",
        }),
      }),
    );
    expect(httpSignedUp.status).toBe(200);
    const httpSetCookie = httpSignedUp.headers
      .getSetCookie()
      .find((c) => c.startsWith("better-auth.session_token="));
    expect(httpSetCookie).toBeDefined();
    expect(httpSetCookie).not.toMatch(/;\s*Secure(?:;|$)/i);
    expect(httpSetCookie).toMatch(/;\s*Path=\/(?:;|$)/i);
    expect(httpSetCookie).not.toMatch(/;\s*Domain=/i);
    const httpSession = await httpAuth.handler(
      new Request("http://localhost:3000/api/auth/get-session", {
        headers: { cookie: httpSetCookie!.split(";")[0]! },
      }),
    );
    expect(await httpSession.json()).toMatchObject({ user: { email: "http-dev@example.test" } });
  });

  it("clears legacy session ipAddress in the session-create hook before insert", async () => {
    const before = auth.options.databaseHooks?.session?.create?.before;
    if (!before) throw new Error("session create hook missing");
    const baseSession = {
      id: "rotated-session",
      userId: "user",
      token: "t",
      ipAddress: "203.0.113.70",
      expiresAt: new Date(Date.now() + 60_000),
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    const result = await Reflect.apply(before, undefined, [
      baseSession,
      { path: "/sign-in/social" },
    ]);
    expect(result).toEqual({
      data: { ...baseSession, ipAddress: "" },
    });
  });
});

describe("two-factor TOTP issuer", () => {
  function configuredTwoFactorIssuer(instance: { options: { plugins?: unknown[] } }): unknown {
    const plugin = instance.options.plugins?.find(
      (entry): entry is { id: string; options?: { issuer?: unknown } } =>
        Boolean(entry && typeof entry === "object" && "id" in entry && entry.id === "two-factor"),
    );
    return plugin?.options?.issuer;
  }

  async function issueTotpUrisForConfiguredName(configuredName: string, requestedIssuer?: string) {
    const [{ memoryAdapter }, { twoFactor: realTwoFactor }] = await Promise.all([
      import("better-auth/adapters/memory"),
      import("better-auth/plugins"),
    ]);
    serverEnvMock.resolveAppName.mockReturnValue(configuredName);
    vi.resetModules();
    const { auth: reloadedAuth } = await import("./index");
    const resolvedIssuer = configuredTwoFactorIssuer(reloadedAuth);
    const resolvedAppName = reloadedAuth.options.appName;
    expect(resolvedAppName).toBe(configuredName);
    expect(resolvedIssuer).toBe(configuredName);

    const db: Record<string, Record<string, unknown>[]> = {
      user: [],
      account: [],
      session: [],
      twoFactor: [],
      verification: [],
    };
    const testSecret = "disposable-totp-issuer-test-secret-with-no-external-use";
    const instance = betterAuth({
      appName: resolvedAppName,
      baseURL: "https://kb.example.test",
      secret: testSecret,
      database: memoryAdapter(db),
      emailAndPassword: { enabled: true },
      hooks: {
        before: reloadedAuth.options.hooks.before,
        after: reloadedAuth.options.hooks.after,
      },
      rateLimit: { enabled: false },
      plugins: [realTwoFactor({ issuer: String(resolvedIssuer) })],
    });
    const email = "totp-user@example.test";
    const password = "test-password-12345";
    const signUp = await instance.handler(
      new Request("https://kb.example.test/api/auth/sign-up/email", {
        method: "POST",
        headers: { "content-type": "application/json", origin: "https://kb.example.test" },
        body: JSON.stringify({ name: "Totp User", email, password }),
      }),
    );
    expect(signUp.status).toBe(200);
    const cookie = signUp.headers
      .getSetCookie()
      .map((entry) => entry.split(";")[0])
      .filter(Boolean)
      .join("; ");

    const enablePayload =
      requestedIssuer === undefined
        ? { password, method: "totp" }
        : { password, method: "totp", issuer: requestedIssuer };
    const enabled = await instance.handler(
      new Request("https://kb.example.test/api/auth/two-factor/enable", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: "https://kb.example.test",
          cookie,
        },
        body: JSON.stringify(enablePayload),
      }),
    );
    expect(enabled.status).toBe(200);
    const enableBody = (await enabled.json()) as { totpURI?: string };

    const fetched = await instance.handler(
      new Request("https://kb.example.test/api/auth/two-factor/get-totp-uri", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: "https://kb.example.test",
          cookie,
        },
        body: JSON.stringify({ password }),
      }),
    );
    expect(fetched.status).toBe(200);
    const fetchBody = (await fetched.json()) as { totpURI?: string };

    return {
      email,
      password,
      cookie,
      db,
      testSecret,
      enableTotpURI: enableBody.totpURI ?? "",
      getTotpURI: fetchBody.totpURI ?? "",
    };
  }

  afterEach(() => {
    serverEnvMock.corsOrigin = "https://web.example.test";
    serverEnvMock.resolveAppName.mockReturnValue("KnowledgeBase");
  });

  it("uses the product display name by default on both enable and get-totp-uri (never the slug)", async () => {
    expect(auth.options.appName).toBe("KnowledgeBase");
    expect(configuredTwoFactorIssuer(auth)).toBe("KnowledgeBase");

    const expectedImage = "https://web.example.test/pwa-512x512.png";
    const { email, enableTotpURI, getTotpURI } =
      await issueTotpUrisForConfiguredName("KnowledgeBase");
    for (const uri of [enableTotpURI, getTotpURI]) {
      const parsed = new URL(uri);
      expect(parsed.protocol).toBe("otpauth:");
      expect(parsed.host).toBe("totp");
      expect(parsed.pathname).toBe(
        `/${encodeURIComponent("KnowledgeBase")}:${encodeURIComponent(email)}`,
      );
      expect(parsed.searchParams.get("issuer")).toBe("KnowledgeBase");
      expect(parsed.searchParams.get("image")).toBe(expectedImage);
      expect(uri).toContain(`image=${encodeURIComponent(expectedImage)}`);
      expect(uri).not.toContain("knowledge-base");
      expect(uri).not.toContain("Better%20Auth");
    }
  });

  it("flows a custom configured display name through to both enable and get-totp-uri", async () => {
    const customName = "Acme Docs";
    const expectedImage = "https://web.example.test/pwa-512x512.png";
    const { email, enableTotpURI, getTotpURI } = await issueTotpUrisForConfiguredName(customName);
    for (const uri of [enableTotpURI, getTotpURI]) {
      const parsed = new URL(uri);
      expect(parsed.protocol).toBe("otpauth:");
      expect(parsed.host).toBe("totp");
      expect(parsed.pathname).toBe(
        `/${encodeURIComponent(customName)}:${encodeURIComponent(email)}`,
      );
      expect(parsed.searchParams.get("issuer")).toBe(customName);
      expect(parsed.searchParams.get("image")).toBe(expectedImage);
      expect(uri).toContain(`image=${encodeURIComponent(expectedImage)}`);
    }
  });

  it.each(["knowledge-base", "Better Auth"])(
    "ignores a client-supplied issuer override (%s) on /two-factor/enable via the production before hook",
    async (spoofedIssuer) => {
      const customName = "Acme Docs";
      const expectedImage = "https://web.example.test/pwa-512x512.png";
      const { email, enableTotpURI, getTotpURI } = await issueTotpUrisForConfiguredName(
        customName,
        spoofedIssuer,
      );
      for (const uri of [enableTotpURI, getTotpURI]) {
        const parsed = new URL(uri);
        expect(parsed.pathname).toBe(
          `/${encodeURIComponent(customName)}:${encodeURIComponent(email)}`,
        );
        expect(parsed.searchParams.get("issuer")).toBe(customName);
        expect(parsed.searchParams.get("image")).toBe(expectedImage);
        expect(uri).not.toContain(encodeURIComponent(spoofedIssuer));
      }
    },
  );

  it("falls back to BETTER_AUTH_URL origin for the otpauth image param when CORS_ORIGIN is unset", async () => {
    serverEnvMock.corsOrigin = undefined;
    const expectedImage = "https://api.example.test/pwa-512x512.png";
    const { enableTotpURI, getTotpURI } = await issueTotpUrisForConfiguredName("KnowledgeBase");
    for (const uri of [enableTotpURI, getTotpURI]) {
      const parsed = new URL(uri);
      expect(parsed.searchParams.get("image")).toBe(expectedImage);
      expect(uri).toContain(`image=${encodeURIComponent(expectedImage)}`);
    }
  });

  it("verifies existing TOTP enrolments created under the legacy slug after the issuer changes", async () => {
    const [{ memoryAdapter }, { symmetricDecrypt }, { twoFactor: realTwoFactor }] =
      await Promise.all([
        import("better-auth/adapters/memory"),
        import("better-auth/crypto"),
        import("better-auth/plugins"),
      ]);
    const db: Record<string, Record<string, unknown>[]> = {
      user: [],
      account: [],
      session: [],
      twoFactor: [],
      verification: [],
    };
    const testSecret = "disposable-totp-compat-test-secret-with-no-external-use";
    const password = "test-password-12345";
    const legacyAuth = betterAuth({
      baseURL: "https://kb.example.test",
      secret: testSecret,
      database: memoryAdapter(db),
      emailAndPassword: { enabled: true },
      rateLimit: { enabled: false },
      plugins: [realTwoFactor({ issuer: "knowledge-base" })],
    });
    const signUp = await legacyAuth.handler(
      new Request("https://kb.example.test/api/auth/sign-up/email", {
        method: "POST",
        headers: { "content-type": "application/json", origin: "https://kb.example.test" },
        body: JSON.stringify({ name: "Legacy User", email: "legacy@example.test", password }),
      }),
    );
    expect(signUp.status).toBe(200);
    const cookie = signUp.headers
      .getSetCookie()
      .map((entry) => entry.split(";")[0])
      .filter(Boolean)
      .join("; ");
    const enabled = await legacyAuth.handler(
      new Request("https://kb.example.test/api/auth/two-factor/enable", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: "https://kb.example.test",
          cookie,
        },
        body: JSON.stringify({ password, method: "totp" }),
      }),
    );
    expect(enabled.status).toBe(200);
    const encryptedSecret = String(db.twoFactor?.[0]?.secret ?? "");
    const rawSecret = await symmetricDecrypt({ key: testSecret, data: encryptedSecret });

    // Upgrade the server's configured display name and verify a TOTP code against
    // the same stored secret — issuer is only an otpauth URI label.
    const upgradedAuth = betterAuth({
      appName: "Acme Docs",
      baseURL: "https://kb.example.test",
      secret: testSecret,
      database: memoryAdapter(db),
      emailAndPassword: { enabled: true },
      rateLimit: { enabled: false },
      plugins: [realTwoFactor({ issuer: "Acme Docs" })],
    });
    const { code } = await upgradedAuth.api.generateTOTP({ body: { secret: rawSecret } });
    const verified = await upgradedAuth.handler(
      new Request("https://kb.example.test/api/auth/two-factor/verify-totp", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: "https://kb.example.test",
          cookie,
        },
        body: JSON.stringify({ code }),
      }),
    );
    expect(verified.status).toBe(200);
  });
});
