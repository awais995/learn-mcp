import { env } from "cloudflare:workers";
import { z } from "zod";
import { forTenant } from "../db/client";
import { type TenantContext, tenantKey } from "../tenant";

// A company's settings: stored in its tenant database (migration 0010, under
// row-level security) and cached in Workers KV under tenantKey(ctx,
// "settings"), that is "org:<orgId>:settings", so one company's cache entry
// can never answer for another.

export const SettingsValues = z.object({
  currency: z
    .string()
    .regex(/^[A-Z]{3}$/, { error: "currency must be a three-letter ISO 4217 code in capitals, such as USD or PKR." })
    .describe("The three-letter ISO 4217 code the company reports in, such as USD or PKR. A label only: amounts are not converted."),
  fiscal_year_start_month: z.number().int().min(1).max(12).describe("The month the company's financial year starts, 1 (January) to 12 (December)."),
  sales_threshold: z
    .number()
    .min(0)
    .max(999_999_999_999.99)
    .multipleOf(0.01)
    .describe("An order total at or above which the company counts a sale as large, in its currency, with at most two decimals."),
});
export type SettingsValues = z.infer<typeof SettingsValues>;

export const CompanySettings = SettingsValues.extend({
  is_default: z.boolean().describe("True when no admin has set these yet and they are the server's defaults."),
  updated_at: z.string().nullable().describe("When an admin last changed them (ISO 8601, UTC); null for defaults."),
});
export type CompanySettings = z.infer<typeof CompanySettings>;

// What a company gets before an admin sets anything. Reported with
// is_default: true, never passed off as the company's own choice.
export const DEFAULT_SETTINGS: SettingsValues = { currency: "USD", fiscal_year_start_month: 1, sales_threshold: 0 };

// KV is eventually consistent: a delete can take up to about a minute to
// reach every Cloudflare location. The short TTL bounds how long any stale
// copy can live even then.
const CACHE_TTL_SECONDS = 300;

type Ctx = Pick<TenantContext, "orgId" | "userId" | "tier" | "database">;

export async function getSettings(ctx: Ctx): Promise<CompanySettings> {
  const key = tenantKey(ctx, "settings");
  // A cache entry that doesn't parse (an older shape, a bad write) is
  // treated as a miss, never trusted.
  const cached = CompanySettings.safeParse(await env.CACHE.get(key, "json"));
  if (cached.success) return cached.data;

  const settings = await forTenant(ctx, async (db) => {
    const { rows } = await db.query<{
      currency: string;
      fiscal_year_start_month: number;
      sales_threshold: string;
      updated_at: Date;
    }>(
      "SELECT currency, fiscal_year_start_month, sales_threshold, updated_at FROM company_settings WHERE org_id = $1",
      [ctx.orgId],
    );
    const row = rows[0];
    if (!row) return { ...DEFAULT_SETTINGS, is_default: true, updated_at: null };
    return {
      currency: row.currency,
      fiscal_year_start_month: row.fiscal_year_start_month,
      sales_threshold: Number(row.sales_threshold),
      is_default: false,
      updated_at: row.updated_at.toISOString(),
    };
  });
  await env.CACHE.put(key, JSON.stringify(settings), { expirationTtl: CACHE_TTL_SECONDS });
  return settings;
}

// Changes the fields given and keeps the rest. The current values are read
// from the database, not the cache, inside the same transaction and locked
// (FOR UPDATE), so two admins saving at once can't undo each other's fields.
// Then the cache is cleared, so the next read loads the new values.
export async function updateSettings(ctx: Ctx, changes: Partial<SettingsValues>): Promise<CompanySettings> {
  const saved = await forTenant(ctx, async (db) => {
    const { rows } = await db.query<{ currency: string; fiscal_year_start_month: number; sales_threshold: string }>(
      "SELECT currency, fiscal_year_start_month, sales_threshold FROM company_settings WHERE org_id = $1 FOR UPDATE",
      [ctx.orgId],
    );
    const current: SettingsValues = rows[0]
      ? { currency: rows[0].currency, fiscal_year_start_month: rows[0].fiscal_year_start_month, sales_threshold: Number(rows[0].sales_threshold) }
      : DEFAULT_SETTINGS;
    const next: SettingsValues = { ...current, ...definedOnly(changes) };
    const result = await db.query<{ updated_at: Date }>(
      `INSERT INTO company_settings (org_id, currency, fiscal_year_start_month, sales_threshold, updated_by)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (org_id) DO UPDATE SET
         currency = EXCLUDED.currency,
         fiscal_year_start_month = EXCLUDED.fiscal_year_start_month,
         sales_threshold = EXCLUDED.sales_threshold,
         updated_by = EXCLUDED.updated_by,
         updated_at = now()
       RETURNING updated_at`,
      [ctx.orgId, next.currency, next.fiscal_year_start_month, next.sales_threshold, ctx.userId],
    );
    return { ...next, is_default: false, updated_at: result.rows[0]!.updated_at.toISOString() };
  });
  await env.CACHE.delete(tenantKey(ctx, "settings"));
  return saved;
}

function definedOnly<T extends object>(value: T): Partial<T> {
  return Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined)) as Partial<T>;
}
