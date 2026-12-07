import { isAdminBootstrapSignupEnabled, isBootstrapComplete } from "@knowledge-base/auth/bootstrap";
import prisma from "@knowledge-base/db";
import {
  ADMIN_EMAIL,
  env,
  FORCE_SSO,
  SIGNUP_ENABLED,
  SSO_ENABLED,
} from "@knowledge-base/env/server";
import { isEmailConfigured } from "@knowledge-base/mailer";
import type { RouterClient } from "@orpc/server";
import { publicProcedure } from "../index";
import { hasActiveBootstrapToken } from "../lib/setup-admin";
import { apiKeysRouter } from "./api-keys";
import { authRouter } from "./auth";
import { cliCredentialsRouter } from "./cli-credentials";
import { documentsRouter } from "./documents";
import { embeddingProvidersRouter } from "./embedding-providers";
import { kbAssetsRouter } from "./kb-assets";
import { kbExportsRouter } from "./kb-exports";
import { kbIndexRouter } from "./kb-index";
import { kbMirrorRouter } from "./kb-mirror";
import { kbModelRouter } from "./kb-model";
import { kbPinsRouter } from "./kb-pins";
import { kbSealedRouter } from "./kb-sealed";
import { kbUploadsRouter } from "./kb-uploads";
import { kbsRouter } from "./kbs";
import { mcpConsentRouter } from "./mcp-consent";
import { mcpGrantsRouter } from "./mcp-grants";
import { mcpTokensRouter } from "./mcp-tokens";
import { oauthClientsRouter } from "./oauth-clients";
import { pullRequestsRouter } from "./pull-requests";
import { pushRouter } from "./push";
import { queueRouter } from "./queue";
import { searchRouter } from "./search";
import { settingsRouter } from "./settings";
import { setupRouter } from "./setup";
import { usersRouter } from "./users";

export const appRouter = {
  cliCredentials: cliCredentialsRouter,
  kbIndex: kbIndexRouter,
  kbSealed: kbSealedRouter,
  kbMirror: kbMirrorRouter,
  kbModel: kbModelRouter,
  health: {
    // No RPC readiness probe: a DB-touching `ready` procedure would be an
    // anonymous datastore-drain vector bounded only by the generic /rpc
    // limiter. Readiness is the HTTP /ready route, which has its own
    // readyLimiter bucket (apps/server/src/rate-limit.ts).
    check: publicProcedure.handler(() => {
      return "OK";
    }),
  },
  appConfig: publicProcedure.handler(async () => {
    const emailEnabled = isEmailConfigured();
    const bootstrapComplete = await isBootstrapComplete(prisma);
    const bootstrapSetupState: "available" | "expired" | null =
      FORCE_SSO || bootstrapComplete
        ? null
        : (await hasActiveBootstrapToken())
          ? "available"
          : "expired";
    return {
      ssoEnabled: SSO_ENABLED,
      forceSso: FORCE_SSO,
      ssoProviderName: env.SSO_PROVIDER_NAME,
      signupEnabled: SIGNUP_ENABLED,
      // Email/password `/signup` bootstrap requires SMTP so verification mail
      // can be delivered; without SMTP, the boot-log `[bootstrap]` flow at
      // `/$lang/setup` handles first-admin creation instead.
      adminBootstrapSignupEnabled:
        !FORCE_SSO &&
        emailEnabled &&
        isAdminBootstrapSignupEnabled({
          signupEnabled: SIGNUP_ENABLED,
          bootstrapComplete,
          nodeEnv: env.NODE_ENV,
          adminEmail: ADMIN_EMAIL,
        }),
      // One-time `[bootstrap]` boot-log token setup state (`/$lang/setup`).
      // Non-null only while bootstrap is incomplete and FORCE_SSO is off.
      bootstrapSetupState,
      // Only surfaced while bootstrap setup is open, so an established server
      // never reveals whether ADMIN_EMAIL is configured.
      bootstrapRequiresAdminEmail: bootstrapSetupState !== null && Boolean(ADMIN_EMAIL),
      // Gates the login challenge's "email me a code" affordance. The delivery
      // unreliability of Better-Auth's send-otp endpoint (it swallows SMTP
      // failures) is handled separately by the `auth.verifyEmailTransport`
      // preflight; this flag only reflects whether email is configured at all.
      emailEnabled,
    };
  }),
  auth: authRouter,
  settings: settingsRouter,
  // First-admin bootstrap (`SETUP_KEY` link and boot-log `[bootstrap]` token) — lib/setup-admin.ts.
  setup: setupRouter,
  push: pushRouter,
  queue: queueRouter,
  users: usersRouter,
  oauthClients: oauthClientsRouter,
  kbs: kbsRouter,
  kbPins: kbPinsRouter,
  documents: documentsRouter,
  pullRequests: pullRequestsRouter,
  kbUploads: kbUploadsRouter,
  kbAssets: kbAssetsRouter,
  kbExports: kbExportsRouter,
  embeddingProviders: embeddingProvidersRouter,
  search: searchRouter,
  mcpTokens: mcpTokensRouter,
  apiKeys: apiKeysRouter,
  mcpGrants: mcpGrantsRouter,
  mcpConsent: mcpConsentRouter,
};
export type AppRouter = typeof appRouter;
export type AppRouterClient = RouterClient<typeof appRouter>;
