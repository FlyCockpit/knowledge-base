import { createHash } from "node:crypto";
import type { Context } from "hono";
import { RateLimiterRes } from "rate-limiter-flexible";

export const KB_ASSET_HTTP_POINTS = 120;
export const KB_ASSET_HTTP_WINDOW_SECONDS = 60;
/**
 * NAT-tolerant per-IP ceiling for unverified credential lookups (`5×` the
 * per-account request budget). Each valid authentication refunds its reserved
 * point, so shared-NAT users never consume it, while an IP flooding distinct
 * invalid tokens or cookies is still bounded atomically before Postgres/JWKS.
 */
export const KB_ASSET_IP_AUTH_CEILING_POINTS = KB_ASSET_HTTP_POINTS * 5;
export const KB_ASSET_FAIL_CLOSED_RETRY_AFTER_SECONDS = 5;

const SESSION_COOKIE_NAMES = new Set([
  "better-auth.session_token",
  "__Secure-better-auth.session_token",
  "__Host-better-auth.session_token",
]);

export type CanonicalSessionCookie = {
  name: string;
  value: string;
};

type RedisEvalClient = {
  eval(script: string, numkeys: number, ...args: (string | number)[]): Promise<unknown>;
};

export type SlidingWindowReservation = {
  res: RateLimiterRes;
  bucketSec: number;
};

export type SlidingWindowLimiter = {
  readonly points: number;
  readonly durationSeconds: number;
  consume(key: string, pointsToConsume?: number): Promise<RateLimiterRes>;
  /**
   * Atomically reserve `pointsToConsume` and return the exact 1-second bucket
   * key so the caller can `refund` on successful authentication.
   */
  reserve(key: string, pointsToConsume?: number): Promise<SlidingWindowReservation>;
  /**
   * Release points previously reserved in `bucketSec`. Never creates a key,
   * never goes below zero, and never extends the key's TTL.
   */
  refund(key: string, bucketSec: number, pointsToRefund?: number): Promise<void>;
  /**
   * Record a short-lived cooldown (`_block`) on `key` for up to one window so
   * replays of a credential whose account quota is already exhausted return
   * 429 before touching Postgres/JWKS, without extending the account window.
   */
  blockFor(key: string, durationMs: number): Promise<void>;
};

/**
 * Extract the single Better-Auth session token cookie that applies to this
 * deployment origin (`__Host-` on HTTPS/production; plain on HTTP dev/test),
 * taking the first non-empty occurrence. Legacy `__Secure-` cookies, unused
 * prefixes, and extra duplicate session cookies are ignored so header
 * variation cannot mint fresh credential buckets or hit Postgres.
 */
export function extractCanonicalSessionCookie(
  cookieHeader: string | undefined,
  isSecureOrigin: boolean,
): CanonicalSessionCookie | null {
  if (!cookieHeader) return null;
  const name = isSecureOrigin ? "__Host-better-auth.session_token" : "better-auth.session_token";
  for (const part of cookieHeader.split(";")) {
    const eq = part.indexOf("=");
    if (eq <= 0 || part.slice(0, eq).trim() !== name) continue;
    const value = part.slice(eq + 1).trim();
    if (value.length > 0) return { name, value };
  }
  return null;
}

/**
 * Return a `Cookie` header whose session-token cookie is pinned to `chosen`
 * (dropping unused prefixes or duplicate session-token pairs while preserving
 * unrelated cookies) so downstream session resolution always authenticates the
 * exact credential hashed by the pre-auth bucket.
 */
export function sanitizeSessionCookieHeader(
  cookieHeader: string | undefined,
  chosen: CanonicalSessionCookie,
): string {
  const kept: string[] = [`${chosen.name}=${chosen.value}`];
  if (cookieHeader) {
    for (const part of cookieHeader.split(";")) {
      const trimmed = part.trim();
      if (!trimmed) continue;
      const eq = trimmed.indexOf("=");
      const name = eq > 0 ? trimmed.slice(0, eq).trim() : trimmed;
      if (SESSION_COOKIE_NAMES.has(name)) continue;
      kept.push(trimmed);
    }
  }
  return kept.join("; ");
}

/**
 * Canonicalize an `Authorization` header so case-insensitive schemes (`Bearer`,
 * `bearer`, `DPoP`, `dpop`) and surrounding/inter-token whitespace map to one
 * credential bucket key.
 */
export function canonicalizeAuthorizationHeader(raw: string): string {
  const trimmed = raw.trim();
  const match = /^([^\s]+)\s+(.+)$/.exec(trimmed);
  if (!match) return trimmed.toLowerCase();
  return `${match[1]!.toLowerCase()} ${match[2]!.trim()}`;
}

/** Deterministic, non-reversible bucket key for a canonicalized credential. */
export function credentialBucketKey(kind: "bearer" | "cookie", canonical: string): string {
  const digest = createHash("sha256").update(canonical).digest("base64url");
  return `${kind === "bearer" ? "b" : "c"}:${digest}`;
}

/**
 * Pure header helper kept free of `rate-limit.ts` / Redis / env imports so
 * `kb-asset-routes.ts` and its unit tests incur zero import-time IO.
 */
export function stampAssetRateLimitHeaders(
  c: Context,
  limiter: { readonly points: number },
  res: RateLimiterRes,
) {
  const remaining = Math.max(0, res.remainingPoints);
  const resetEpochSeconds = Math.ceil((Date.now() + res.msBeforeNext) / 1000);
  c.header("X-RateLimit-Limit", String(limiter.points));
  c.header("X-RateLimit-Remaining", String(remaining));
  c.header("X-RateLimit-Reset", String(resetEpochSeconds));
}

function normalizeCost(pointsToConsume: number | undefined): number {
  if (pointsToConsume === undefined || !Number.isFinite(pointsToConsume)) return 1;
  return Math.max(1, Math.trunc(pointsToConsume));
}

function clampBlockMs(durationMs: number, windowSeconds: number): number {
  const maxMs = Math.max(1000, windowSeconds * 1000);
  if (!Number.isFinite(durationMs) || durationMs <= 0) return 1000;
  return Math.min(maxMs, Math.max(1000, Math.ceil(durationMs)));
}

/**
 * Atomic 1-second sub-bucket sliding window stored in a single Redis Hash.
 *
 * - Uses Redis `TIME` by default (`ARGV[1] <= 0`) so all replicas share one
 *   monotonic-ish cluster clock; tests may pass an explicit epoch ms `> 0`.
 * - Each live key holds at most `windowSeconds` fields (`<epochSecond> -> points`)
 *   plus an optional `_block` epoch-ms cooldown field, and expires automatically
 *   after `windowSeconds + 1` seconds of inactivity.
 * - Blocked calls perform ZERO writes (no `HDEL`, no `HINCRBY`, no `PEXPIRE`),
 *   never extending the window or starting a full new window on block.
 * - Future-timestamped buckets (from an NTP backward step) still count toward
 *   `used`, while `unlockSec` is clamped to `nowSec + windowSec`.
 */
export const SLIDING_WINDOW_LUA = `
local nowMs = tonumber(ARGV[1])
if nowMs == nil or nowMs <= 0 then
  local t = redis.call("TIME")
  nowMs = tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)
end
local windowSec = tonumber(ARGV[2])
local limit = tonumber(ARGV[3])
local cost = tonumber(ARGV[4])
local nowSec = math.floor(nowMs / 1000)
local cutoffSec = nowSec - windowSec

local blockUntil = tonumber(redis.call("HGET", KEYS[1], "_block"))
if blockUntil ~= nil and blockUntil > nowMs then
  local waitMs = blockUntil - nowMs
  local maxMs = windowSec * 1000
  if waitMs > maxMs then waitMs = maxMs end
  if waitMs < 1000 then waitMs = 1000 end
  return { 0, 0, waitMs, limit, 0, nowSec }
end

local raw = redis.call("HGETALL", KEYS[1])
local live = {}
local expired = {}
local used = 0
local oldestSec = nil
local newestSec = nil

for i = 1, #raw, 2 do
  local field = raw[i]
  if field == "_block" then
    expired[#expired + 1] = field
  else
    local sec = tonumber(field)
    local cnt = tonumber(raw[i + 1]) or 0
    if sec == nil or sec <= cutoffSec or cnt <= 0 then
      expired[#expired + 1] = field
    else
      used = used + cnt
      local clampedSec = sec
      if clampedSec > nowSec then clampedSec = nowSec end
      live[#live + 1] = { clampedSec, cnt }
      if oldestSec == nil or clampedSec < oldestSec then oldestSec = clampedSec end
      if newestSec == nil or clampedSec > newestSec then newestSec = clampedSec end
    end
  end
end

if used + cost <= limit then
  for i = 1, #expired do
    redis.call("HDEL", KEYS[1], expired[i])
  end
  redis.call("HINCRBY", KEYS[1], tostring(nowSec), cost)
  redis.call("PEXPIRE", KEYS[1], (windowSec + 1) * 1000)
  local firstSec = oldestSec
  if firstSec == nil or nowSec < firstSec then firstSec = nowSec end
  local msBeforeNext = math.max(1000, (firstSec + windowSec) * 1000 - nowMs)
  local isFirst = (used == 0) and 1 or 0
  return { 1, limit - (used + cost), msBeforeNext, used + cost, isFirst, nowSec }
end

table.sort(live, function(a, b) return a[1] < b[1] end)
local unlockSec = nowSec + windowSec
if cost > limit then
  unlockSec = (newestSec or nowSec) + windowSec
else
  local freed = 0
  for i = 1, #live do
    freed = freed + live[i][2]
    if (used - freed) + cost <= limit then
      unlockSec = live[i][1] + windowSec
      break
    end
  end
end
if unlockSec > nowSec + windowSec then unlockSec = nowSec + windowSec end
local msBeforeNext = math.max(1000, unlockSec * 1000 - nowMs)
return { 0, math.max(0, limit - used), msBeforeNext, used, 0, nowSec }
`;

/** Atomic rollback of a reserved point in its exact 1-second sub-bucket. */
export const SLIDING_WINDOW_REFUND_LUA = `
local field = tostring(ARGV[1])
local cost = tonumber(ARGV[2]) or 1
if cost <= 0 then return 0 end
local cur = tonumber(redis.call("HGET", KEYS[1], field))
if cur == nil then return 0 end
local nextVal = cur - cost
if nextVal <= 0 then
  redis.call("HDEL", KEYS[1], field)
  return 0
end
redis.call("HSET", KEYS[1], field, nextVal)
return nextVal
`;

/** Record a bounded `_block` deadline in the same Hash key without widening past one window. */
export const SLIDING_WINDOW_BLOCK_LUA = `
local nowMs = tonumber(ARGV[1])
if nowMs == nil or nowMs <= 0 then
  local t = redis.call("TIME")
  nowMs = tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)
end
local windowSec = tonumber(ARGV[2])
local blockMs = tonumber(ARGV[3]) or 1000
local maxMs = windowSec * 1000
if blockMs < 1000 then blockMs = 1000 end
if blockMs > maxMs then blockMs = maxMs end
local target = nowMs + blockMs
local existing = tonumber(redis.call("HGET", KEYS[1], "_block"))
if existing == nil or target > existing then
  redis.call("HSET", KEYS[1], "_block", tostring(target))
end
redis.call("PEXPIRE", KEYS[1], (windowSec + 1) * 1000)
return target
`;

function parseEvalTuple(raw: unknown): [number, number, number, number, number, number] {
  if (!Array.isArray(raw) || raw.length < 6) {
    throw new Error("Sliding window limiter received an unexpected store reply");
  }
  return [
    Number(raw[0]),
    Number(raw[1]),
    Number(raw[2]),
    Number(raw[3]),
    Number(raw[4]),
    Number(raw[5]),
  ];
}

/**
 * Redis-backed sliding-window rate limiter matching the `RateLimiterRes`
 * contract expected by `createRateLimiterMiddleware` and `/kb-assets/*`.
 */
export function createSlidingWindowRedisLimiter(options: {
  storeClient: RedisEvalClient;
  keyPrefix: string;
  points: number;
  durationSeconds: number;
  /** Optional clock override for deterministic tests; omitted in production to use Redis TIME. */
  now?: () => number;
}): SlidingWindowLimiter {
  const { storeClient, keyPrefix, points, durationSeconds, now } = options;
  const run = async (key: string, pointsToConsume: number | undefined) => {
    const cost = normalizeCost(pointsToConsume);
    const fullKey = `${keyPrefix}:${key}`;
    const nowArg = now ? Math.trunc(now()) : 0;
    const [allowed, remaining, msBeforeNext, consumed, isFirst, bucketSec] = parseEvalTuple(
      await storeClient.eval(SLIDING_WINDOW_LUA, 1, fullKey, nowArg, durationSeconds, points, cost),
    );
    return {
      allowed: allowed === 1,
      res: new RateLimiterRes(remaining, msBeforeNext, consumed, isFirst === 1),
      bucketSec,
    };
  };
  return {
    points,
    durationSeconds,
    async consume(key: string, pointsToConsume = 1): Promise<RateLimiterRes> {
      const { allowed, res } = await run(key, pointsToConsume);
      if (!allowed) throw res;
      return res;
    },
    async reserve(key: string, pointsToConsume = 1): Promise<SlidingWindowReservation> {
      const { allowed, res, bucketSec } = await run(key, pointsToConsume);
      if (!allowed) throw res;
      return { res, bucketSec };
    },
    async refund(key: string, bucketSec: number, pointsToRefund = 1): Promise<void> {
      const cost = normalizeCost(pointsToRefund);
      const fullKey = `${keyPrefix}:${key}`;
      await storeClient.eval(SLIDING_WINDOW_REFUND_LUA, 1, fullKey, Math.trunc(bucketSec), cost);
    },
    async blockFor(key: string, durationMs: number): Promise<void> {
      const fullKey = `${keyPrefix}:${key}`;
      const nowArg = now ? Math.trunc(now()) : 0;
      const clamped = clampBlockMs(durationMs, durationSeconds);
      await storeClient.eval(
        SLIDING_WINDOW_BLOCK_LUA,
        1,
        fullKey,
        nowArg,
        durationSeconds,
        clamped,
      );
    },
  };
}
