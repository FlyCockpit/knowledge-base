import { logEvent } from "@knowledge-base/env/log";
import type { MiddlewareHandler } from "hono";
import { routePath } from "hono/route";

/**
 * Health/readiness probes and built client static assets whose successful
 * GET/HEAD responses are omitted from the production access log so startup
 * notices (such as the one-time `[bootstrap]` token) stay visible in short log
 * views. Errors (status >= 400) and non-GET/HEAD requests are always logged.
 */
const QUIET_PROBE_PATHS = new Set(["/health", "/ready"]);
const QUIET_STATIC_ROOT_PATHS = new Set([
  "/favicon.ico",
  "/manifest.webmanifest",
  "/offline.html",
  "/registerSW.js",
  "/sw.js",
]);
const QUIET_STATIC_ROOT_PATTERNS = [
  /^\/(?:apple-touch-icon|maskable-icon|pwa)-[a-z0-9-]+\.png$/,
  /^\/workbox-[a-z0-9_-]+\.js$/,
];

function requestPathname(url: string): string {
  try {
    return new URL(url, "http://localhost").pathname;
  } catch {
    return "";
  }
}

function isQuietAccessLogPath(pathname: string): boolean {
  if (QUIET_PROBE_PATHS.has(pathname)) return true;
  if (pathname.startsWith("/assets/")) return true;
  if (QUIET_STATIC_ROOT_PATHS.has(pathname)) return true;
  return QUIET_STATIC_ROOT_PATTERNS.some((pattern) => pattern.test(pathname));
}

export interface RequestLogOptions {
  /**
   * When true (production), omit access-log records for successful
   * (status < 400) GET/HEAD health/readiness probes and static asset requests.
   * Errors and all other requests are still logged.
   */
  quietProbesAndAssets?: boolean;
}

/**
 * One fixed `http.request` record per request: the matched route
 * TEMPLATE (`/api/auth/*`, `/git/:kb/*`), never the raw path or query, so a
 * reset-password or verification token in the URL never reaches a log line;
 * plus method, status, duration and the request id.
 */
export function requestLog(
  options?: RequestLogOptions,
): MiddlewareHandler<{ Variables: { requestId?: string } }> {
  const quietProbesAndAssets = options?.quietProbesAndAssets === true;
  return async (c, next) => {
    const started = performance.now();
    const { method } = c.req;
    const quiet =
      quietProbesAndAssets &&
      (method === "GET" || method === "HEAD") &&
      isQuietAccessLogPath(requestPathname(c.req.url));
    let threw = false;
    try {
      await next();
    } catch (err) {
      threw = true;
      throw err;
    } finally {
      const status = threw && c.res.status < 400 ? 500 : c.res.status;
      if (!quiet || threw || status >= 400) {
        // Hono keeps the last EXECUTED route index after next(); later matching
        // catch-all handlers may be registered but never run.
        let route = "unmatched";
        try {
          route = routePath(c) || route;
        } catch {
          // No route matched (e.g. a 404 before routing).
        }
        logEvent("http.request", {
          requestId: c.get("requestId"),
          method,
          route,
          status,
          durationMs: Math.round(performance.now() - started),
        });
      }
    }
  };
}
