/**
 * How a visitor gets an account on this server, read from the public
 * `appConfig` (packages/api/src/routers/index.ts). The landing page, sign-in
 * and `/signup` all branch on this one value so they always tell the same
 * story. docs/ui.md § Sign-up modes.
 *
 * - `open`: anyone can create an account (`SIGNUP_ENABLED=true`).
 * - `bootstrap`: sign-up is closed, SMTP is enabled, and no administrator
 *   exists yet, so the first account (in production only `ADMIN_EMAIL`) can
 *   still be created via email-verified `/signup` (`isAdminBootstrapSignupEnabled`,
 *   packages/auth/src/bootstrap.ts). The flag clears once that account exists;
 *   the copy for this mode still tells everyone else the server is invite-only.
 * - `setup`: no administrator exists yet and the server is ready for the
 *   browser `/$lang/setup` flow using the one-time `[bootstrap]` log token
 *   (no SMTP or CLI required).
 * - `closed`: invite-only; an administrator creates accounts.
 * - `sso`: `FORCE_SSO`; the identity provider is the only way in, and the SSO
 *   sign-in page keeps its own copy.
 */
type BootstrapSetupState = "available" | "expired" | null;
export type SignupMode = "open" | "bootstrap" | "setup" | "closed" | "sso";

type SignupConfig = {
  forceSso?: boolean;
  signupEnabled?: boolean;
  adminBootstrapSignupEnabled?: boolean;
  bootstrapSetupState?: BootstrapSetupState;
  emailEnabled?: boolean;
};

export function signupMode(config: SignupConfig): SignupMode {
  if (config.forceSso === true) return "sso";
  if (config.signupEnabled === true && config.emailEnabled === true) return "open";
  if (config.adminBootstrapSignupEnabled === true && config.emailEnabled === true) {
    return "bootstrap";
  }
  if (config.bootstrapSetupState === "available" || config.bootstrapSetupState === "expired") {
    return "setup";
  }
  if (config.signupEnabled === true) return "open";
  if (config.adminBootstrapSignupEnabled === true) return "bootstrap";
  return "closed";
}
