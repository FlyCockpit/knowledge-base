import { type Context, Hono } from "hono";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { betterAuthAdminGate } from "./better-auth-admin-gate";

const downstream = vi.fn((c: Context) => c.json({ ok: true }));
let app: Hono;
beforeEach(() => {
  vi.clearAllMocks();
  app = new Hono();
  app.use("/api/auth/*", betterAuthAdminGate);
  app.all("*", downstream);
});

describe("empty admin plugin endpoint allowlist", () => {
  it.each([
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
    "future-endpoint",
  ])("denies every method on %s", async (endpoint) => {
    for (const method of ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"]) {
      const response = await app.request(`/api/auth/admin/${endpoint}`, { method });
      expect(response.status).toBe(403);
      if (method !== "HEAD")
        expect(await response.json()).toEqual({
          error: "USE_ORPC_USER_MANAGEMENT",
          error_description: "Use the oRPC users procedures for user management.",
        });
    }
    expect(downstream).not.toHaveBeenCalled();
  });

  it.each([
    "/api/auth/admin",
    "/api/auth/admin/",
    "/api/auth/admin/update-user/",
    "/api/auth/admin/UPDATE-USER",
    "/api/auth/admin//update-user",
    "/api/auth/ADMIN/update-user",
    "/api/auth//admin/update-user",
    "/api/auth/%61dmin/update-user",
    "/api/auth/admin/%broken",
  ])("denies near-miss %s", async (path) => {
    expect((await app.request(path, { method: "POST" })).status).toBe(403);
    expect(downstream).not.toHaveBeenCalled();
  });

  it("refuses even malformed bodies and credentials", async () => {
    const response = await app.request("/api/auth/admin/update-user", {
      method: "POST",
      headers: { "content-type": "application/json", cookie: "invalid" },
      body: "{",
    });
    expect(response.status).toBe(403);
    expect(downstream).not.toHaveBeenCalled();
  });

  it("leaves non-admin authentication routes available", async () => {
    expect((await app.request("/api/auth/sign-in/email", { method: "POST" })).status).toBe(200);
    expect(downstream).toHaveBeenCalledOnce();
  });
});
