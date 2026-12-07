import { createHmac, randomUUID } from "node:crypto";
import type { Session } from "@knowledge-base/auth";
import { createRouterClient } from "@orpc/server";
import { Hono } from "hono";
import { cors } from "hono/cors";
import { afterAll, describe, expect, it, vi } from "vitest";
import { mockDeep } from "vitest-mock-extended";
import type { KbRuntimeConfig } from "../../../packages/api/src/lib/kb/runtime";
import { openKbPostgresClusterFromEnv } from "../../../packages/test-utils/src/kb/index.js";

// Real Better Auth, its adapter/hooks, and oRPC authority transactions on an
// owned disposable Postgres. Only configuration, mail and the DB handle change.
const { Secret } = await vi.hoisted(() => import("@knowledge-base/env/secret"));
const SECRET = "admin-gate-fixture-secret-admin-gate-fixture";
const handle = vi.hoisted(() => ({ client: undefined as object | undefined }));
vi.mock("@knowledge-base/env/shared", () => ({
  env: { NODE_ENV: "test", DATABASE_POOL_MAX: 10 },
}));
vi.mock("@knowledge-base/queue", () => ({ redisConnection: {} }));
vi.mock("@knowledge-base/env/server", () => ({
  env: {
    NODE_ENV: "test",
    BETTER_AUTH_URL: "https://api.example.test",
    BETTER_AUTH_SECRET: new Secret("admin-gate-fixture-secret-admin-gate-fixture"),
    CORS_ORIGIN: undefined,
  },
  ADMIN_EMAIL: undefined,
  SIGNUP_ENABLED: true,
  SSO_ENABLED: false,
  FORCE_SSO: false,
  resolveAppName: () => "KnowledgeBase",
}));
vi.mock("@knowledge-base/mailer", () => ({
  isEmailConfigured: () => false,
  renderResetPassword: () => ({ subject: "reset", html: "" }),
  renderTwoFactorOtp: () => ({ subject: "otp", html: "" }),
  renderVerifyEmail: () => ({ subject: "verify", html: "" }),
  renderInviteUser: () => ({ subject: "invite", html: "" }),
  sendEmail: async () => {},
}));
vi.mock("@knowledge-base/db", () => ({
  default: new Proxy(
    {},
    {
      get: (_target, prop) => {
        if (prop === "then") return undefined;
        if (!handle.client) throw new Error("no fixture client");
        const value: unknown = Reflect.get(handle.client, prop);
        return typeof value === "function" ? value.bind(handle.client) : value;
      },
    },
  ),
}));
// This fixture never sends an invite. Avoid importing the Redis producer for
// the unrelated invite budget while retaining real user mutation procedures.
vi.mock("../../../packages/api/src/lib/procedure-budget", () => ({
  createProcedureBudget: () => async () => {},
}));

const cluster = await openKbPostgresClusterFromEnv();
const database = await cluster.createDatabase();
database.applyPrismaSchema();
const prisma = database.createPrismaClient("runtime");
handle.client = prisma;
const { auth } = await import("@knowledge-base/auth");
const { betterAuthAdminGate } = await import("./better-auth-admin-gate");
const { sessionMiddleware } = await import("./session-middleware");
const { usersRouter } = await import("../../../packages/api/src/routers/users");
const { configureKbRuntime, resetKbRuntimeForTests } = await import(
  "../../../packages/api/src/lib/kb/runtime"
);
const { createKbWriteCoordinator } = await import("./kb-write-coordinator");
// There are no KBs or filesystem mutations in this fixture. The real
// coordinator still owns the authority lock and committing SQL transaction.
const coordinator = createKbWriteCoordinator({
  connectionString: database.urls.runtime,
  assertFence: () => {},
  closeAdmission: async () => {},
});
const runtime: KbRuntimeConfig = { ...mockDeep<KbRuntimeConfig>(), prisma, coordinator };
configureKbRuntime(runtime);

const ORIGIN = "https://api.example.test";
const app = new Hono();
app.use("/api/auth/*", betterAuthAdminGate);
app.use("*", cors({ origin: "https://api.example.test", credentials: true }));
app.all("/api/auth/*", (c) => auth.handler(c.req.raw));
const sessionApp = new Hono<{ Variables: { session: Session | null } }>();
sessionApp.use("*", sessionMiddleware);
sessionApp.get("/private", (c) => c.json({ authenticated: c.get("session") !== null }));

afterAll(async () => {
  await coordinator.shutdown();
  resetKbRuntimeForTests();
  await prisma.$disconnect();
  await database.close();
  await cluster.close();
});

async function user(role = "user") {
  return prisma.user.create({
    data: {
      email: `${randomUUID()}@example.test`,
      name: "Gate fixture",
      role,
      emailVerified: true,
      twoFactorEnabled: role === "admin",
    },
  });
}
async function session(userId: string, impersonatedBy?: string) {
  const row = await prisma.session.create({
    data: {
      userId,
      token: randomUUID(),
      expiresAt: new Date(Date.now() + 600_000),
      impersonatedBy,
    },
  });
  const context = await auth.$context;
  const signature = createHmac("sha256", SECRET).update(row.token).digest("base64");
  return {
    row,
    headers: new Headers({
      cookie: `${context.authCookies.sessionToken.name}=${encodeURIComponent(`${row.token}.${signature}`)}`,
      origin: ORIGIN,
      "content-type": "application/json",
    }),
  };
}
async function request(path: string, headers: Headers, body: unknown, method = "POST") {
  return app.request(`${ORIGIN}/api/auth/admin/${path}`, {
    method,
    headers,
    ...(method === "GET" || method === "HEAD" ? {} : { body: JSON.stringify(body) }),
  });
}

// There are intentionally no allowed HTTP admin plugin endpoints in KB:
// private KB identity forbids impersonation; user management is via oRPC.
describe("admin plugin has an empty HTTP allowlist on real Better Auth", () => {
  it("refuses every management endpoint, unknown future endpoints and path near misses without writes", async () => {
    const admin = await user("admin");
    const target = await user();
    const loggedIn = await session(admin.id);
    expect((await auth.api.getSession({ headers: loggedIn.headers }))?.user.id).toBe(admin.id);
    const before = await prisma.user.findUniqueOrThrow({ where: { id: target.id } });
    const count = await prisma.user.count();
    for (const path of [
      "update-user",
      "unban-user",
      "set-user-password",
      "create-user",
      "revoke-user-session",
      "revoke-user-sessions",
      "remove-user",
      "set-role",
      "ban-user",
      "list-users",
      "get-user",
      "list-user-sessions",
      "has-permission",
      "impersonate-user",
      "stop-impersonating",
      "future-admin-endpoint",
      "update-user/",
      "UPDATE-USER",
      "/update-user",
      "update-user/extra",
      "update%2Duser",
    ]) {
      for (const method of ["POST", "GET", "HEAD", "PUT", "PATCH", "DELETE", "OPTIONS"]) {
        const response = await request(
          path,
          loggedIn.headers,
          {
            userId: target.id,
            email: `${randomUUID()}@example.test`,
            name: "Changed",
            role: "admin",
            newPassword: "fixture-password-123456",
            sessionToken: loggedIn.row.token,
            data: { createdAt: "2099-01-01T00:00:00.000Z" },
          },
          method,
        );
        expect(response.status, `${method} ${path}`).toBe(403);
        if (method !== "HEAD")
          expect(await response.json()).toMatchObject({ error: "USE_ORPC_USER_MANAGEMENT" });
        expect(await prisma.user.findUniqueOrThrow({ where: { id: target.id } })).toEqual(before);
        expect(await prisma.user.count()).toBe(count);
        expect(await prisma.session.findUnique({ where: { id: loggedIn.row.id } })).not.toBeNull();
      }
    }
  });

  it("blocks namespace aliases and root paths before CORS preflight", async () => {
    const admin = await user("admin");
    const loggedIn = await session(admin.id);
    for (const path of [
      "/api/auth/admin",
      "/api/auth/admin/",
      "/api/auth/ADMIN/update-user",
      "/api/auth/%61dmin/update-user",
      "/api/auth//admin/update-user",
      "/api/auth/admin%2Fupdate-user",
      "/api/auth/admin/%broken",
    ]) {
      for (const method of ["POST", "OPTIONS", "HEAD"]) {
        const headers = new Headers(loggedIn.headers);
        headers.set("access-control-request-method", "POST");
        const response = await app.request(`${ORIGIN}${path}`, { method, headers });
        expect(response.status, `${method} ${path}`).toBe(403);
        if (method !== "HEAD")
          expect(await response.json()).toMatchObject({ error: "USE_ORPC_USER_MANAGEMENT" });
      }
    }
  });

  it.each([
    ["createdAt", "2099-01-01T00:00:00.000Z"],
    ["updatedAt", "2099-01-01T00:00:00.000Z"],
    ["twoFactorEnabled", true],
    ["banReason", "attacker supplied"],
    ["locale", "es-MX"],
    ["unknownColumn", "unknown"],
    ["id", "chosen-id"],
    ["email", "chosen@example.test"],
    ["emailVerified", false],
    ["role", "admin"],
    ["banned", true],
    ["banExpires", null],
    ["authorityVersion", 999],
    ["twoFactorGraceStartedAt", "2099-01-01T00:00:00.000Z"],
  ])(
    "refuses update-user field %s and leaves the complete user row unchanged",
    async (key, value) => {
      const admin = await user("admin");
      const target = await user();
      const loggedIn = await session(admin.id);
      const before = await prisma.user.findUniqueOrThrow({ where: { id: target.id } });
      const response = await request("update-user", loggedIn.headers, {
        userId: target.id,
        data: { [key]: value },
      });
      expect(response.status).toBe(403);
      expect(await response.json()).toMatchObject({ error: "USE_ORPC_USER_MANAGEMENT" });
      expect(await prisma.user.findUniqueOrThrow({ where: { id: target.id } })).toEqual(before);
    },
  );
});

describe("impersonation revocation follows the admin on real Postgres", () => {
  it.each(["archive", "remove", "setRole"] as const)(
    "%s removes legacy derived sessions but preserves the impersonated user's ordinary session",
    async (operation) => {
      const actor = await user("admin");
      const target = await user("admin");
      const recipient = await user();
      const actorSession = await session(actor.id);
      const derived = await session(recipient.id, target.id);
      const ordinary = await session(recipient.id);
      expect(
        (await (await auth.$context).internalAdapter.findSession(derived.row.token))?.session
          .impersonatedBy,
      ).toBe(target.id);
      const actorSnapshot = await auth.api.getSession({ headers: actorSession.headers });
      expect(actorSnapshot).not.toBeNull();
      const client = createRouterClient(usersRouter, {
        context: { session: actorSnapshot, clientIp: undefined },
      });
      if (operation === "setRole") await client.setRole({ userId: target.id, role: "user" });
      else await client[operation]({ userId: target.id });
      expect(await prisma.session.findUnique({ where: { id: derived.row.id } })).toBeNull();
      expect(await auth.api.getSession({ headers: derived.headers })).toBeNull();
      expect(
        await (await sessionApp.request(`${ORIGIN}/private`, { headers: derived.headers })).json(),
      ).toEqual({ authenticated: false });
      expect((await auth.api.getSession({ headers: ordinary.headers }))?.user.id).toBe(
        recipient.id,
      );
    },
  );
});
