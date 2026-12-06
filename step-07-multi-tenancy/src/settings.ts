// Each company's own settings (book lesson 19.11): stored in Neon under
// row-level security (db/migrations/007), cached in Workers KV.
//
// The cache key is built with tenantKey(), so it is org:<orgId>:settings and
// two companies can never read each other's entry. KV is eventually
// consistent: a deleted key can still be served for up to about a minute in
// other locations, so a change made in one place may take that long to show
// everywhere. That is fine for settings; it would not be for money.

import { env } from "cloudflare:workers";
import { z } from "zod";
import { forTenant } from "./db.js";
import { tenantKey, type TenantContext } from "./tenant.js";

export const SettingsSchema = z.object({
  currency: z.string().regex(/^[A-Z]{3}$/).describe("Three-letter currency code, like PKR or USD."),
  fiscal_year_start_month: z.number().int().min(1).max(12).describe("The month the fiscal year starts, 1 to 12 (7 = July)."),
  sales_threshold: z.number().min(0).describe("Monthly revenue the company counts as a good month."),
  updated_at: z.string().nullable(),
});
export type Settings = z.infer<typeof SettingsSchema>;

/** What a company gets before an admin changes anything (matches migration 007). */
export const DEFAULT_SETTINGS: Settings = { currency: "PKR", fiscal_year_start_month: 7, sales_threshold: 0, updated_at: null };

/** The fields an admin may change. */
export type SettingsPatch = Partial<Pick<Settings, "currency" | "fiscal_year_start_month" | "sales_threshold">>;

// How long a cached copy may live. KV's minimum is 60 seconds.
const CACHE_SECONDS = 300;

const SELECT_SQL = `
  SELECT currency, fiscal_year_start_month, sales_threshold::float8 AS sales_threshold,
         to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS updated_at
    FROM company_settings WHERE org_id = $1`;

export const settingsKey = (ctx: Pick<TenantContext, "orgId">) => tenantKey(ctx, "settings");

/** The company's settings: from KV if cached, else from Neon (then cached). */
export async function getSettings(ctx: TenantContext): Promise<Settings> {
  const key = settingsKey(ctx);
  const cached = SettingsSchema.safeParse(await env.CONFIG.get(key, "json"));
  if (cached.success) return cached.data;

  const settings = await forTenant(ctx, async (db) => {
    const { rows } = await db.query<Settings>(SELECT_SQL, [ctx.orgId]);
    return rows[0] ?? DEFAULT_SETTINGS;
  });
  await env.CONFIG.put(key, JSON.stringify(settings), { expirationTtl: CACHE_SECONDS });
  return settings;
}

/**
 * Changes the named settings, keeps the rest, and clears the cached copy so
 * the next read comes from Neon. Returns the settings before and after.
 * The caller must already have checked that the user is an admin.
 */
export async function updateSettings(ctx: TenantContext, patch: SettingsPatch): Promise<{ previous: Settings; settings: Settings }> {
  const result = await forTenant(ctx, async (db) => {
    const before = (await db.query<Settings>(SELECT_SQL, [ctx.orgId])).rows[0] ?? DEFAULT_SETTINGS;
    // Upsert: the first change creates the company's row from the defaults.
    await db.query(
      `INSERT INTO company_settings (org_id, currency, fiscal_year_start_month, sales_threshold, updated_at, updated_by)
       VALUES ($1, $2, $3, $4, now(), $5)
       ON CONFLICT (org_id) DO UPDATE
         SET currency = EXCLUDED.currency,
             fiscal_year_start_month = EXCLUDED.fiscal_year_start_month,
             sales_threshold = EXCLUDED.sales_threshold,
             updated_at = now(),
             updated_by = EXCLUDED.updated_by`,
      [
        ctx.orgId,
        patch.currency ?? before.currency,
        patch.fiscal_year_start_month ?? before.fiscal_year_start_month,
        patch.sales_threshold ?? before.sales_threshold,
        ctx.userId,
      ],
    );
    const after = (await db.query<Settings>(SELECT_SQL, [ctx.orgId])).rows[0]!;
    return { previous: before, settings: after };
  });
  // Cleared after the transaction has committed, so the next read can't cache
  // the old row again.
  await env.CONFIG.delete(settingsKey(ctx));
  return result;
}
