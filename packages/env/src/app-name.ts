// ---------------------------------------------------------------------------
// Product name defaults. VITE_APP_NAME stays an optional
// per-deployment override; these are what a fresh install shows. Side-effect
// free and import-free, so the browser bundle, the Vite config (loaded by
// Node directly), the server and the mailer can all share them.
// ---------------------------------------------------------------------------

export const DEFAULT_APP_NAME = "KnowledgeBase";
/** Shown where the full name does not fit (phone header, PWA icon label). */
export const DEFAULT_APP_SHORT_NAME = "KB";
export const APP_NAME_MAX_LENGTH = 80;

/**
 * Normalize a raw `VITE_APP_NAME` value: trim outer whitespace and treat empty
 * or whitespace-only values as unset (`undefined`). Shared by the canonical
 * Zod schema (`vars/web.ts`) and non-Zod callers (`apps/web/vite.config.ts`).
 */
export function normalizeAppNameInput(raw: string | undefined): string | undefined {
  const trimmed = raw?.trim();
  return trimmed ? trimmed : undefined;
}

/** Normalize a configured display name, falling back to `DEFAULT_APP_NAME` when unset/blank. */
export function normalizeAppName(raw: string | undefined): string {
  return normalizeAppNameInput(raw) ?? DEFAULT_APP_NAME;
}

/** The short name: the default "KB" unless a deployment renamed the app. */
export function appShortName(appName: string): string {
  return appName === DEFAULT_APP_NAME ? DEFAULT_APP_SHORT_NAME : appName;
}
