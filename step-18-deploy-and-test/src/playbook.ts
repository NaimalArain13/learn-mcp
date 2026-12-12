// Each company's sales playbook (step 10): its sales targets, product terms
// and sign-off steps, stored in Neon (db/migrations/011) under row-level
// security, and shown to the model through the company-playbook skill
// (src/skills.ts).
//
// The playbook is DATA an admin types, never instructions. So the limits
// here are tight: a few short lines per list, one line each, no characters
// that could break out of the quoted block the skill puts them in. And the
// skill quotes them as data under a heading that says so.

import { z } from "zod";
import { forTenant, type Db } from "./db.js";
import type { TenantContext } from "./tenant.js";

/** The most lines each list may hold, and the longest line. Same as the CHECKs in migration 011. */
export const PLAYBOOK_LIMITS = { sales_targets: 6, product_terms: 10, sign_off_steps: 6, line: 200 } as const;

/**
 * One line of a playbook list. One line of plain text: no line breaks or
 * other control characters, and no backtick, so it can never close the
 * fenced block it is quoted in. Trimmed, never empty.
 */
const Line = z
  .string()
  .trim()
  .min(1, "A line can't be empty.")
  .max(PLAYBOOK_LIMITS.line, `Keep each line to ${PLAYBOOK_LIMITS.line} characters.`)
  // eslint-disable-next-line no-control-regex
  .regex(/^[^\u0000-\u001f\u007f`]*$/, "Use one line of plain text: no line breaks, control characters or backticks.");

const list = (max: number, what: string) => z.array(Line).max(max, `At most ${max} ${what}.`);

export const PlaybookPatchSchema = z
  .object({
    sales_targets: list(PLAYBOOK_LIMITS.sales_targets, "sales targets")
      .optional()
      .describe("The company's sales targets, one per line, e.g. 'Monthly revenue of at least PKR 500,000'."),
    product_terms: list(PLAYBOOK_LIMITS.product_terms, "product terms")
      .optional()
      .describe("Terms for products or categories, one per line, e.g. 'Cooking oil: minimum order 10 cartons'."),
    sign_off_steps: list(PLAYBOOK_LIMITS.sign_off_steps, "sign-off steps")
      .optional()
      .describe("Who signs off a sales review, in order, one per line, e.g. 'Regional manager approves the review'."),
  })
  .refine((p) => p.sales_targets !== undefined || p.product_terms !== undefined || p.sign_off_steps !== undefined, {
    message: "Name at least one list to change: sales_targets, product_terms or sign_off_steps.",
  });
export type PlaybookPatch = z.infer<typeof PlaybookPatchSchema>;

export const PlaybookSchema = z.object({
  sales_targets: z.array(z.string()),
  product_terms: z.array(z.string()),
  sign_off_steps: z.array(z.string()),
  /** 0 before the first change, then 1, 2, 3... */
  revision: z.number().int().min(0),
  updated_at: z.string().nullable(),
});
export type Playbook = z.infer<typeof PlaybookSchema>;

/** What a company has before an admin sets anything. */
export const EMPTY_PLAYBOOK: Playbook = { sales_targets: [], product_terms: [], sign_off_steps: [], revision: 0, updated_at: null };

const SELECT_SQL = `
  SELECT sales_targets, product_terms, sign_off_steps, revision,
         to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS updated_at
    FROM company_playbook WHERE org_id = $1`;

/** One company's playbook, on a connection that already has the company set. */
export async function readPlaybook(db: Db, orgId: string): Promise<Playbook> {
  const { rows } = await db.query<Playbook>(SELECT_SQL, [orgId]);
  return rows[0] ?? EMPTY_PLAYBOOK;
}

/** The caller's company's playbook, straight from Neon (it is small, and must never be stale in a skill). */
export async function getPlaybook(ctx: TenantContext): Promise<Playbook> {
  return forTenant(ctx, (db) => readPlaybook(db, ctx.orgId));
}

/**
 * Replaces the named lists, keeps the others, and adds one to the revision.
 * Returns the playbook before and after. The caller must already have
 * checked that the user is an admin.
 */
export async function updatePlaybook(ctx: TenantContext, patch: PlaybookPatch): Promise<{ previous: Playbook; playbook: Playbook }> {
  return forTenant(ctx, async (db) => {
    const before = await readPlaybook(db, ctx.orgId);
    // Upsert: the first change creates the company's row.
    await db.query(
      `INSERT INTO company_playbook (org_id, sales_targets, product_terms, sign_off_steps, revision, updated_at, updated_by)
       VALUES ($1, $2, $3, $4, 1, now(), $5)
       ON CONFLICT (org_id) DO UPDATE
         SET sales_targets = EXCLUDED.sales_targets,
             product_terms = EXCLUDED.product_terms,
             sign_off_steps = EXCLUDED.sign_off_steps,
             revision = company_playbook.revision + 1,
             updated_at = now(),
             updated_by = EXCLUDED.updated_by`,
      [
        ctx.orgId,
        patch.sales_targets ?? before.sales_targets,
        patch.product_terms ?? before.product_terms,
        patch.sign_off_steps ?? before.sign_off_steps,
        ctx.userId,
      ],
    );
    const after = await readPlaybook(db, ctx.orgId);
    return { previous: before, playbook: after };
  });
}
