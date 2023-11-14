import { z } from "zod";
import { APP_NAME_MAX_LENGTH, normalizeAppNameInput } from "../app-name.js";
import { originUrl } from "../url.js";

// ---------------------------------------------------------------------------
// Build-time client variable DECLARATIONS. See ./shared.ts for why these live
// in a side-effect-free module of their own.
//
// PUBLIC: every one of these is inlined into the browser bundle. Never a secret.
// ---------------------------------------------------------------------------

export const webVars = {
  VITE_APP_NAME: z.preprocess(
    (value) => (typeof value === "string" ? normalizeAppNameInput(value) : value),
    z.string().min(1).max(APP_NAME_MAX_LENGTH).optional(),
  ),
  VITE_SERVER_URL: originUrl("VITE_SERVER_URL").optional(),
  VITE_DEV_PORT: z.coerce.number().int().min(1).max(65_535).optional(),
  VITE_DEV_SERVER_URL: originUrl("VITE_DEV_SERVER_URL").optional(),
  VITE_DEVTOOLS: z
    .union([z.literal("1"), z.literal("")])
    .transform((value) => (value === "1" ? "1" : undefined))
    .optional(),
};
