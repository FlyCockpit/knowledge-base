import { randomUUID } from "node:crypto";
import {
  recordTwoFactorGraceStartForPolicyActivation,
  withOutgoingTwoFactorMcpSettlement,
} from "@knowledge-base/auth/ban";
import { isAdminRole } from "@knowledge-base/auth/roles";
import { isForcedTwoFactorActivation } from "@knowledge-base/auth/two-factor-policy";
import prisma from "@knowledge-base/db";
import { ADMIN_EMAIL, env } from "@knowledge-base/env/server";
import { ORPCError } from "@orpc/server";
import { z } from "zod";

import { adminOr404Procedure, authenticatedProcedure, liveAdminOr404Procedure } from "../index";
import { prismaAssetQuery } from "../lib/kb/asset-authz";
import {
  INSTANCE_LIMITS,
  readInstanceLimits,
  writeInstanceLimits,
} from "../lib/kb/instance-limits";
import { SEARCH_ALL_DEFAULT_BASES, SEARCH_ALL_MAX_BASES } from "../lib/kb/protocol/common";
import { readSearchAllLimit, writeSearchAllLimit } from "../lib/kb/search-all";
import { FORCE_2FA_SETTING_KEYS } from "../lib/two-factor-policy";

// Leak-prevention boundary: only keys listed here are exposed to clients via getAll; future settings must be explicitly opted in.
const CLIENT_READABLE_SETTING_KEYS: readonly string[] = FORCE_2FA_SETTING_KEYS;
const writableSettingKeySchema = z.enum(FORCE_2FA_SETTING_KEYS);
/** Rows whose role merely contains "admin" (e.g. a custom role) are filtered by `isAdminRole`. */
const ADMIN_PROBE_ROWS = 20;

/** The knowledge_search_all "every base I can read" limit, as the admin settings page shows it. */
function searchAllLimitView(limit: number) {
  return { limit, default: SEARCH_ALL_DEFAULT_BASES, max: SEARCH_ALL_MAX_BASES };
}

/** Admin → Limits: each limit with its default and bounds. */
function instanceLimitsView(values: Awaited<ReturnType<typeof readInstanceLimits>>) {
  return {
    createsPerHour: { value: values.createsPerHour, ...bounds("createsPerHour") },
    rebuildsPerHourPerKb: { value: values.rebuildsPerHourPerKb, ...bounds("rebuildsPerHourPerKb") },
    ownedLiveKbs: { value: values.ownedLiveKbs, ...bounds("ownedLiveKbs") },
    childTokensPerApiKey: {
      value: values.childTokensPerApiKey,
      ...bounds("childTokensPerApiKey"),
    },
  };
}

function bounds(name: keyof typeof INSTANCE_LIMITS) {
  const spec = INSTANCE_LIMITS[name];
  return { default: spec.default, min: spec.min, max: spec.max };
}

const limitValue = (name: keyof typeof INSTANCE_LIMITS) =>
  z.number().int().min(INSTANCE_LIMITS[name].min).max(INSTANCE_LIMITS[name].max).optional();

export const settingsRouter = {
  getAll: authenticatedProcedure.handler(async () => {
    const settings = await prisma.appSetting.findMany({
      where: { key: { in: [...CLIENT_READABLE_SETTING_KEYS] } },
      // pagination:audited — bounded by the compile-time settings key list
      take: CLIENT_READABLE_SETTING_KEYS.length,
      select: { key: true, value: true },
    });
    return Object.fromEntries(settings.map((s) => [s.key, s.value]));
  }),

  /**
   * Returns admin-setup status so the client can render a prominent warning
   * banner when ADMIN_EMAIL is unset and no administrator exists yet. Without
   * ADMIN_EMAIL, a non-production instance makes its first account the admin,
   * so `adminExists` tells "nobody can administer this" apart from "the first
   * account became admin". Authenticated so the banner only shows to logged-in
   * users; it discloses one boolean, never who the admin is.
   */
  adminSetupStatus: authenticatedProcedure.handler(async () => {
    const adminEmailsEmpty = ADMIN_EMAIL === undefined;
    if (!adminEmailsEmpty) return { adminEmailsEmpty, adminExists: true };
    const candidates = await prisma.user.findMany({
      where: {
        role: { contains: "admin", mode: "insensitive" },
        OR: [{ banned: null }, { banned: false }],
      },
      // pagination:audited — an existence probe; a few rows settle it
      take: ADMIN_PROBE_ROWS,
      select: { role: true },
    });
    return { adminEmailsEmpty, adminExists: candidates.some((user) => isAdminRole(user.role)) };
  }),

  /**
   * Whether SETUP_KEY is still set, so admins see a reminder to remove it once
   * the first admin exists (apps/server/src/setup-routes.ts). Admin-only: to
   * anyone else it would only advertise an open bootstrap route.
   */
  setupKeyStatus: adminOr404Procedure.handler(() => ({ setupKeySet: env.SETUP_KEY !== undefined })),

  myNotificationPreferences: authenticatedProcedure.handler(async ({ context }) => {
    const user = await prisma.user.findUnique({
      where: { id: context.session.user.id },
      select: { operationalAlerts: true },
    });
    return {
      operationalAlerts: user?.operationalAlerts ?? true,
    };
  }),

  updateMyNotificationPreferences: authenticatedProcedure
    .input(
      z.object({
        operationalAlerts: z.boolean(),
      }),
    )
    .handler(async ({ input, context }) => {
      await prisma.user.update({
        where: { id: context.session.user.id },
        data: { operationalAlerts: input.operationalAlerts },
      });
      return { success: true };
    }),

  /** Instance-admin only (404 otherwise); not client-readable through getAll. */
  kbSearchAllLimit: liveAdminOr404Procedure.handler(async ({ context }) =>
    searchAllLimitView(await readSearchAllLimit(prismaAssetQuery(context.authorityTx))),
  ),

  setKbSearchAllLimit: liveAdminOr404Procedure
    .input(z.strictObject({ limit: z.number().int().min(1).max(SEARCH_ALL_MAX_BASES) }))
    .handler(async ({ input, context }) =>
      searchAllLimitView(
        await writeSearchAllLimit(prismaAssetQuery(context.authorityTx), input.limit),
      ),
    ),

  /** Instance-admin only (404 otherwise). */
  instanceLimits: liveAdminOr404Procedure.handler(async ({ context }) =>
    instanceLimitsView(await readInstanceLimits(prismaAssetQuery(context.authorityTx))),
  ),

  /** Validated (never clamped) and audited per changed limit. */
  setInstanceLimits: liveAdminOr404Procedure
    .input(
      z
        .strictObject({
          createsPerHour: limitValue("createsPerHour"),
          rebuildsPerHourPerKb: limitValue("rebuildsPerHourPerKb"),
          ownedLiveKbs: limitValue("ownedLiveKbs"),
          childTokensPerApiKey: limitValue("childTokensPerApiKey"),
        })
        .refine((patch) => Object.values(patch).some((value) => value !== undefined)),
    )
    .handler(async ({ input, context }) =>
      instanceLimitsView(
        await writeInstanceLimits(
          prismaAssetQuery(context.authorityTx),
          { userId: context.session.user.id, opId: randomUUID() },
          input,
        ),
      ),
    ),

  update: liveAdminOr404Procedure
    .input(
      z.object({
        key: writableSettingKeySchema,
        value: z.enum(["true", "false"]),
      }),
    )
    .handler(async ({ input, context }) => {
      // Strict by design: an admin must secure their own account before
      // requiring 2FA for either public users or internal/admin users.
      if (input.value === "true") {
        if (!context.liveAdmin.twoFactorEnabled) {
          throw new ORPCError("FORBIDDEN", {
            message: "You must enable 2FA for your own account before requiring it for others",
          });
        }
      }

      const tx = context.authorityTx;
      const exec = (sql: string, params: unknown[]) => tx.$executeRawUnsafe(sql, ...params);
      await withOutgoingTwoFactorMcpSettlement(exec, null, async () => {
        const before = await tx.appSetting.findUnique({
          where: { key: input.key },
          select: { value: true },
        });
        const written = await tx.appSetting.upsert({
          where: { key: input.key },
          update: { value: input.value },
          create: { key: input.key, value: input.value },
        });
        // Turning the policy on (or widening it to this population)
        // starts the enrollment grace now for everyone it newly covers.
        if (isForcedTwoFactorActivation(input.key, before?.value, input.value)) {
          await recordTwoFactorGraceStartForPolicyActivation(exec, input.key);
        }
        return written;
      });

      return { success: true };
    }),
};
