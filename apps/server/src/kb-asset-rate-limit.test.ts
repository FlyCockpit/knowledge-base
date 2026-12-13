import { authorizedAssetStream } from "@knowledge-base/api/lib/kb/authorized-stream";
import { createDiskBlobStore } from "@knowledge-base/api/lib/kb/blob-store-disk";
import type { KbRuntimeConfig } from "@knowledge-base/api/lib/kb/runtime";
import type { PrismaClient } from "@knowledge-base/db/client";
import { Hono } from "hono";
import { RateLimiterRes } from "rate-limiter-flexible";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { mockDeep } from "vitest-mock-extended";

vi.mock("@knowledge-base/auth", () => ({
  auth: { api: { getSession: vi.fn().mockResolvedValue(null) } },
}));
vi.mock("@knowledge-base/env/server", () => ({
  env: {
    TRUST_PROXY_HOPS: 1,
    RATE_LIMIT_AUTH_POINTS: 30,
    RATE_LIMIT_AUTH_WINDOW_SECONDS: 60,
    RATE_LIMIT_RPC_POINTS: 100,
    RATE_LIMIT_RPC_WINDOW_SECONDS: 60,
    RATE_LIMIT_EMAIL_POINTS: 3,
    RATE_LIMIT_EMAIL_WINDOW_SECONDS: 3600,
  },
}));
vi.mock("@knowledge-base/queue", () => ({ redisConnection: {} }));
vi.mock("@hono/node-server/conninfo", () => ({
  getConnInfo: vi.fn(() => ({ remote: { address: "10.0.0.1" } })),
}));
vi.mock("@knowledge-base/api/lib/kb/authorized-stream", async (original) => ({
  ...(await original<typeof import("@knowledge-base/api/lib/kb/authorized-stream")>()),
  authorizedAssetStream: vi.fn(),
}));

import type { SlidingWindowLimiter, SlidingWindowReservation } from "./kb-asset-rate-limit";

const {
  createSlidingWindowRedisLimiter,
  SLIDING_WINDOW_BLOCK_LUA,
  SLIDING_WINDOW_LUA,
  SLIDING_WINDOW_REFUND_LUA,
} = await import("./kb-asset-rate-limit");
const { resolveClientIp } = await import("./client-ip");
const { createKbAssetRoutes } = await import("./kb-asset-routes");
const { createRateLimiterMiddleware } = await import("./rate-limit");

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
 * Exact in-memory counterpart of `SLIDING_WINDOW_LUA` for deterministic unit
 * tests with controllable clocks (no Redis process required).
 */
function createSlidingWindowMemoryLimiter(options: {
  points: number;
  durationSeconds: number;
  now?: () => number;
}): SlidingWindowLimiter {
  const { points, durationSeconds } = options;
  const now = options.now ?? Date.now;
  const bucketsByKey = new Map<string, Map<number, number>>();
  const blockUntilByKey = new Map<string, number>();

  const run = (key: string, pointsToConsume: number | undefined) => {
    const cost = normalizeCost(pointsToConsume);
    const nowMs = Math.trunc(now());
    const nowSec = Math.floor(nowMs / 1000);
    const cutoffSec = nowSec - durationSeconds;

    const blockUntil = blockUntilByKey.get(key);
    if (blockUntil !== undefined && blockUntil > nowMs) {
      const waitMs = Math.min(durationSeconds * 1000, Math.max(1000, blockUntil - nowMs));
      return {
        allowed: false,
        res: new RateLimiterRes(0, waitMs, points, false),
        bucketSec: nowSec,
      };
    }

    const buckets = bucketsByKey.get(key);
    const live: Array<[number, number]> = [];
    const expired: number[] = [];
    let used = 0;
    let oldestSec: number | null = null;
    let newestSec: number | null = null;
    if (buckets) {
      for (const [sec, cnt] of buckets) {
        if (sec <= cutoffSec || cnt <= 0) {
          expired.push(sec);
        } else {
          used += cnt;
          const clampedSec = Math.min(sec, nowSec);
          live.push([clampedSec, cnt]);
          if (oldestSec === null || clampedSec < oldestSec) oldestSec = clampedSec;
          if (newestSec === null || clampedSec > newestSec) newestSec = clampedSec;
        }
      }
    }
    if (used + cost <= points) {
      if (blockUntil !== undefined) blockUntilByKey.delete(key);
      let target = buckets;
      if (!target) {
        target = new Map();
        bucketsByKey.set(key, target);
      }
      for (const sec of expired) target.delete(sec);
      target.set(nowSec, (target.get(nowSec) ?? 0) + cost);
      const firstSec = oldestSec === null || nowSec < oldestSec ? nowSec : oldestSec;
      const msBeforeNext = Math.max(1000, (firstSec + durationSeconds) * 1000 - nowMs);
      return {
        allowed: true,
        res: new RateLimiterRes(points - (used + cost), msBeforeNext, used + cost, used === 0),
        bucketSec: nowSec,
      };
    }
    live.sort((a, b) => a[0] - b[0]);
    let unlockSec = nowSec + durationSeconds;
    if (cost > points) {
      unlockSec = (newestSec ?? nowSec) + durationSeconds;
    } else {
      let freed = 0;
      for (const [sec, cnt] of live) {
        freed += cnt;
        if (used - freed + cost <= points) {
          unlockSec = sec + durationSeconds;
          break;
        }
      }
    }
    if (unlockSec > nowSec + durationSeconds) unlockSec = nowSec + durationSeconds;
    const msBeforeNext = Math.max(1000, unlockSec * 1000 - nowMs);
    return {
      allowed: false,
      res: new RateLimiterRes(Math.max(0, points - used), msBeforeNext, used, false),
      bucketSec: nowSec,
    };
  };

  return {
    points,
    durationSeconds,
    async consume(key: string, pointsToConsume = 1): Promise<RateLimiterRes> {
      const { allowed, res } = run(key, pointsToConsume);
      if (!allowed) throw res;
      return res;
    },
    async reserve(key: string, pointsToConsume = 1): Promise<SlidingWindowReservation> {
      const { allowed, res, bucketSec } = run(key, pointsToConsume);
      if (!allowed) throw res;
      return { res, bucketSec };
    },
    async refund(key: string, bucketSec: number, pointsToRefund = 1): Promise<void> {
      const cost = normalizeCost(pointsToRefund);
      const buckets = bucketsByKey.get(key);
      if (!buckets) return;
      const sec = Math.trunc(bucketSec);
      const cur = buckets.get(sec);
      if (cur === undefined) return;
      const nextVal = cur - cost;
      if (nextVal <= 0) buckets.delete(sec);
      else buckets.set(sec, nextVal);
    },
    async blockFor(key: string, durationMs: number): Promise<void> {
      const nowMs = Math.trunc(now());
      const target = nowMs + clampBlockMs(durationMs, durationSeconds);
      const existing = blockUntilByKey.get(key);
      if (existing === undefined || target > existing) {
        blockUntilByKey.set(key, target);
      }
    },
  };
}

const ASSET_PATH = `/kb-assets/${"a".repeat(24)}/sha256:${"b".repeat(64)}?rev=${"c".repeat(40)}`;
const ALICE_COOKIE = "__Host-better-auth.session_token=alice-session-token";
const BOB_COOKIE = "__Host-better-auth.session_token=bob-session-token";

function parseCookieMap(header: string): Map<string, string> {
  const map = new Map<string, string>();
  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    if (eq <= 0) continue;
    const name = part.slice(0, eq).trim();
    if (!map.has(name)) map.set(name, part.slice(eq + 1).trim());
  }
  return map;
}

function runtime(): Pick<KbRuntimeConfig, "prisma" | "reposDir" | "blobStore" | "canonicalOrigin"> {
  return {
    prisma: mockDeep<PrismaClient>(),
    reposDir: "/fixture/repos",
    blobStore: createDiskBlobStore("/fixture/assets"),
    canonicalOrigin: "https://kb.example.invalid",
  };
}

function buildAssetApp(options: {
  points: number;
  ipAuthCeilingPoints?: number;
  durationSeconds?: number;
  now: () => number;
  sessions: Record<string, string>;
  bearers?: Record<string, string>;
  workPoints?: number;
  failStore?: () => boolean;
  onBearerVerify?: (authHeader: string) => Promise<void>;
}) {
  const baseLimiter = createSlidingWindowMemoryLimiter({
    points: options.points,
    durationSeconds: options.durationSeconds ?? 60,
    now: options.now,
  });
  const baseCredLimiter = createSlidingWindowMemoryLimiter({
    points: options.points,
    durationSeconds: options.durationSeconds ?? 60,
    now: options.now,
  });
  const baseIpAuthCeiling = createSlidingWindowMemoryLimiter({
    points: options.ipAuthCeilingPoints ?? options.points * 5,
    durationSeconds: options.durationSeconds ?? 60,
    now: options.now,
  });
  const wrap = (inner: typeof baseLimiter): typeof baseLimiter => ({
    points: inner.points,
    durationSeconds: inner.durationSeconds,
    async consume(key, pts) {
      if (options.failStore?.()) throw new Error("ECONNREFUSED");
      return inner.consume(key, pts);
    },
    async reserve(key, pts) {
      if (options.failStore?.()) throw new Error("ECONNREFUSED");
      return inner.reserve(key, pts);
    },
    async refund(key, bucketSec, pts) {
      if (options.failStore?.()) throw new Error("ECONNREFUSED");
      return inner.refund(key, bucketSec, pts);
    },
    async blockFor(key, durationMs) {
      if (options.failStore?.()) throw new Error("ECONNREFUSED");
      return inner.blockFor(key, durationMs);
    },
  });
  const limiter = wrap(baseLimiter);
  const credLimiter = wrap(baseCredLimiter);
  const ipAuthCeiling = wrap(baseIpAuthCeiling);
  const outer = createRateLimiterMiddleware(limiter, { failClosed: true });

  const sessionFn = vi.fn(async (headers: Headers) => {
    const cookies = parseCookieMap(headers.get("cookie") ?? "");
    const token = cookies.get("__Host-better-auth.session_token") ?? "";
    const userId = options.sessions[token];
    return userId ? { user: { id: userId } } : null;
  });
  const bearerFn = vi.fn(async (request: Request) => {
    const authHeader = (request.headers.get("authorization") ?? "").trim();
    if (options.onBearerVerify) await options.onBearerVerify(authHeader);
    const match = /^bearer\s+(.+)$/i.exec(authHeader);
    const userId = match ? options.bearers?.[match[1]!.trim()] : undefined;
    if (!userId) {
      throw Object.assign(new Error("Unauthorized"), { code: "UNAUTHORIZED" });
    }
    return {
      principal: {
        kind: "token" as const,
        userId,
        grantId: `g-${userId}`,
        grantGeneration: `g-${userId}`,
        scopes: ["mcp:read"],
        expiresAt: null,
        storedAcl: new Map(),
      },
      verifier: { inspect: vi.fn() },
    };
  });

  const app = new Hono();
  app.use("/kb-assets/*", async (c, next) => {
    if (
      (c.req.method === "GET" || c.req.method === "HEAD") &&
      /^\/kb-assets\/[^/]+\/[^/]+$/.test(c.req.path)
    ) {
      return next();
    }
    return outer(c, next);
  });
  app.route(
    "/",
    createKbAssetRoutes({
      runtime,
      session: sessionFn,
      bearer: bearerFn,
      rateLimiter: limiter,
      credLimiter,
      ipAuthCeiling,
      resolveIp: resolveClientIp,
    }),
  );

  vi.mocked(authorizedAssetStream).mockImplementation(async (input) => {
    if (options.workPoints && options.workPoints > 0) {
      await input.chargeWork?.(options.workPoints);
    }
    return {
      asset: { path: "img.png", hash: "hash", size: 3, mime: "image/png" },
      range: { start: 0, end: 2, partial: false },
      body: new ReadableStream({
        start(controller) {
          controller.enqueue(new Uint8Array([1, 2, 3]));
          controller.close();
        },
      }),
    };
  });

  return { app, limiter, sessionFn, bearerFn };
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe("kb-asset sliding-window rate limiter", () => {
  it("slides out expired sub-buckets instead of starting a full new window on block", async () => {
    let nowMs = 1_000_000_000;
    const limiter = createSlidingWindowMemoryLimiter({
      points: 120,
      durationSeconds: 60,
      now: () => nowMs,
    });

    // Spend 60 points at t=0s and 60 points at t=25s -> full 120-pt budget spent.
    const first = await limiter.consume("uid:alice", 60);
    expect(first.remainingPoints).toBe(60);
    nowMs += 25_000;
    const second = await limiter.consume("uid:alice", 60);
    expect(second.remainingPoints).toBe(0);

    // At t=30s, blocked: oldest 60 pts (from t=0s) expire in 30s, NOT a new 60s window.
    nowMs += 5_000;
    await expect(limiter.consume("uid:alice", 1)).rejects.toMatchObject({ msBeforeNext: 30_000 });

    // Retrying while blocked at t=40s never extends the wait: remaining wait shrinks to 20s.
    nowMs += 10_000;
    await expect(limiter.consume("uid:alice", 1)).rejects.toMatchObject({ msBeforeNext: 20_000 });

    // At t=60s, the t=0s bucket slides out and 60 pts are available again immediately.
    nowMs += 20_000;
    const recovered = await limiter.consume("uid:alice", 30);
    expect(recovered.remainingPoints).toBe(30);

    // Asking for 40 pts at t=60s (only 30 left) waits until the t=25s bucket expires at t=85s (25s).
    await expect(limiter.consume("uid:alice", 40)).rejects.toMatchObject({ msBeforeNext: 25_000 });
  });

  it("supports atomic reserve/refund and bounded blockFor cooldowns", async () => {
    let nowMs = 1_000_000_000;
    const limiter = createSlidingWindowMemoryLimiter({
      points: 2,
      durationSeconds: 60,
      now: () => nowMs,
    });

    const r1 = await limiter.reserve("ip:1.2.3.4", 1);
    const r2 = await limiter.reserve("ip:1.2.3.4", 1);
    await expect(limiter.reserve("ip:1.2.3.4", 1)).rejects.toMatchObject({ msBeforeNext: 60_000 });

    // Refunding r1 immediately frees 1 point in that exact second bucket.
    await limiter.refund("ip:1.2.3.4", r1.bucketSec, 1);
    const r3 = await limiter.reserve("ip:1.2.3.4", 1);
    expect(r3.res.remainingPoints).toBe(0);
    await limiter.refund("ip:1.2.3.4", r2.bucketSec, 1);
    await limiter.refund("ip:1.2.3.4", r3.bucketSec, 1);

    // blockFor short-circuits without extending beyond the window.
    await limiter.blockFor("cred:x", 15_000);
    await expect(limiter.consume("cred:x", 1)).rejects.toMatchObject({ msBeforeNext: 15_000 });
    nowMs += 15_000;
    expect((await limiter.consume("cred:x", 1)).remainingPoints).toBe(1);
  });

  it("handles zero/negative/nonfinite costs, oversized costs, and backward clock jumps safely", async () => {
    let nowMs = 1_000_000_000;
    const limiter = createSlidingWindowMemoryLimiter({
      points: 10,
      durationSeconds: 60,
      now: () => nowMs,
    });

    // Zero, negative, NaN, and Infinity normalize to cost 1.
    for (const bad of [0, -5, Number.NaN, Number.POSITIVE_INFINITY]) {
      const res = await limiter.consume("uid:norm", bad);
      expect(res.consumedPoints).toBeGreaterThanOrEqual(1);
    }
    expect((await limiter.consume("uid:norm", 1)).consumedPoints).toBe(5);

    // Oversized cost (> limit) blocks without corrupting wait beyond windowSeconds.
    await expect(limiter.consume("uid:norm", 20)).rejects.toMatchObject({ msBeforeNext: 60_000 });

    // Backward clock jump (e.g. NTP step -30s) still counts future buckets and caps wait at 60s.
    nowMs -= 30_000;
    await expect(limiter.consume("uid:norm", 6)).rejects.toMatchObject({ msBeforeNext: 60_000 });
  });

  it("executes Lua scripts via Redis eval using Redis TIME by default", async () => {
    const evalMock = vi.fn();
    const limiter = createSlidingWindowRedisLimiter({
      storeClient: { eval: evalMock },
      keyPrefix: "rl:kb-asset-http:v2",
      points: 120,
      durationSeconds: 60,
    });

    evalMock.mockResolvedValueOnce([1, 115, 60_000, 5, 1, 1_700_000_000]);
    const reserved = await limiter.reserve("uid:alice", 5);
    expect(reserved.res).toBeInstanceOf(RateLimiterRes);
    expect(reserved.res.remainingPoints).toBe(115);
    expect(reserved.bucketSec).toBe(1_700_000_000);
    expect(evalMock).toHaveBeenCalledWith(
      SLIDING_WINDOW_LUA,
      1,
      "rl:kb-asset-http:v2:uid:alice",
      0,
      60,
      120,
      5,
    );

    evalMock.mockResolvedValueOnce(4);
    await limiter.refund("uid:alice", 1_700_000_000, 1);
    expect(evalMock).toHaveBeenLastCalledWith(
      SLIDING_WINDOW_REFUND_LUA,
      1,
      "rl:kb-asset-http:v2:uid:alice",
      1_700_000_000,
      1,
    );

    evalMock.mockResolvedValueOnce(1_700_000_014_000);
    await limiter.blockFor("uid:alice", 14_000);
    expect(evalMock).toHaveBeenLastCalledWith(
      SLIDING_WINDOW_BLOCK_LUA,
      1,
      "rl:kb-asset-http:v2:uid:alice",
      0,
      60,
      14_000,
    );

    evalMock.mockRejectedValueOnce(new Error("ECONNREFUSED"));
    await expect(limiter.consume("uid:alice", 1)).rejects.toThrow("ECONNREFUSED");
  });
});

describe("/kb-assets/* per-account vs per-IP keying, pre-auth bounds, and fail-closed outages", () => {
  it("two signed-in browser users behind one NAT IP do not block each other, and exhausted cookie replays (even with header variations) skip session SQL", async () => {
    let nowMs = 1_000_000_000;
    const { app, sessionFn } = buildAssetApp({
      points: 10,
      now: () => nowMs,
      sessions: { "alice-session-token": "alice", "bob-session-token": "bob" },
      workPoints: 4, // 1 request + 4 work = 5 pts per read -> 2 reads exhaust 10 pts
    });

    const natHeaders = (cookie: string) => ({
      "x-forwarded-for": "198.51.100.77",
      cookie,
    });

    expect((await app.request(ASSET_PATH, { headers: natHeaders(ALICE_COOKIE) })).status).toBe(200);
    nowMs += 20_000;
    expect((await app.request(ASSET_PATH, { headers: natHeaders(ALICE_COOKIE) })).status).toBe(200);
    expect(sessionFn).toHaveBeenCalledTimes(2);

    // Replaying Alice's exhausted cookie — including with changing unused-prefix
    // cookies or duplicate session cookies — returns 429 BEFORE session lookup.
    for (const varied of [
      ALICE_COOKIE,
      `${ALICE_COOKIE}; better-auth.session_token=nonce1`,
      `${ALICE_COOKIE}; __Secure-better-auth.session_token=nonce2`,
      `${ALICE_COOKIE}; __Host-better-auth.session_token=nonce3`,
    ]) {
      const aliceBlocked = await app.request(ASSET_PATH, { headers: natHeaders(varied) });
      expect(aliceBlocked.status).toBe(429);
      expect(aliceBlocked.headers.get("Retry-After")).toBe("40");
    }
    expect(sessionFn).toHaveBeenCalledTimes(2);

    // Legacy pre-upgrade __Secure- cookies are treated as anonymous and never hit session().
    const legacy = await app.request(ASSET_PATH, {
      headers: {
        "x-forwarded-for": "198.51.100.78",
        cookie: "__Secure-better-auth.session_token=alice-session-token",
      },
    });
    expect(legacy.status).toBe(401);
    expect(sessionFn).toHaveBeenCalledTimes(2);

    // Bob behind the same NAT IP still gets his own untouched account quota.
    const bobFirst = await app.request(ASSET_PATH, { headers: natHeaders(BOB_COOKIE) });
    expect(bobFirst.status).toBe(200);
    expect(bobFirst.headers.get("X-RateLimit-Remaining")).toBe("5");
    expect(sessionFn).toHaveBeenCalledTimes(3);
  });

  it("two signed-in bearer users behind one NAT IP do not block each other, and exhausted bearer replays (even with scheme/whitespace variations) skip verification", async () => {
    let nowMs = 1_000_000_000;
    const { app, bearerFn } = buildAssetApp({
      points: 10,
      now: () => nowMs,
      sessions: {},
      bearers: {
        "tok-alice-1": "alice",
        "tok-alice-2": "alice",
        "tok-bob": "bob",
      },
      workPoints: 4,
    });
    const natHeaders = (authorization: string) => ({
      "x-forwarded-for": "198.51.100.77",
      authorization,
    });

    expect(
      (await app.request(ASSET_PATH, { headers: natHeaders("Bearer tok-alice-1") })).status,
    ).toBe(200);
    nowMs += 15_000;
    expect(
      (await app.request(ASSET_PATH, { headers: natHeaders("Bearer tok-alice-1") })).status,
    ).toBe(200);
    expect(bearerFn).toHaveBeenCalledTimes(2);

    // Replaying tok-alice-1 (including case/whitespace variations) returns 429 BEFORE bearer verification.
    for (const varied of [
      "Bearer tok-alice-1",
      "bearer tok-alice-1",
      "BEARER   tok-alice-1",
      "  bEaReR\ttok-alice-1  ",
    ]) {
      const aliceBlocked = await app.request(ASSET_PATH, { headers: natHeaders(varied) });
      expect(aliceBlocked.status).toBe(429);
      expect(aliceBlocked.headers.get("Retry-After")).toBe("45");
    }
    expect(bearerFn).toHaveBeenCalledTimes(2);

    // A second bearer token for the same exhausted user verifies once, hits account 429,
    // records the credential cooldown, and skips verification on subsequent replays.
    const secondTokFirst = await app.request(ASSET_PATH, {
      headers: natHeaders("Bearer tok-alice-2"),
    });
    expect(secondTokFirst.status).toBe(429);
    expect(bearerFn).toHaveBeenCalledTimes(3);
    const secondTokReplay = await app.request(ASSET_PATH, {
      headers: natHeaders("bearer   tok-alice-2"),
    });
    expect(secondTokReplay.status).toBe(429);
    expect(bearerFn).toHaveBeenCalledTimes(3);

    // Bob behind the same NAT IP still succeeds.
    const bobOk = await app.request(ASSET_PATH, { headers: natHeaders("Bearer tok-bob") });
    expect(bobOk.status).toBe(200);
    expect(bobOk.headers.get("X-RateLimit-Remaining")).toBe("5");
  });

  it("invalid-token exhaustion behind a shared NAT IP does not block a valid bearer user on the same IP", async () => {
    let nowMs = 1_000_000_000;
    const { app, bearerFn } = buildAssetApp({
      points: 3, // per-account / anonymous / per-credential limit = 3; IP auth ceiling = 15
      now: () => nowMs,
      sessions: {},
      bearers: { "tok-bob": "bob" },
    });

    // Exhaust the IP's invalid/anonymous bucket with 3 distinct invalid tokens.
    for (let i = 0; i < 3; i += 1) {
      expect(
        (
          await app.request(ASSET_PATH, {
            headers: { "x-forwarded-for": "198.51.100.88", authorization: `Bearer invalid-${i}` },
          })
        ).status,
      ).toBe(401);
    }
    // A 4th invalid token hits 429 (anonymous/invalid IP bucket exhausted).
    expect(
      (
        await app.request(ASSET_PATH, {
          headers: { "x-forwarded-for": "198.51.100.88", authorization: "Bearer invalid-extra" },
        })
      ).status,
    ).toBe(429);

    // Bob's valid bearer token from the exact same NAT IP still succeeds with full account quota.
    const bobRes = await app.request(ASSET_PATH, {
      headers: { "x-forwarded-for": "198.51.100.88", authorization: "Bearer tok-bob" },
    });
    expect(bobRes.status).toBe(200);
    expect(bobRes.headers.get("X-RateLimit-Remaining")).toBe("2");

    // Repeated replays of a single invalid token are stopped BEFORE bearerFn after 3 attempts.
    const beforeRepeats = bearerFn.mock.calls.length;
    for (let i = 0; i < 3; i += 1) {
      await app.request(ASSET_PATH, {
        headers: { "x-forwarded-for": "198.51.100.88", authorization: "Bearer same-bad" },
      });
    }
    expect(bearerFn).toHaveBeenCalledTimes(beforeRepeats + 3);
    const blockedRepeat = await app.request(ASSET_PATH, {
      headers: { "x-forwarded-for": "198.51.100.88", authorization: "Bearer same-bad" },
    });
    expect(blockedRepeat.status).toBe(429);
    expect(bearerFn).toHaveBeenCalledTimes(beforeRepeats + 3);
  });

  it("reserves verification capacity atomically so concurrent invalid requests cannot bypass the budget", async () => {
    let releaseVerifiers = () => {};
    const gate = new Promise<void>((resolve) => {
      releaseVerifiers = resolve;
    });
    const { app, bearerFn } = buildAssetApp({
      points: 2,
      ipAuthCeilingPoints: 2,
      now: () => 1_000_000_000,
      sessions: {},
      bearers: {},
      onBearerVerify: () => gate,
    });

    // Fire 3 concurrent distinct invalid requests against a 2-point verification ceiling.
    const pending = [0, 1, 2].map((i) =>
      app.request(ASSET_PATH, {
        headers: { "x-forwarded-for": "203.0.113.55", authorization: `Bearer concurrent-${i}` },
      }),
    );
    // Let the first two enter bearerFn; the third must already be rejected before verification.
    await vi.waitFor(() => {
      expect(bearerFn).toHaveBeenCalledTimes(2);
    });
    releaseVerifiers();
    const responses = await Promise.all(pending);
    const statuses = responses.map((r) => r.status).sort();
    expect(statuses).toEqual([401, 401, 429]);
    expect(bearerFn).toHaveBeenCalledTimes(2);
  });

  it("anonymous requests skip session SQL, enforce per-IP sliding windows, and isolate signed-in users", async () => {
    let nowMs = 1_000_000_000;
    const { app, sessionFn } = buildAssetApp({
      points: 2,
      now: () => nowMs,
      sessions: { "alice-session-token": "alice" },
      bearers: {},
    });

    expect(
      (await app.request(ASSET_PATH, { headers: { "x-forwarded-for": "203.0.113.10" } })).status,
    ).toBe(401);
    nowMs += 10_000;
    expect(
      (await app.request(ASSET_PATH, { headers: { "x-forwarded-for": "203.0.113.10" } })).status,
    ).toBe(401);
    const anonBlocked = await app.request(ASSET_PATH, {
      headers: { "x-forwarded-for": "203.0.113.10" },
    });
    expect(anonBlocked.status).toBe(429);
    expect(anonBlocked.headers.get("Retry-After")).toBe("50");
    // Pure anonymous requests (no session cookie) never hit Postgres session lookup.
    expect(sessionFn).not.toHaveBeenCalled();

    // Different anonymous IP B still reaches 401.
    expect(
      (await app.request(ASSET_PATH, { headers: { "x-forwarded-for": "203.0.113.20" } })).status,
    ).toBe(401);

    // Signed-in Alice behind IP A is NOT blocked by anonymous traffic on IP A.
    expect(
      (
        await app.request(ASSET_PATH, {
          headers: { "x-forwarded-for": "203.0.113.10", cookie: ALICE_COOKIE },
        })
      ).status,
    ).toBe(200);
    expect(sessionFn).toHaveBeenCalledTimes(1);
  });

  it("fails closed with 503 and Retry-After on Redis outage for anonymous, cookie, valid-bearer, and rejected-bearer requests", async () => {
    let storeDown = true;
    const { app } = buildAssetApp({
      points: 10,
      now: () => 1_000_000_000,
      sessions: { "alice-session-token": "alice" },
      bearers: { "tok-alice": "alice" },
      failStore: () => storeDown,
    });

    for (const headers of [
      { "x-forwarded-for": "198.51.100.1" },
      { "x-forwarded-for": "198.51.100.1", cookie: ALICE_COOKIE },
      { "x-forwarded-for": "198.51.100.1", authorization: "Bearer tok-alice" },
      { "x-forwarded-for": "198.51.100.1", authorization: "Bearer invalid" },
    ]) {
      const res = await app.request(ASSET_PATH, { headers });
      expect(res.status).toBe(503);
      expect(res.headers.get("Retry-After")).toBe("5");
    }

    storeDown = false;
    expect(
      (
        await app.request(ASSET_PATH, {
          headers: { "x-forwarded-for": "198.51.100.1", authorization: "Bearer tok-alice" },
        })
      ).status,
    ).toBe(200);
  });
});
