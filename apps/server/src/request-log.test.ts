import { captureLog } from "@knowledge-base/env/log";
import { Hono } from "hono";
import { describe, expect, it } from "vitest";
import { requestLog } from "./request-log";

const TOKEN = "rstTok9Zq7Kp2Xw9Lm4Rt8V";

/** The server's own shapes: request id, the log middleware, then the auth catch-all. */
function app() {
  const hono = new Hono<{ Variables: { requestId?: string } }>();
  hono.use("/*", async (c, next) => {
    c.set("requestId", "req12345");
    await next();
  });
  hono.use("/*", requestLog());
  hono.on(["POST", "GET"], "/api/auth/*", (c) => c.json({ ok: true }));
  hono.get("/git/:kb/*", (c) => c.text("git"));
  return hono;
}

describe("request log", () => {
  it.each([
    ["reset-password path token", `/api/auth/reset-password/${TOKEN}?callbackURL=%2Fen-US%2Freset`],
    ["verify-email query token", `/api/auth/verify-email?token=${TOKEN}&callbackURL=%2Fen-US`],
    ["magic link query token", `/api/auth/magic-link/verify?token=${TOKEN}`],
    ["unmatched path", `/nowhere/${TOKEN}?token=${TOKEN}`],
  ])("records the route template, never the path or query: %s", async (_name, url) => {
    const log = captureLog();
    try {
      const response = await app().request(url);
      expect(log.records).toHaveLength(1);
      const record = log.records[0]!;
      expect(record).toMatchObject({
        level: "info",
        site: "http.request",
        requestId: "req12345",
        method: "GET",
        status: response.status,
      });
      expect(typeof record.durationMs).toBe("number");
      expect(JSON.stringify(log.records)).not.toContain(TOKEN);
      expect(JSON.stringify(log.records)).not.toContain("callbackURL");
      if (url.startsWith("/api/auth/")) expect(record.route).toBe("/api/auth/*");
    } finally {
      log.restore();
    }
  });

  it("uses the parameterized template for parameterized routes", async () => {
    const log = captureLog();
    try {
      await app().request(`/git/${TOKEN}/info/refs?service=git-upload-pack`);
      expect(log.records[0]).toMatchObject({ route: "/git/:kb/*", status: 200 });
      expect(JSON.stringify(log.records)).not.toContain(TOKEN);
    } finally {
      log.restore();
    }
  });

  it("records the responder even when later catch-all middleware also matches", async () => {
    const log = captureLog();
    try {
      const hono = app();
      hono.use("/*", async (_c, next) => {
        await next();
      });
      await hono.request(`/api/auth/reset-password/${TOKEN}?token=${TOKEN}`);
      expect(log.records[0]).toMatchObject({ route: "/api/auth/*", status: 200 });
    } finally {
      log.restore();
    }
  });

  it("records handled failures and middleware refusals without a raw URL", async () => {
    const log = captureLog();
    try {
      const hono = app();
      hono.onError((_error, c) => c.text("failed", 500));
      hono.get("/failure/:token", () => {
        throw new Error(TOKEN);
      });
      hono.use("/refused/*", async (c) => c.text("refused", 403));
      await hono.request(`/failure/${TOKEN}?token=${TOKEN}`);
      await hono.request(`/refused/${TOKEN}?token=${TOKEN}`);
      expect(log.records).toHaveLength(2);
      expect(log.records[0]).toMatchObject({ route: "/failure/:token", status: 500 });
      expect(log.records[1]).toMatchObject({ route: "/refused/*", status: 403 });
      expect(JSON.stringify(log.records)).not.toContain(TOKEN);
    } finally {
      log.restore();
    }
  });

  it("is the request logger the server mounts (no library logger)", async () => {
    const { readFileSync } = await import("node:fs");
    const source = readFileSync(new URL("./index.ts", import.meta.url), "utf8");
    expect(source).toContain('const quietAccessLogs = env.NODE_ENV === "production";');
    expect(source).toContain(
      'app.use("/*", requestLog({ quietProbesAndAssets: quietAccessLogs }));',
    );
    expect(source).not.toMatch(/from "hono\/logger"/);
  });

  it("logs probes and static assets when quietProbesAndAssets is off (development)", async () => {
    const log = captureLog();
    try {
      const hono = new Hono<{ Variables: { requestId?: string } }>();
      hono.use("/*", requestLog({ quietProbesAndAssets: false }));
      hono.get("/health", (c) => c.json({ ok: true }));
      hono.get("/ready", (c) => c.json({ ok: true }));
      hono.get("/assets/app-123.js", (c) => c.text("console.log(1)"));

      expect((await hono.request("/health")).status).toBe(200);
      expect((await hono.request("/ready")).status).toBe(200);
      expect((await hono.request("/assets/app-123.js")).status).toBe(200);

      expect(log.records).toHaveLength(3);
      expect(log.records.map((r) => r.route)).toEqual(["/health", "/ready", "/assets/app-123.js"]);
    } finally {
      log.restore();
    }
  });

  it("omits successful GET/HEAD probes and static assets in production", async () => {
    const log = captureLog();
    try {
      const hono = new Hono<{ Variables: { requestId?: string } }>();
      hono.use("/*", requestLog({ quietProbesAndAssets: true }));
      hono.get("/health", (c) => c.json({ ok: true }));
      hono.get("/ready", (c) => c.json({ ok: true }));
      hono.get("/assets/app-abc123.js", (c) => c.text("ok"));
      hono.get("/assets/cached.css", (c) => c.body(null, 304));
      hono.get("/favicon.ico", (c) => c.text("ico"));
      hono.get("/manifest.webmanifest", (c) => c.text("{}"));
      hono.get("/sw.js", (c) => c.text(""));
      hono.get("/registerSW.js", (c) => c.text(""));
      hono.get("/workbox-abc123.js", (c) => c.text(""));
      hono.get("/pwa-192x192.png", (c) => c.text("png"));
      hono.get("/apple-touch-icon-180x180.png", (c) => c.text("png"));
      hono.get("/maskable-icon-512x512.png", (c) => c.text("png"));
      hono.get("/offline.html", (c) => c.text("offline"));

      for (const [method, path] of [
        ["GET", "/health"],
        ["HEAD", "/health"],
        ["GET", "/ready"],
        ["HEAD", "/ready"],
        ["GET", "/assets/app-abc123.js"],
        ["GET", "/assets/cached.css"],
        ["GET", "/favicon.ico"],
        ["GET", "/manifest.webmanifest"],
        ["GET", "/sw.js"],
        ["GET", "/registerSW.js"],
        ["GET", "/workbox-abc123.js"],
        ["GET", "/pwa-192x192.png"],
        ["GET", "/apple-touch-icon-180x180.png"],
        ["GET", "/maskable-icon-512x512.png"],
        ["GET", "/offline.html"],
      ] as const) {
        const res = await hono.request(path, { method });
        expect(res.status).toBeLessThan(400);
      }

      expect(log.records).toEqual([]);
    } finally {
      log.restore();
    }
  });

  it("still logs errors on quieted probe and static asset paths in production without leaking queries", async () => {
    const log = captureLog();
    try {
      const hono = new Hono<{ Variables: { requestId?: string } }>();
      hono.use("/*", requestLog({ quietProbesAndAssets: true }));
      hono.get("/ready", (c) => c.json({ ok: false }, 503));
      hono.get("/health", () => {
        throw new Error("boom");
      });
      hono.onError((_err, c) => c.text("Internal Server Error", 500));

      expect((await hono.request("/ready")).status).toBe(503);
      expect((await hono.request(`/assets/missing.js?token=${TOKEN}`)).status).toBe(404);
      expect((await hono.request("/health")).status).toBe(500);

      expect(log.records).toHaveLength(3);
      expect(log.records[0]).toMatchObject({ method: "GET", route: "/ready", status: 503 });
      expect(log.records[1]).toMatchObject({ method: "GET", status: 404 });
      expect(log.records[2]).toMatchObject({ method: "GET", route: "/health", status: 500 });
      expect(JSON.stringify(log.records)).not.toContain(TOKEN);
    } finally {
      log.restore();
    }
  });

  it("logs a 500 record and rethrows if a downstream handler rejects on a quieted path", async () => {
    const log = captureLog();
    try {
      const middleware = requestLog({ quietProbesAndAssets: true });
      const ctx = {
        req: { method: "GET", url: `https://kb.example.com/health?token=${TOKEN}` },
        res: new Response(null, { status: 200 }),
        get: () => "req-err",
      };

      await expect(
        middleware(ctx as unknown as Parameters<typeof middleware>[0], async () => {
          throw new Error("boom");
        }),
      ).rejects.toThrow("boom");

      expect(log.records).toHaveLength(1);
      expect(log.records[0]).toMatchObject({
        site: "http.request",
        requestId: "req-err",
        method: "GET",
        status: 500,
      });
      expect(JSON.stringify(log.records)).not.toContain(TOKEN);
    } finally {
      log.restore();
    }
  });

  it("still logs non-asset requests, traversal paths, and non-GET/HEAD probe/asset methods in production", async () => {
    const log = captureLog();
    try {
      const hono = new Hono<{ Variables: { requestId?: string } }>();
      hono.use("/*", requestLog({ quietProbesAndAssets: true }));
      hono.get("/en-US/setup", (c) => c.text("setup"));
      hono.post("/rpc/kbs/list", (c) => c.json([]));
      hono.post("/mcp", (c) => c.json({ ok: true }));
      hono.get("/robots.txt", (c) => c.text("User-agent: *"));
      hono.get("/api/auth/reset-password/:token", (c) => c.text("reset"));
      hono.post("/health", (c) => c.json({ ok: true }));
      hono.post("/assets/upload", (c) => c.json({ ok: true }));

      expect((await hono.request("/en-US/setup")).status).toBe(200);
      expect((await hono.request("/rpc/kbs/list", { method: "POST" })).status).toBe(200);
      expect((await hono.request("/mcp", { method: "POST" })).status).toBe(200);
      expect((await hono.request("/robots.txt")).status).toBe(200);
      expect((await hono.request(`/assets/../api/auth/reset-password/${TOKEN}`)).status).toBe(200);
      expect((await hono.request("/health", { method: "POST" })).status).toBe(200);
      expect((await hono.request("/assets/upload", { method: "POST" })).status).toBe(200);

      expect(log.records).toHaveLength(7);
      expect(log.records.map((r) => `${r.method} ${r.route}`)).toEqual([
        "GET /en-US/setup",
        "POST /rpc/kbs/list",
        "POST /mcp",
        "GET /robots.txt",
        "GET /api/auth/reset-password/:token",
        "POST /health",
        "POST /assets/upload",
      ]);
      expect(JSON.stringify(log.records)).not.toContain(TOKEN);
    } finally {
      log.restore();
    }
  });
});
