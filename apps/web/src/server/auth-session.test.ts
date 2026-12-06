import { beforeEach, describe, expect, it, vi } from "vitest";

import { hasSessionTokenCookie, resolveRouteSessionFromAuth, toRouteSession } from "./auth-session";

const getSessionMock = vi.fn();

const fullSession = {
  user: {
    id: "user-1",
    name: "Test User",
    email: "test@example.com",
    emailVerified: true,
    role: "admin",
    twoFactorEnabled: true,
    locale: "en-US",
    banned: false,
    createdAt: new Date("2026-01-01"),
    twoFactorGraceStartedAt: new Date("2026-01-05"),
    updatedAt: new Date("2026-01-02"),
  },
  session: {
    id: "session-1",
    token: "secret-session-token",
    userId: "user-1",
    expiresAt: new Date("2026-02-01"),
    createdAt: new Date("2026-01-01"),
    updatedAt: new Date("2026-01-02"),
  },
};

describe("auth route session server helpers", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("returns a route-safe session shape without the session token", () => {
    expect(toRouteSession(fullSession)).toEqual({
      user: {
        id: "user-1",
        name: "Test User",
        email: "test@example.com",
        emailVerified: true,
        role: "admin",
        twoFactorEnabled: true,
        createdAt: new Date("2026-01-01").getTime(),
        twoFactorGraceStartedAt: new Date("2026-01-05").getTime(),
      },
    });
  });

  // `createdAt` crosses the createServerFn boundary, so it travels as epoch
  // milliseconds rather than a Date. The forced-2FA enrollment grace window is
  // measured from it; an unreadable value must become null, not NaN, so the
  // grace fails closed.
  it("normalizes an unreadable createdAt to null", () => {
    expect(
      toRouteSession({ ...fullSession, user: { ...fullSession.user, createdAt: "nope" } })?.user
        .createdAt,
    ).toBeNull();
    expect(
      toRouteSession({ ...fullSession, user: { ...fullSession.user, createdAt: undefined } })?.user
        .createdAt,
    ).toBeNull();
  });

  it("returns null for a confirmed anonymous request", () => {
    expect(toRouteSession(null)).toBeNull();
  });

  it("uses request headers when resolving the route session", async () => {
    const headers = new Headers({ cookie: "session=abc" });
    getSessionMock.mockResolvedValue(fullSession);

    await expect(resolveRouteSessionFromAuth(headers, getSessionMock)).resolves.toEqual({
      status: "resolved",
      session: {
        user: {
          id: "user-1",
          name: "Test User",
          email: "test@example.com",
          emailVerified: true,
          role: "admin",
          twoFactorEnabled: true,
          createdAt: new Date("2026-01-01").getTime(),
          twoFactorGraceStartedAt: new Date("2026-01-05").getTime(),
        },
      },
    });
    expect(getSessionMock).toHaveBeenCalledOnce();
    const call = getSessionMock.mock.calls[0]?.[0] as { headers: Headers } | undefined;
    expect(call?.headers.get("cookie")).toBe("session=abc");
  });

  it("resolves a confirmed anonymous request to a resolved null session", async () => {
    getSessionMock.mockResolvedValue(null);

    await expect(resolveRouteSessionFromAuth(new Headers(), getSessionMock)).resolves.toEqual({
      status: "resolved",
      session: null,
    });
  });

  it("does not convert auth transport failures into anonymous sessions", async () => {
    getSessionMock.mockRejectedValue(new Error("auth service unavailable"));

    await expect(resolveRouteSessionFromAuth(new Headers(), getSessionMock)).resolves.toEqual({
      status: "error",
    });
  });
});

describe("hasSessionTokenCookie", () => {
  it("detects the __Host- and plain Better-Auth session token", () => {
    expect(hasSessionTokenCookie("__Host-better-auth.session_token=abc.def")).toBe(true);
    expect(hasSessionTokenCookie("theme=dark; better-auth.session_token=abc")).toBe(true);
  });

  it("is false with no cookie header, legacy __Secure- prefix, or an empty token", () => {
    expect(hasSessionTokenCookie(null)).toBe(false);
    expect(hasSessionTokenCookie(undefined)).toBe(false);
    expect(hasSessionTokenCookie("")).toBe(false);
    expect(hasSessionTokenCookie("__Secure-better-auth.session_token=abc.def")).toBe(false);
    expect(hasSessionTokenCookie("better-auth.session_token=")).toBe(false);
    expect(hasSessionTokenCookie("__Host-better-auth.session_token=")).toBe(false);
  });

  // A visitor mid-login holds only the 2FA challenge cookie: they are not
  // signed in yet and must still see the landing page, not bounce to the app.
  it("ignores other Better-Auth cookies and look-alike names", () => {
    expect(hasSessionTokenCookie("better-auth.two_factor=abc")).toBe(false);
    expect(hasSessionTokenCookie("better-auth.session_data=abc")).toBe(false);
    expect(hasSessionTokenCookie("x-better-auth.session_token=abc")).toBe(false);
    expect(hasSessionTokenCookie("note=better-auth.session_token=abc")).toBe(false);
  });
});
