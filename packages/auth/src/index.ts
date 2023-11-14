import { DEFAULT_LOCALE, isSupportedLocale } from "@knowledge-base/config/locales";
import prisma from "@knowledge-base/db";
import { errorClassOf, logInternalError } from "@knowledge-base/env/log";
import { env, FORCE_SSO, resolveAppName, SSO_ENABLED } from "@knowledge-base/env/server";
import {
  isEmailConfigured,
  renderResetPassword,
  renderTwoFactorOtp,
  renderVerifyEmail,
  sendEmail,
} from "@knowledge-base/mailer";
import { BASE_ERROR_CODES, type BetterAuthPlugin, betterAuth } from "better-auth";
import { APIError, createAuthMiddleware, isAPIError } from "better-auth/api";
import { deleteSessionCookie } from "better-auth/cookies";
import { admin, genericOAuth, twoFactor } from "better-auth/plugins";
import { defaultAc, userAc } from "better-auth/plugins/admin/access";
import {
  afterAccountCreate,
  afterUserUpdate,
  noteVerificationWrite,
} from "./account-activation.js";
import { assertOrdinaryAccountDeletionAllowed } from "./account-deletion-policy.js";
import { authLogger } from "./auth-logger";
import {
  createBootstrapDatabaseAdapter,
  isBootstrapComplete,
  rejectImpersonatedSession,
} from "./bootstrap.js";
import { resolveAuthCookieConfig } from "./cookie-config.js";
import {
  passwordChangeRevocationTarget,
  passwordChangeUserId,
  revokeCredentialsAfterPasswordChange,
  revokeCredentialsAfterPasswordReset,
  revokeResetLinksAfterPasswordChange,
} from "./credential-revocation.js";
import { resolveDevicePlugins } from "./device-approval";
import { refuseEmailChange } from "./email-change-policy.js";
import { resolveMcpPlugins } from "./mcp-plugins.js";
import { createPasswordPepper } from "./password-pepper.js";
import { PASSWORD_MAX_LENGTH, PASSWORD_MIN_LENGTH } from "./password-policy.js";
import {
  isResetLinkRedeemable,
  recordResetLinkProof,
  resetTokenOf,
} from "./password-reset-links.js";
import {
  fencePasswordSessionAfter,
  fencePasswordSessionBefore,
  recordTwoFactorChallenge,
} from "./password-sign-in-fence.js";
import {
  confirmPasswordWriteLocked,
  guardPasswordAccountCreate,
  guardPasswordAccountUpdate,
  passwordWriteLockAcquiredAt,
} from "./password-write-lock.js";
import { RESET_PASSWORD_PATH } from "./reset-link-rules.js";
import { knowledgeBaseAdminPermissions } from "./roles";
import { createSessionCacheVersion } from "./session-authority";
import { resolveSignupLocale } from "./signup-locale.js";
import { markUserCreatedInRequest, neutralSignUpResponse } from "./signup-response.js";
import { TWO_FACTOR_ALLOW_PASSWORDLESS_ENROLLMENT } from "./two-factor-policy.js";
import { applyTwoFactorTotpBranding, resolveTwoFactorTotpBranding } from "./two-factor-totp-uri.js";
import { ADMIN_CREATE_USER_PATH } from "./user-columns.js";
import { getGrantedUserLocale, refuseUngrantedAdminCreateUser } from "./user-creation-policy.js";
import { withVerificationCallback } from "./verification-callback.js";
import { queueAfterCommitDetached, VERIFICATION_MAIL_LOG_SITE } from "./verification-mail.js";

export { drainVerificationMail } from "./verification-mail.js";

/**
 * Where a failed detached reset mail is logged. Its own site because the
 * verification one says "sign-up verification email"; the record carries only
 * the error class and code, never the token or address.
 */
const RESET_EMAIL_LOG_SITE = "auth.reset-email" as const;

const ssoEnabled = SSO_ENABLED;
const forceSso = FORCE_SSO;
const isCrossOrigin = !!env.CORS_ORIGIN;
const cookieConfig = resolveAuthCookieConfig({
  betterAuthUrl: env.BETTER_AUTH_URL,
  nodeEnv: env.NODE_ENV,
  isCrossOrigin,
});

export const passwordPepper = createPasswordPepper({
  secret: env.BETTER_AUTH_SECRET.reveal(),
  previousSecret: env.BETTER_AUTH_SECRET_PREVIOUS?.reveal(),
});

// Single source of truth for the deployment's TOTP branding: configured display
// name (`VITE_APP_NAME`, defaulting to `DEFAULT_APP_NAME`, never a slug) plus
// the public 512px logo URL. The display name is passed to both
// `betterAuth({ appName })` — which Better Auth's `/two-factor/get-totp-uri`
// reads via `ctx.context.appName` because `twoFactor` does not forward
// `options.issuer` to its TOTP sub-plugin — and `twoFactor({ issuer })` —
// which `/two-factor/enable` reads — and `hooks.after` post-processes every
// returned `totpURI` through `applyTwoFactorTotpBranding` to attach `image=`.
const twoFactorBranding = resolveTwoFactorTotpBranding({
  appName: resolveAppName(),
  webOrigin: env.CORS_ORIGIN || env.BETTER_AUTH_URL,
});

const twoFactorPlugin = twoFactor({
  issuer: twoFactorBranding.issuer,
  // SSO-only users have no credential password to confirm. Better Auth
  // still requires a password whenever a credential account exists, so
  // this lets an authenticated SSO session enroll without weakening the
  // password-confirmation boundary for email/password accounts.
  allowPasswordless: TWO_FACTOR_ALLOW_PASSWORDLESS_ENROLLMENT,
  // Email OTP as a second factor — only wired when SMTP is configured.
  // TOTP + backup codes always remain available regardless.
  //
  // Caveat (documented, mitigated elsewhere): Better-Auth's send-otp
  // endpoint catches a thrown/rejected sendOTP and still returns
  // { status: true } (otp/index.ts) — it will NOT surface an SMTP failure to
  // the caller. The login challenge therefore preflights SMTP reachability
  // via `auth.verifyEmailTransport` (→ mailer `verifyTransport()`) before
  // claiming a code was sent. Here we just do the real send and let a
  // failure throw so it is logged server-side.
  ...(isEmailConfigured()
    ? {
        otpOptions: {
          // Hash codes at rest rather than storing them in plaintext
          // (Better-Auth's default).
          storeOTP: "hashed" as const,
          sendOTP: async ({ user, otp }: { user: { id: string; email: string }; otp: string }) => {
            // additionalFields like `locale` aren't on the callback's typed
            // user shape — fetch the row so the code email is localized
            // (renderer falls back to en-US for missing/unsupported values).
            const row = await prisma.user.findUnique({
              where: { id: user.id },
              select: { locale: true },
            });
            const { subject, html } = renderTwoFactorOtp({
              otp,
              locale: row?.locale ?? "en-US",
            });
            await sendEmail({ to: user.email, subject, html });
          },
        },
      }
    : {}),
});

/**
 * Social ID-token sign-in (`POST /sign-in/social` with `idToken`) mints a
 * session directly and is never matched by the 2FA plugin's credential
 * sign-in hook or the SSO callback hook above. The app only signs in through
 * the redirect flow, so refuse the ID-token form outright.
 */
const rejectIdTokenSignIn = {
  id: "reject-id-token-sign-in",
  hooks: {
    before: [
      {
        matcher: (ctx: { path?: string }) => ctx.path === "/sign-in/social",
        handler: createAuthMiddleware(async (ctx) => {
          const body: unknown = ctx.body;
          if (body && typeof body === "object" && "idToken" in body && body.idToken != null) {
            throw new APIError("FORBIDDEN", { message: "ID token sign-in is not supported." });
          }
        }),
      },
    ],
  },
} satisfies BetterAuthPlugin;

function logRevocationFailure(
  userId: string | undefined,
  error: unknown,
  reason: "SECURITY.password_reset" | "SECURITY.password_change",
): void {
  // Fixed SECURITY marker; never log exception text, reset tokens or SQL.
  logInternalError(
    "auth.library.error",
    { constructor: { name: errorClassOf(error) } },
    { reason, userId },
  );
}

export const auth = betterAuth({
  appName: twoFactorBranding.issuer,
  // The base Prisma adapter keeps Better Auth's default transaction:false.
  // This app's bootstrap/identity wrapper deliberately supplies explicit
  // transactions for singleton selection and identity writes (bootstrap.ts).
  // Sign-up's locale lookup and SMTP delivery are queued after commit and
  // detached (verification-mail.ts). Mail has 10 s setup + 10 s send per
  // attempt (three attempts); awaiting it plus DB work inside Prisma's default
  // 5 s transaction risks expiry and cannot see the new locale row.
  database: createBootstrapDatabaseAdapter(prisma),
  hooks: {
    before: createAuthMiddleware(async (ctx) => {
      const adapter = ctx.context.internalAdapter;
      const expected =
        ctx.path === "/get-session" || ctx.path === "/sign-out"
          ? null
          : (ctx.headers ?? ctx.request?.headers)?.get("X-Expected-User");
      if (expected) {
        // Read the signed cookie's live owner before any policy hides it.
        const token = await ctx.getSignedCookie(
          ctx.context.authCookies.sessionToken.name,
          ctx.context.secret,
        );
        if (token) {
          const session = await adapter.findSession(token).catch(() => {
            throw new APIError("SERVICE_UNAVAILABLE", {
              code: "SESSION_UNAVAILABLE",
              message: "Session verification unavailable",
            });
          });
          if (session && session.session.expiresAt > new Date() && session.user.id !== expected) {
            throw new APIError("CONFLICT", {
              code: "IDENTITY_CHANGED",
              message: "Document identity changed",
            });
          }
          // Keep the raw resolution through admission. Better Auth still
          // applies its session policies, and the write check below validates
          // the same live row instead of looking it up again.
          ctx.context.internalAdapter = {
            ...adapter,
            findSession: async (candidate) =>
              candidate === token ? session : adapter.findSession(candidate),
          };
        }
      }
      await rejectImpersonatedSession(ctx);
      const method = ctx.method ?? ctx.request?.method;
      // Anonymous credential/recovery flows must remain usable with an old cookie.
      const anonymous =
        ctx.path?.startsWith("/sign-in/") ||
        ctx.path?.startsWith("/sign-up/") ||
        ctx.path?.startsWith("/callback/") ||
        [
          "/sign-out",
          "/reset-password",
          "/request-password-reset",
          // These pinned plugin endpoints use client/device credentials, not a
          // browser session. Optional-session registration/consent stays gated.
          "/oauth2/token",
          "/oauth2/introspect",
          "/oauth2/revoke",
          "/device/code",
          "/device/token",
        ].includes(ctx.path ?? "");
      const cached = ctx.context.session;
      if (method && method !== "GET" && !anonymous && cached) {
        // The pinned update-user endpoint reissues cache cookies from its session.
        // Recheck even when an earlier hook already resolved an accepted cache.
        const live = await ctx.context.internalAdapter.findSession(cached.session.token);
        if (
          !live ||
          live.session.expiresAt <= new Date() ||
          live.session.userId !== cached.session.userId
        ) {
          ctx.context.session = null;
          deleteSessionCookie(ctx);
          throw new APIError("UNAUTHORIZED", { message: "Unauthorized" }, ctx.responseHeaders);
        }
        ctx.context.session = live;
      }
      // Endpoint work may mutate sessions and needs the original live adapter.
      ctx.context.internalAdapter = adapter;
      if (
        ctx.path === "/two-factor/enable" &&
        ctx.body &&
        typeof ctx.body === "object" &&
        !Array.isArray(ctx.body)
      ) {
        // Always emit TOTP URIs with the deployment's configured display name;
        // never let a request body override `issuer` to a slug or arbitrary string.
        return {
          context: {
            body: { ...(ctx.body as Record<string, unknown>), issuer: twoFactorBranding.issuer },
          },
        };
      }
      if (ctx.path !== RESET_PASSWORD_PATH) return;
      // A reset link that was not mailed to the account's own address is
      // spendable only while the account is a pending invite: one left over
      // after activation is refused (and deleted) here, before the sweep below
      // could sign the account out, exactly like an expired token, which the
      // reset page already handles. The same rule is enforced again inside the
      // spending transaction (reset-link-rules.ts `admitResetSpend`).
      // A failed check answers like a failed sweep: 503, nothing changed, the
      // same link can be retried.
      const resetToken = resetTokenOf({ path: ctx.path, body: ctx.body, query: ctx.query });
      let redeemable = true;
      try {
        if (resetToken) redeemable = await isResetLinkRedeemable(resetToken);
      } catch (error) {
        logRevocationFailure(undefined, error, "SECURITY.password_reset");
        throw new APIError("SERVICE_UNAVAILABLE", {
          message:
            "We couldn't finish securing your account. Nothing was changed — try the link again.",
        });
      }
      if (!redeemable) throw APIError.from("BAD_REQUEST", BASE_ERROR_CODES.INVALID_TOKEN);
      // Mirror the pinned endpoint, including its query-token fallback and expiry comparison.
      const token = ctx.body?.token || ctx.query?.token;
      if (!token) return;
      let userId: string | undefined;
      try {
        const verification = await ctx.context.internalAdapter.findVerificationValue(
          `reset-password:${token}`,
        );
        if (!verification || verification.expiresAt < new Date()) return;
        userId = verification.value;
        await revokeCredentialsAfterPasswordReset(userId);
      } catch (error) {
        logRevocationFailure(userId, error, "SECURITY.password_reset");
        throw new APIError("SERVICE_UNAVAILABLE", {
          message:
            "We couldn't finish securing your account. Nothing was changed — try the link again.",
        });
      }
      // Safe direction: if reset later fails before the password write, the
      // password is unchanged but the user is signed out everywhere and their
      // credentials stay revoked.
    }),
    after: createAuthMiddleware(async (ctx) => {
      if (ctx.path === "/two-factor/enable" || ctx.path === "/two-factor/get-totp-uri") {
        const returned = ctx.context.returned;
        if (
          !isAPIError(returned) &&
          returned &&
          typeof returned === "object" &&
          "totpURI" in returned &&
          typeof (returned as { totpURI?: unknown }).totpURI === "string"
        ) {
          return ctx.json({
            ...(returned as Record<string, unknown>),
            totpURI: applyTwoFactorTotpBranding(
              (returned as { totpURI: string }).totpURI,
              twoFactorBranding,
            ),
          });
        }
        return;
      }
      if (ctx.path === "/change-password") {
        // Better Auth verifies the old password before its transaction. These
        // sweeps run only after the new password commits, so a failure cannot
        // roll it back: log SECURITY and propagate the failure to the caller.
        if (isAPIError(ctx.context.returned)) return;
        const target = passwordChangeRevocationTarget({
          path: ctx.path,
          body: ctx.body,
          returned: ctx.context.returned,
        });
        const userId =
          target?.userId ??
          passwordChangeUserId({ path: ctx.path, returned: ctx.context.returned });
        if (!userId) return;
        // One lock slot for both sweeps, run in sequence: the password-write
        // lock reserves exactly one nested slot (password-write-lock.ts).
        const createdAtLte = passwordWriteLockAcquiredAt();
        // Each sweep is attempted on its own: the password is already
        // committed here, so a failure in one sweep must not skip the other —
        // stale credentials and mailed reset links both have to be revoked on
        // EVERY successful change. Log each failure as SECURITY and propagate
        // the first one (in call order) after both sweeps have run.
        let firstError: { error: unknown } | undefined;
        try {
          if (target) await revokeCredentialsAfterPasswordChange(target);
        } catch (error) {
          firstError ??= { error };
          logRevocationFailure(userId, error, "SECURITY.password_change");
        }
        try {
          await revokeResetLinksAfterPasswordChange(userId, { createdAtLte });
        } catch (error) {
          firstError ??= { error };
          logRevocationFailure(userId, error, "SECURITY.password_change");
        }
        if (firstError) throw firstError.error;
        return;
      }
      // Generic OAuth 1.7.10 registers a social provider on the core callback.
      // The built-in 2FA matcher covers credential sign-ins only.
      if (ctx.path !== "/callback/:id" || ctx.params?.id !== "sso") return;
      const data = ctx.context.newSession;
      if (!data?.user.twoFactorEnabled) return;
      const webOrigin = env.CORS_ORIGIN || env.BETTER_AUTH_URL;
      const callback = new URL(ctx.context.responseHeaders?.get("location") || "/", webOrigin);
      const callbackLang = callback.pathname.split("/")[1];
      const userLocale = "locale" in data.user ? data.user.locale : undefined;
      const lang =
        callback.origin === new URL(webOrigin).origin && isSupportedLocale(callbackLang)
          ? callbackLang
          : isSupportedLocale(userLocale)
            ? userLocale
            : DEFAULT_LOCALE;
      // Reuse the configured plugin handler: it owns trusted-device validation,
      // session deletion/cache-cookie scrubbing and signed pending-2FA records.
      // Better Call's middleware return type omits the returnHeaders envelope.
      const result: unknown = await twoFactorPlugin.hooks.after[0]!.handler({
        ...ctx,
        returnHeaders: true,
      });
      if (
        !result ||
        typeof result !== "object" ||
        !("headers" in result) ||
        !(result.headers instanceof Headers) ||
        !("response" in result)
      ) {
        throw ctx.error("INTERNAL_SERVER_ERROR");
      }
      for (const cookie of result.headers.getSetCookie()) {
        ctx.responseHeaders.append("set-cookie", cookie);
      }
      const response = result.response;
      if (
        !response ||
        typeof response !== "object" ||
        !("twoFactorRedirect" in response) ||
        response.twoFactorRedirect !== true
      )
        return;
      const challenge = new URL(`/${lang}/login`, webOrigin);
      challenge.searchParams.set("twoFactor", "true");
      challenge.searchParams.set(
        "redirectTo",
        callback.origin === new URL(webOrigin).origin
          ? `${callback.pathname}${callback.search}${callback.hash}`
          : // The web app's signed-in home (APP_HOME, apps/web/src/lib/app-home.ts).
            `/${lang}/kbs`,
      );
      throw ctx.redirect(challenge.toString());
    }),
  },

  logger: authLogger,

  trustedOrigins: isCrossOrigin ? [env.CORS_ORIGIN!, env.BETTER_AUTH_URL] : [env.BETTER_AUTH_URL],
  user: {
    additionalFields: {
      // Surface the Prisma `User.locale` column on the typed session so the
      // web app can read `session.user.locale` (and the i18n hook can sync it
      // into i18next). Default mirrors the Prisma `@default("en-US")` so a
      // pre-existing user that hasn't picked a locale yet reads as en-US.
      locale: {
        type: "string",
        required: false,
        defaultValue: "en-US",
        input: false, // not settable via signUp/updateUser; goes through the dedicated procedure
      },
      operationalAlerts: {
        type: "boolean",
        required: false,
        defaultValue: true,
        input: false,
      },
      // When forced 2FA first applied to this user; the enrollment grace
      // runs from here (NULL: from createdAt). Server-written only.
      twoFactorGraceStartedAt: {
        type: "date",
        required: false,
        input: false,
      },
      // Bound into the session cookie cache (session-authority.ts): a cached
      // snapshot is reused only while this equals the live row's. Maintained
      // solely by a database trigger.
      authorityVersion: {
        type: "number",
        required: false,
        defaultValue: 0,
        input: false,
      },
    },
  },
  emailAndPassword: {
    enabled: !forceSso,
    requireEmailVerification: true,
    // ./password-policy.ts: the same numbers the web's new-password forms
    // validate against and show under the field. Better-Auth's default floor
    // is 8; there is no breached-password check, so length is the only
    // guessing cost. The login form deliberately does not mirror it, since an
    // account created under an older policy must still be able to
    // authenticate.
    password: { hash: passwordPepper.hash, verify: passwordPepper.verify },
    minPasswordLength: PASSWORD_MIN_LENGTH,
    maxPasswordLength: PASSWORD_MAX_LENGTH,
    // The pre-sweep signs out every browser session before the password write;
    // keep Better Auth's transactional deletion as defense in depth.
    // A cached cookie of a deleted session is refused on its next request
    // (session-authority.ts versions the cache by the live session/user).
    // The reset hook also revokes every standing credential and pending CLI login.
    revokeSessionsOnPasswordReset: true,
    // Spending a reset link verifies the email only when its proof was
    // recorded (mailed, or a no-SMTP invite), and deletes the user's other
    // reset links, in Better Auth's own spending transaction together with the
    // password write (reset-link-rules.ts `admitResetSpend`, called from the
    // bootstrap adapter's `consumeOne`). This callback runs after that commit.
    onPasswordReset: async ({ user }) => {
      // Sweep again after the password transaction as defense in depth.
      // The pre-sweep already prevents old browser sessions minting in the gap.
      try {
        await revokeCredentialsAfterPasswordReset(user.id);
      } catch (error) {
        logRevocationFailure(user.id, error, "SECURITY.password_reset");
        throw error;
      }
    },
    sendResetPassword: async ({ user, url, token }) => {
      // Detached from the request (verification-mail.ts): a known address pays
      // the user lookup and SMTP delivery, an unknown one would not, so an
      // awaited send is a timing oracle for account existence. Better Auth
      // 1.7.30 mints the reset token outside any transaction and swallows this
      // callback's async throws, so detaching is safe and cannot roll anything
      // back.
      await queueAfterCommitDetached(
        async () => {
          // Same locale-resolution dance as sendVerificationEmail: Better-Auth's
          // callback `user` is typed against the base user shape, so `locale`
          // (an additionalField) isn't on it. Fetch the row via Prisma so the
          // reset email routes through the recipient's preferred locale (the
          // renderer falls back to en-US for any unsupported / missing value).
          //
          // `url` already points at Better-Auth's /api/auth/reset-password/:token
          // endpoint, which validates the token and redirects to the `redirectTo`
          // passed by the client (the web /$lang/reset-password page) with
          // `?token=` appended (or `?error=INVALID_TOKEN` on a bad token).
          const row = await prisma.user.findUnique({
            where: { id: user.id },
            select: { locale: true },
          });
          const { subject, html } = renderResetPassword({
            url,
            locale: row?.locale ?? "en-US",
          });
          await sendEmail({
            to: user.email,
            subject,
            html,
          });
          // The link went to the mailbox, so spending it proves the address, and
          // it stays spendable once the account is active (password-reset-links.ts).
          // The mail is already out: a failed record must not fail the request.
          // The link then counts as unproved (refused for an active account, fail
          // closed); the user requests another.
          try {
            await recordResetLinkProof({
              token,
              userId: user.id,
              email: user.email,
              proof: "mailbox",
            });
          } catch (err) {
            logInternalError("auth.reset-link-proof", err, { userId: user.id });
          }
        },
        { logSite: RESET_EMAIL_LOG_SITE },
      );
    },
  },
  emailVerification: {
    sendVerificationEmail: async ({ user, url }) =>
      // Always detached from the request (verification-mail.ts): sign-up runs
      // this from its own after-transaction hook since Better Auth 1.7.29, and
      // the re-send endpoint (/send-verification-email) and sign-in must not
      // answer a known address differently from an unknown one either — an
      // awaited SMTP send is an account-existence oracle.
      queueAfterCommitDetached(
        async () => {
          // Better-Auth's `additionalFields` are present at runtime but the
          // sendVerificationEmail callback's `user` is typed against the base
          // user shape — `locale` isn't on it. Fetch the row via Prisma so the
          // recipient's preferred locale routes through to the renderer (which
          // falls back to en-US for any unsupported / missing value). On sign-up
          // this runs after the commit, so the row (and its sign-up locale) is
          // visible here.
          const row = await prisma.user.findUnique({
            where: { id: user.id },
            select: { locale: true },
          });
          const { subject, html } = renderVerifyEmail({
            // `url` points at Better-Auth's /api/auth/verify-email endpoint, which
            // validates the token and then redirects to the `callbackURL` query
            // param — defaulting to `/` if nobody sets one. Rewrite it here (rather
            // than at each call site) so every verification email, whatever
            // triggered it, lands on the web /$lang/verify-email page with either a
            // confirmation or Better-Auth's `?error=` code.
            // CORS_ORIGIN is the web app's origin when it is served from a
            // different host than this API. Passing it makes the callback absolute
            // so the emailed link lands on the app, not on the API hostname.
            url: withVerificationCallback(url, row?.locale, env.CORS_ORIGIN),
            locale: row?.locale ?? "en-US",
          });
          await sendEmail({
            to: user.email,
            subject,
            html,
          });
        },
        { logSite: VERIFICATION_MAIL_LOG_SITE },
      ),
    sendOnSignUp: true,
    // `requireEmailVerification` above rejects a correct password on an
    // unverified account. Without this, that rejection is a dead end: the
    // original link expires after an hour and nothing re-sends it. The login
    // form additionally links to /$lang/verify-email for the case where the
    // re-sent mail doesn't arrive either.
    sendOnSignIn: true,
  },
  secret: env.BETTER_AUTH_SECRET.reveal(),
  baseURL: env.BETTER_AUTH_URL,
  session: {
    // session:30d, refresh every 1d
    expiresIn: 60 * 60 * 24 * 30,
    updateAge: 60 * 60 * 24,
    // Short-lived signed cookie cache: skips Better Auth's full session/user
    // load on most requests. The cached snapshot is bound to the live session
    // row and the user's trigger-maintained authorityVersion on every request
    // (one indexed lookup), so revocation, reset, ban, role, 2FA, grace-start
    // and credential changes and a restore invalidate it at once
    // (session-authority.ts).
    cookieCache: {
      enabled: true,
      maxAge: 60,
      version: createSessionCacheVersion(prisma),
    },
  },
  advanced: {
    // No product or security decision consumes stored session IPs. Better Auth
    // otherwise resolves forwarded headers independently of TRUST_PROXY_HOPS.
    // Minimize collection; app IP budgets and audit lines still use the
    // canonical server resolver. Existing rows are not erased here (see
    // docs/hosting.md#session-cookies).
    ipAddress: { disableIpTracking: true },
    // Emit `__Host-better-auth.*` on HTTPS/production (Secure, Path=/, no Domain)
    // and plain `better-auth.*` on plain-HTTP dev/test (./cookie-config.ts).
    ...cookieConfig,
  },
  // Better-Auth ships its own rate limiter, enabled by default in production
  // only. We turn it OFF and rely on the Redis-backed limiters in
  // `apps/server/src/rate-limit.ts`, which cover the same routes. This is a
  // consolidation, not a removal.
  //
  // Why: the built-in limiter defaults to `storage: "memory"` and keys on
  // `${ip}|${path}`. Two problems compound in a real deployment.
  //   1. Memory storage is per-process, so the effective limit multiplies by
  //      replica count and resets on every deploy.
  //   2. Its IP resolution returns null when `X-Forwarded-For` carries more
  //      than one entry and no `trustedProxies` is configured — the normal
  //      case behind Render or any two-hop proxy. The key then degenerates to
  //      the literal string "no-trusted-ip", SHARED BY EVERY CLIENT. Its
  //      built-in rule of 3 sign-ins per 10s would then apply to the whole
  //      deployment at once: a self-inflicted outage that is also no defense,
  //      announced by a single startup warning.
  // The limiters in apps/server are Redis-backed (correct across replicas,
  // survive deploys), key on the app's own proxy-aware `resolveClientIp`, and
  // are tunable via RATE_LIMIT_* env vars. Running both would double-count
  // and make 429s impossible to attribute.
  //
  // Re-enabling it requires a reviewed canonical-IP handoff and shared
  // secondaryStorage; do not restore an independent forwarded-header resolver.
  rateLimit: { enabled: false },
  plugins: [
    rejectIdTokenSignIn,
    ...resolveDevicePlugins({
      db: prisma,
      canonicalOrigin: new URL(env.BETTER_AUTH_URL).origin,
      baseUrl: env.BETTER_AUTH_URL,
      webOrigin: env.CORS_ORIGIN || env.BETTER_AUTH_URL,
    }),
    ...resolveMcpPlugins({
      db: prisma,
      baseUrl: env.BETTER_AUTH_URL,
      secret: env.BETTER_AUTH_SECRET.reveal(),
    }),
    admin({
      defaultRole: "user",
      roles: { admin: defaultAc.newRole(knowledgeBaseAdminPermissions), user: userAc },
    }),
    twoFactorPlugin,
    ...(ssoEnabled && env.SSO_CLIENT_ID && env.SSO_CLIENT_SECRET && env.SSO_ISSUER
      ? [
          genericOAuth({
            config: [
              {
                providerId: "sso",
                discoveryUrl: `${env.SSO_ISSUER}/.well-known/openid-configuration`,
                clientId: env.SSO_CLIENT_ID,
                clientSecret: env.SSO_CLIENT_SECRET.reveal(),
                scopes: ["openid", "profile", "email"],
              },
            ],
          }),
        ]
      : []),
    // Last, so its sign-up after-hook gives the final body (signup-response.ts).
    neutralSignUpResponse({
      isBootstrapComplete: () => isBootstrapComplete(prisma),
      canBootstrapByEmail: () => isEmailConfigured(),
    }),
  ],
  databaseHooks: {
    session: {
      create: {
        before: async (session, context) => {
          await fencePasswordSessionBefore(session, context);
          // Two-factor rotations pass the parent row as an override after
          // Better Auth's IP default; never copy a legacy IP into a new row.
          return { data: { ...session, ipAddress: "" } };
        },
        after: async (session, context) => fencePasswordSessionAfter(session, context),
      },
    },
    account: {
      create: {
        before: async (account, context) => guardPasswordAccountCreate(account, context),
        after: async (account) => {
          await confirmPasswordWriteLocked({ hash: passwordPepper.hash });
          // IdP activation cleanup runs after the write committed, with no authority lock held.
          await afterAccountCreate(account);
        },
      },
      update: {
        before: async (data) => guardPasswordAccountUpdate(data),
        after: async () => confirmPasswordWriteLocked({ hash: passwordPepper.hash }),
      },
    },
    verification: {
      create: {
        after: async (verification, context) => recordTwoFactorChallenge(verification, context),
      },
    },
    user: {
      // No email change on this server, and no admin-asserted verification
      // (email-change-policy.ts). A write that verifies the email activates
      // the account: its leftover set-password links die once it is committed
      // (account-activation.ts).
      update: {
        before: async (data, context) => {
          refuseEmailChange(data, context);
          noteVerificationWrite(data, context);
        },
        after: async (user, context) => afterUserUpdate(user, context),
      },
      create: {
        before: async (user, context) => {
          // Only users.invite reaches /admin/create-user (user-creation-policy.ts).
          refuseUngrantedAdminCreateUser(context);
          // An admin invite chooses the invitee's language; a sign-up uses the
          // locale the client is rendering.
          const locale = getGrantedUserLocale() ?? resolveSignupLocale(context?.headers);
          // Locale, and admin-created accounts start unverified (only the
          // emailed set-password link proves the mailbox). First-admin
          // selection, role assignment, signup-disabled enforcement and the
          // server-owned column allowlist run inside the wrapped adapter
          // transaction (bootstrap.ts, user-columns.ts).
          const adminCreated = context?.path === ADMIN_CREATE_USER_PATH;
          return {
            data: { ...user, locale, ...(adminCreated ? { emailVerified: false } : {}) },
          };
        },
        // While sign-up is disabled, the sign-up after-hook lets a 200 stand
        // only when this fired (signup-response.ts).
        after: async () => markUserCreatedInRequest(),
      },
      delete: {
        before: async (user) => {
          const userId = typeof user.id === "string" ? user.id : undefined;
          if (!userId) return;
          await assertOrdinaryAccountDeletionAllowed(prisma, userId);
        },
      },
    },
  },
});

export type Session = typeof auth.$Infer.Session;
