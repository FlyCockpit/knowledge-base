import { logEvent } from "@knowledge-base/env/log";
import { ADMIN_EMAIL, env, FORCE_SSO } from "@knowledge-base/env/server";
import { ORPCError, type } from "@orpc/server";
import { z } from "zod";

import { publicProcedure } from "../index";
import { createProcedureBudget } from "../lib/procedure-budget";
import {
  BOOTSTRAP_TOKEN_MAX_LENGTH,
  type ClaimBootstrapAdminResult,
  type ClaimSetupLinkResult,
  claimBootstrapAdmin,
  claimSetupLink,
} from "../lib/setup-admin";

/** Error code the web reset-password page treats as "this link is dead". */
const SETUP_LINK_INVALID = "SETUP_LINK_INVALID";

/** Error codes the browser `/$lang/setup` page maps to inline field messages. */
const BOOTSTRAP_TOKEN_INVALID = "BOOTSTRAP_TOKEN_INVALID";
const BOOTSTRAP_EMAIL_NOT_ALLOWED = "BOOTSTRAP_EMAIL_NOT_ALLOWED";
const BOOTSTRAP_EMAIL_TAKEN = "BOOTSTRAP_EMAIL_TAKEN";

/**
 * Error code for a setup link whose address already belongs to an account:
 * the web reset-password page renders a recovery card (sign in / reset that
 * account's password) instead of the dead "invalid link" card.
 */
const SETUP_EMAIL_TAKEN = "SETUP_EMAIL_TAKEN";

/**
 * Per-IP claim budget, charged before the token lookup and the password hash:
 * the hash is the expensive step, and one batched `/rpc` request can carry
 * many calls. Ten attempts per 15 minutes covers an owner fumbling the
 * password policy; fail-closed, like the issuing route's `setupLimiter`.
 */
const consumeClaimBudget = createProcedureBudget({
  keyPrefix: "rl:setup-claim",
  points: 10,
  durationSeconds: 15 * 60,
  failClosed: true,
  overBudgetMessage: (retryAfterSeconds) =>
    `Too many attempts. Try again in ${retryAfterSeconds}s.`,
  unavailableMessage: "Setup is temporarily unavailable. Please try again in a moment.",
  unavailableLog: "[setup] claim limiter unavailable, failing closed:",
});

/**
 * Per-IP budget for the boot-log `[bootstrap]` token claim (`/$lang/setup`).
 * Tighter than `rl:setup-claim`: 5 attempts per 15 minutes with a 15-minute
 * block, fail-closed, charged before any token lookup or password hashing.
 */
const consumeBootstrapBudget = createProcedureBudget({
  keyPrefix: "rl:setup-bootstrap",
  points: 5,
  durationSeconds: 15 * 60,
  blockDurationSeconds: 15 * 60,
  failClosed: true,
  overBudgetMessage: (retryAfterSeconds) =>
    `Too many attempts. Try again in ${retryAfterSeconds}s.`,
  unavailableMessage: "Setup is temporarily unavailable. Please try again in a moment.",
  unavailableLog: "[setup] bootstrap limiter unavailable, failing closed:",
});

type ClaimAuditOutcome =
  | ClaimSetupLinkResult["kind"]
  | "rate_limited"
  | "invalid_request"
  | "password_signin_disabled"
  | "error";

type BootstrapAuditOutcome =
  | ClaimBootstrapAdminResult["kind"]
  | "rate_limited"
  | "invalid_request"
  | "password_signin_disabled"
  | "error";

// Validated in the handler, after the 404 gate, the budget and the audit, so a
// malformed call is a 404 while SETUP_KEY is unset and an audited attempt
// otherwise. Better-Auth's length policy is enforced in claimSetupLink; this
// only bounds the request.
const claimInput = z.object({
  token: z.string().min(1).max(256),
  newPassword: z.string().max(1024),
});

const bootstrapInput = z.object({
  token: z.string().trim().min(1).max(BOOTSTRAP_TOKEN_MAX_LENGTH),
  name: z.string().trim().min(2).max(100),
  email: z.string().trim().toLowerCase().max(254).pipe(z.email()),
  password: z.string().max(1024),
  locale: z.string().trim().max(32).optional(),
});

/** One fixed record per attempt: never the token, the password or the address. */
function auditClaim(outcome: ClaimAuditOutcome, userId?: string) {
  logEvent("setup.first-admin-claim", { reason: outcome, ...(userId ? { userId } : {}) });
}

/** One fixed record per attempt: never the token, the password, the name, or the email. */
function auditBootstrap(outcome: BootstrapAuditOutcome, userId?: string) {
  logEvent("setup.bootstrap-first-admin", { reason: outcome, ...(userId ? { userId } : {}) });
}

export const setupRouter = {
  /**
   * Spend a SETUP_KEY setup link (printed by `pnpm deploy:generate-admin`):
   * create the first admin with its password. Public on purpose: the link's
   * token is the credential, exactly like a password-reset link, and it only
   * works while bootstrap is incomplete (lib/setup-admin.ts). Like the issuing
   * route, it does not exist while SETUP_KEY is unset, so removing the key
   * also kills any unspent link.
   */
  claimFirstAdmin: publicProcedure
    .input(type<z.input<typeof claimInput>>())
    .handler(async ({ input: rawInput, context }) => {
      if (!env.SETUP_KEY) throw new ORPCError("NOT_FOUND");
      try {
        await consumeClaimBudget(context.clientIp ?? "unknown");
      } catch (err) {
        auditClaim("rate_limited");
        throw err;
      }
      // Like the issuing route: under FORCE_SSO a password-only admin could
      // never sign in, so the link is refused and left unspent.
      if (FORCE_SSO) {
        auditClaim("password_signin_disabled");
        throw new ORPCError("CONFLICT", {
          message: "Password sign-in is disabled (FORCE_SSO), so this setup link cannot be used.",
        });
      }
      const parsed = claimInput.safeParse(rawInput);
      if (!parsed.success) {
        auditClaim("invalid_request");
        throw new ORPCError("BAD_REQUEST", { message: "Invalid input." });
      }

      let result: ClaimSetupLinkResult;
      try {
        result = await claimSetupLink(parsed.data);
      } catch (err) {
        auditClaim("error");
        throw err;
      }
      auditClaim(result.kind, result.kind === "claimed" ? result.userId : undefined);

      if (result.kind === "invalid_token") {
        throw new ORPCError(SETUP_LINK_INVALID, {
          status: 400,
          message: "This setup link has expired, was replaced, or was already used.",
        });
      }
      // The address already has an account, so the setup link can never be
      // spent: 409 with a fixed message (never the address itself), pointing
      // the operator at the recovery paths instead of the invalid-link loop.
      if (result.kind === "email_taken") {
        throw new ORPCError(SETUP_EMAIL_TAKEN, {
          status: 409,
          message:
            "An account with that email address already exists. Sign in instead, or reset its password.",
        });
      }
      if (result.kind !== "claimed") {
        throw new ORPCError("BAD_REQUEST", {
          message:
            result.kind === "password_too_short"
              ? "Password is too short."
              : "Password is too long.",
        });
      }
      return { success: true as const };
    }),

  /**
   * Spend the one-time boot-log `[bootstrap]` token from the browser
   * `/$lang/setup` page to create the first administrator without SMTP or a
   * CLI. Public on purpose: the 256-bit token printed to the server container
   * logs is the credential, verified in constant time before any password
   * hashing or state checks, and works only while bootstrap is incomplete
   * (`lib/setup-admin.ts`).
   */
  bootstrapFirstAdmin: publicProcedure
    .input(type<z.input<typeof bootstrapInput>>())
    .handler(async ({ input: rawInput, context }) => {
      try {
        await consumeBootstrapBudget(context.clientIp ?? "unknown");
      } catch (err) {
        auditBootstrap("rate_limited");
        throw err;
      }
      if (FORCE_SSO) {
        auditBootstrap("password_signin_disabled");
        throw new ORPCError("CONFLICT", {
          message:
            "Password sign-in is disabled (FORCE_SSO), so the browser setup token cannot be used.",
        });
      }
      const parsed = bootstrapInput.safeParse(rawInput);
      if (!parsed.success) {
        auditBootstrap("invalid_request");
        throw new ORPCError("BAD_REQUEST", { message: "Invalid input." });
      }

      let result: ClaimBootstrapAdminResult;
      try {
        result = await claimBootstrapAdmin({
          ...parsed.data,
          adminEmail: ADMIN_EMAIL,
        });
      } catch (err) {
        auditBootstrap("error");
        throw err;
      }
      auditBootstrap(result.kind, result.kind === "claimed" ? result.userId : undefined);

      if (result.kind === "invalid_token") {
        throw new ORPCError(BOOTSTRAP_TOKEN_INVALID, {
          status: 400,
          message: "This setup token is invalid, expired, or has already been used.",
        });
      }
      if (result.kind === "email_not_allowed") {
        throw new ORPCError(BOOTSTRAP_EMAIL_NOT_ALLOWED, {
          status: 403,
          message: "This server restricts the first administrator to the configured ADMIN_EMAIL.",
        });
      }
      if (result.kind === "email_taken") {
        throw new ORPCError(BOOTSTRAP_EMAIL_TAKEN, {
          status: 409,
          message: "An account with that email already exists. Choose a different email address.",
        });
      }
      if (result.kind !== "claimed") {
        throw new ORPCError("BAD_REQUEST", {
          message:
            result.kind === "password_too_short"
              ? "Password is too short."
              : "Password is too long.",
        });
      }
      return { success: true as const };
    }),
};
