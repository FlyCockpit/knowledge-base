import { prismaAssetQuery } from "@knowledge-base/api/lib/kb/asset-authz";
import {
  AssetRangeError,
  authorizedAssetStream,
} from "@knowledge-base/api/lib/kb/authorized-stream";
import { prismaAuthorityStore } from "@knowledge-base/api/lib/kb/permissions";
import {
  type CredentialVerifier,
  demandToolGroups,
  KbAdmissionError,
  type Principal,
  type TokenPrincipal,
} from "@knowledge-base/api/lib/kb/principal";
import { hashSchema, kbIdSchema, shaSchema } from "@knowledge-base/api/lib/kb/protocol/common";
import type { KbRuntimeConfig } from "@knowledge-base/api/lib/kb/runtime";
import { logInternalError } from "@knowledge-base/env/log";
import { type Context, Hono } from "hono";
import { RateLimiterRes } from "rate-limiter-flexible";
import {
  canonicalizeAuthorizationHeader,
  credentialBucketKey,
  extractCanonicalSessionCookie,
  KB_ASSET_FAIL_CLOSED_RETRY_AFTER_SECONDS,
  type SlidingWindowLimiter,
  type SlidingWindowReservation,
  sanitizeSessionCookieHeader,
  stampAssetRateLimitHeaders,
} from "./kb-asset-rate-limit.js";

/** Full admission supplies the live verifier used before every frame. */
type AssetBearerAdmission = (request: Request) => Promise<{
  principal: TokenPrincipal;
  verifier: CredentialVerifier;
}>;
type AssetRouteOptions = {
  runtime: () => Pick<KbRuntimeConfig, "prisma" | "reposDir" | "blobStore" | "canonicalOrigin">;
  session: (headers: Headers) => Promise<{ user: { id: string } } | null>;
  bearer?: AssetBearerAdmission;
  isShuttingDown?: () => boolean;
  /**
   * Sliding-window asset-read limiter keyed per account (`uid:<userId>`) for
   * signed-in cookie/bearer reads and per IP for anonymous/rejected traffic.
   */
  rateLimiter?: SlidingWindowLimiter;
  /**
   * Per-credential pre-auth sliding-window limiter (`b:<sha256>` / `c:<sha256>`).
   * Atomically reserved before `bearer()` / `session()` and mirrored with
   * account exhaustion so replaying a valid exhausted credential or repeating
   * an invalid credential returns 429 without touching Postgres or JWKS.
   */
  credLimiter?: SlidingWindowLimiter;
  /**
   * NAT-tolerant per-IP reserve-then-refund ceiling for unverified credential
   * checks (`5×` the per-account request budget). Every valid authentication
   * refunds its reservation so valid users behind a shared NAT IP stay
   * isolated from normal invalid-attempt exhaustion, while concurrent or
   * rotating distinct invalid credentials are still bounded before Postgres/JWKS.
   */
  ipAuthCeiling?: SlidingWindowLimiter;
  /** Client IP resolver for anonymous/rejected rate-limit keys. */
  resolveIp?: (c: Context) => string;
  /** Whether Better-Auth uses `__Host-` cookies on this server (matches `shouldUseHostAuthCookies`). */
  useHostCookies?: boolean;
  chargeAssetWork?: (c: Context, points: number, principal: Principal) => Promise<void>;
};

class RateLimitStoreError extends Error {
  constructor(cause: unknown) {
    super("Rate limit store unavailable", { cause });
  }
}

export function createKbAssetRoutes(options: AssetRouteOptions) {
  // requestId: set by the server-wide request-id middleware when mounted.
  // session: optionally pre-populated in unit harnesses; in production
  // `/kb-assets/:kbId/:hash` resolves cookies lazily after pre-auth rate limits.
  const app = new Hono<{
    Variables: { requestId?: string; session?: { user: { id: string } } | null };
  }>();
  const ipKey = (c: Context) => options.resolveIp?.(c) ?? "unknown";
  const hasLimiters = Boolean(options.rateLimiter || options.credLimiter || options.ipAuthCeiling);

  const chargeLimiter = async (
    c: Context,
    limiter: SlidingWindowLimiter | undefined,
    key: string,
    points: number,
    stampOnAllow = true,
  ): Promise<RateLimiterRes | null> => {
    if (!limiter) return null;
    try {
      const res = await limiter.consume(key, points);
      if (stampOnAllow) stampAssetRateLimitHeaders(c, limiter, res);
      return res;
    } catch (error) {
      if (error instanceof RateLimiterRes) {
        stampAssetRateLimitHeaders(c, limiter, error);
        throw error;
      }
      throw new RateLimitStoreError(error);
    }
  };

  const reserveLimiter = async (
    c: Context,
    limiter: SlidingWindowLimiter | undefined,
    key: string,
    points: number,
  ): Promise<SlidingWindowReservation | null> => {
    if (!limiter) return null;
    try {
      return await limiter.reserve(key, points);
    } catch (error) {
      if (error instanceof RateLimiterRes) {
        stampAssetRateLimitHeaders(c, limiter, error);
        throw error;
      }
      throw new RateLimitStoreError(error);
    }
  };

  const refundBestEffort = async (
    limiter: SlidingWindowLimiter | undefined,
    key: string,
    reservation: SlidingWindowReservation | null,
  ) => {
    if (!limiter || !reservation) return;
    try {
      await limiter.refund(key, reservation.bucketSec, 1);
    } catch {
      // Never convert an already-verified request into a 503 on a refund blip.
    }
  };

  const blockBestEffort = async (credKey: string | null, durationMs: number) => {
    if (!credKey || !options.credLimiter) return;
    try {
      await options.credLimiter.blockFor(credKey, durationMs);
    } catch {
      // Best-effort pre-auth short-circuit; account quota remains authoritative.
    }
  };

  const mirrorWorkBestEffort = async (
    credKey: string | null,
    points: number,
    accountRes: RateLimiterRes | null,
  ) => {
    if (!credKey || !options.credLimiter) return;
    try {
      await options.credLimiter.consume(credKey, points);
    } catch {
      // Never abort an already-admitted account stream on credential-mirror skew.
    }
    if (accountRes && accountRes.remainingPoints <= 0) {
      await blockBestEffort(credKey, accountRes.msBeforeNext);
    }
  };

  const chargeAccount = async (
    c: Context,
    userId: string,
    points: number,
    credKey: string | null,
    mirrorWork = false,
  ) => {
    if (!options.rateLimiter) return;
    try {
      const res = await chargeLimiter(c, options.rateLimiter, `uid:${userId}`, points, true);
      if (mirrorWork) {
        await mirrorWorkBestEffort(credKey, points, res);
      } else if (res && res.remainingPoints <= 0) {
        await blockBestEffort(credKey, res.msBeforeNext);
      }
    } catch (error) {
      if (error instanceof RateLimiterRes && (points <= 1 || error.remainingPoints <= 0)) {
        await blockBestEffort(credKey, error.msBeforeNext);
      }
      throw error;
    }
  };

  app.on(["GET", "HEAD"], "/kb-assets/:kbId/:hash", async (c) => {
    try {
      const runtime = options.runtime();
      const origin = c.req.header("origin");
      const site = c.req.header("sec-fetch-site");
      if (
        (origin !== undefined && origin !== runtime.canonicalOrigin) ||
        (site !== undefined && site !== "same-origin" && site !== "none")
      ) {
        await chargeLimiter(c, options.rateLimiter, ipKey(c), 1);
        return c.json({ error: "FORBIDDEN" }, 403);
      }

      let principal: Principal;
      let verifier: CredentialVerifier | undefined;
      let credKey: string | null = null;
      const authHeader = c.req.header("authorization");

      if (authHeader !== undefined) {
        credKey = credentialBucketKey("bearer", canonicalizeAuthorizationHeader(authHeader));
        await chargeLimiter(c, options.credLimiter, credKey, 1, false);
        const ipReservation = await reserveLimiter(c, options.ipAuthCeiling, ipKey(c), 1);
        // A presented token never falls back to broader cookie authority.
        let admitted: Awaited<ReturnType<AssetBearerAdmission>>;
        try {
          if (!options.bearer) throw new KbAdmissionError("UNAUTHORIZED", "Unauthorized");
          admitted = await options.bearer(c.req.raw);
        } catch (authError) {
          await chargeLimiter(c, options.rateLimiter, ipKey(c), 1);
          throw authError;
        }
        await refundBestEffort(options.ipAuthCeiling, ipKey(c), ipReservation);
        // Asset reads belong to the `read` tool group, on every frame's recheck.
        principal = demandToolGroups(admitted.principal, ["read"]);
        verifier = admitted.verifier;
        await chargeAccount(c, principal.userId, 1, credKey);
      } else {
        const resolved = c.get("session");
        let session: { user: { id: string } } | null;
        if (resolved !== undefined) {
          session = resolved;
          if (!session) {
            await chargeLimiter(c, options.rateLimiter, ipKey(c), 1);
            throw new KbAdmissionError("UNAUTHORIZED", "Unauthorized");
          }
        } else {
          const isSecureOrigin =
            options.useHostCookies ?? runtime.canonicalOrigin.toLowerCase().startsWith("https://");
          const rawCookie = c.req.header("cookie");
          const sessionCookie = extractCanonicalSessionCookie(rawCookie, isSecureOrigin);
          if (!sessionCookie && hasLimiters) {
            await chargeLimiter(c, options.rateLimiter, ipKey(c), 1);
            throw new KbAdmissionError("UNAUTHORIZED", "Unauthorized");
          }
          let ipReservation: SlidingWindowReservation | null = null;
          if (sessionCookie) {
            credKey = credentialBucketKey("cookie", `${sessionCookie.name}=${sessionCookie.value}`);
            await chargeLimiter(c, options.credLimiter, credKey, 1, false);
            ipReservation = await reserveLimiter(c, options.ipAuthCeiling, ipKey(c), 1);
          }
          const headers = new Headers(c.req.raw.headers);
          headers.delete("authorization");
          if (sessionCookie) {
            headers.set("cookie", sanitizeSessionCookieHeader(rawCookie, sessionCookie));
          }
          session = await options.session(headers);
          if (!session) {
            await chargeLimiter(c, options.rateLimiter, ipKey(c), 1);
            throw new KbAdmissionError("UNAUTHORIZED", "Unauthorized");
          }
          await refundBestEffort(options.ipAuthCeiling, ipKey(c), ipReservation);
        }
        principal = { kind: "browser", userId: session.user.id };
        await chargeAccount(c, principal.userId, 1, credKey);
      }

      const kbId = kbIdSchema.safeParse(c.req.param("kbId"));
      const hash = hashSchema.safeParse(c.req.param("hash"));
      const rev = shaSchema.safeParse(c.req.query("rev"));
      const params = new URL(c.req.url).searchParams;
      if (!kbId.success || !hash.success || !rev.success || params.size !== 1 || !params.has("rev"))
        return c.json({ error: "INVALID_ARGUMENT" }, 400);
      const { body, asset, range } = await authorizedAssetStream({
        principal,
        verifier,
        kbId: kbId.data,
        hash: hash.data,
        rev: rev.data,
        operation: "read",
        store: prismaAuthorityStore(runtime.prisma),
        query: prismaAssetQuery(runtime.prisma),
        reposDir: runtime.reposDir,
        blobStore: runtime.blobStore,
        purpose: "download",
        signal: c.req.raw.signal,
        isShuttingDown: options.isShuttingDown,
        range: c.req.header("range") ?? null,
        head: c.req.method === "HEAD",
        chargeWork: options.chargeAssetWork
          ? (points) => options.chargeAssetWork!(c, points, principal)
          : options.rateLimiter
            ? async (points) => {
                if (points > 0) await chargeAccount(c, principal.userId, points, credKey, true);
              }
            : undefined,
      });
      c.header("Content-Type", asset.mime);
      c.header("Content-Disposition", asset.mime === "application/pdf" ? "attachment" : "inline");
      c.header("Accept-Ranges", "bytes");
      c.header("Content-Length", String(range.end - range.start + 1));
      if (range.partial)
        c.header("Content-Range", `bytes ${range.start}-${range.end}/${asset.size}`);
      return body
        ? c.body(body, range.partial ? 206 : 200)
        : c.body(null, range.partial ? 206 : 200);
    } catch (error) {
      if (error instanceof RateLimiterRes) {
        const retryAfter = Math.max(1, Math.ceil(error.msBeforeNext / 1000));
        c.header("Retry-After", String(retryAfter));
        return c.json({ error: "Too many attempts. Please wait a moment and try again." }, 429);
      }
      if (error instanceof RateLimitStoreError) {
        logInternalError("rate-limit.store", error.cause, {
          mode: "fail-closed",
          requestId: c.get("requestId"),
          route: "/kb-assets/:kbId/:hash",
        });
        c.header("Retry-After", String(KB_ASSET_FAIL_CLOSED_RETRY_AFTER_SECONDS));
        return c.json(
          { error: "Service temporarily unavailable. Please try again in a moment." },
          503,
        );
      }
      if (error instanceof AssetRangeError) {
        c.header("Content-Range", `bytes */${error.size}`);
        return c.json({ error: "RANGE_NOT_SATISFIABLE" }, 416);
      }
      const code = error instanceof Error && "code" in error ? error.code : null;
      if (code === "UNAUTHORIZED") return c.json({ error: "UNAUTHORIZED" }, 401);
      if (code === "NOT_FOUND") return c.json({ error: "NOT_FOUND" }, 404);
      if (code === "FORBIDDEN") return c.json({ error: "FORBIDDEN" }, 403);
      if (code === "REPAIR_REQUIRED") return c.json({ error: "REPAIR_REQUIRED" }, 503);
      // Unexpected: the client sees only 503, so the operator log carries the
      // cause. A disconnect is not an outage.
      if (!c.req.raw.signal.aborted)
        logInternalError("http.unhandled", error, {
          requestId: c.get("requestId"),
          method: c.req.method,
          route: "/kb-assets/:kbId/:hash",
          code: typeof code === "string" ? code : undefined,
        });
      return c.json({ error: "STORAGE_UNAVAILABLE" }, 503);
    }
  });
  // Never reach the SPA catch-all through malformed paths or other methods.
  app.all("/kb-assets/*", (c) => c.json({ error: "NOT_FOUND" }, 404));
  return app;
}
