import type { Context, Next } from "hono";

const useOrpcUserManagement = {
  error: "USE_ORPC_USER_MANAGEMENT",
  error_description: "Use the oRPC users procedures for user management.",
};

// No client uses the Better Auth admin HTTP API. All user management goes
// through oRPC; impersonation is deliberately disabled in this app. The
// endpoint allowlist is empty, including unknown future plugin endpoints.
export async function betterAuthAdminGate(c: Context, next: Next) {
  // Classify aliases once, before Better Auth can normalize them differently.
  // Never normalize a near-miss into an allowed endpoint.
  let path: string;
  try {
    path = decodeURIComponent(c.req.path).replace(/\/+/g, "/").toLowerCase();
  } catch {
    return c.json(useOrpcUserManagement, 403);
  }
  if (path !== "/api/auth/admin" && !path.startsWith("/api/auth/admin/")) {
    return next();
  }
  return c.json(useOrpcUserManagement, 403);
}
