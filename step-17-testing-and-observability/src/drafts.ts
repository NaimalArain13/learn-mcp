// Draft orders (step 11): the Neon side and the shapes the tools return.
//
// The draft itself lives in the user's UserState Durable Object
// (src/user-state.ts). Before anything goes into it, add_to_draft checks the
// customer and products here, against the company's own rows in Neon, so a
// mistake shows up on the message that made it, not only at submit time.
// Same rules as src/orders.ts: fixed, parameterized queries, each filtered
// by org_id = $1 and run inside forTenant's transaction.

import { z } from "zod";
import type { Db } from "./db.js";
import { FIND_CUSTOMER_SQL, SOME_PRODUCT_NAMES_SQL } from "./orders.js";
import type { Draft, DraftChange } from "./user-state.js";

/** The exact products asked for, with their current list price. */
export const FIND_DRAFT_PRODUCTS_SQL = `
  SELECT name, list_price::float8 AS list_price
    FROM products
   WHERE org_id = $1 AND lower(name) = ANY ($2::text[])`;

export interface DraftInput {
  customer?: string;
  items?: { product: string; quantity: number }[];
}

/**
 * Turns what the model sent into a change for the draft: the customer and
 * products as the catalog spells them, with list prices. A customer or
 * product that isn't in the company gets the same words whether it doesn't
 * exist at all or belongs to another company (book lesson 19.10).
 */
export async function resolveDraftChange(db: Db, orgId: string, input: DraftInput): Promise<{ ok: true; change: DraftChange } | { ok: false; message: string }> {
  const change: DraftChange = {};

  if (input.customer !== undefined) {
    const { rows } = await db.query<{ name: string; email: string }>(FIND_CUSTOMER_SQL, [orgId, input.customer.trim()]);
    if (rows.length === 0) {
      return { ok: false, message: `No customer "${input.customer}" in your company. Use the customer's exact email or exact name, as list_orders or get_order shows it. Nothing was added to the draft.` };
    }
    if (rows.length > 1) {
      return { ok: false, message: `More than one customer is called "${input.customer}". Use the customer's email instead. Nothing was added to the draft.` };
    }
    change.customer = { name: rows[0]!.name, email: rows[0]!.email };
  }

  if (input.items !== undefined) {
    const wanted = input.items.map((i) => i.product.trim().toLowerCase());
    const { rows } = await db.query<{ name: string; list_price: number }>(FIND_DRAFT_PRODUCTS_SQL, [orgId, wanted]);
    const byName = new Map(rows.map((p) => [p.name.toLowerCase(), p]));
    const unknown = input.items.filter((i) => !byName.has(i.product.trim().toLowerCase())).map((i) => i.product);
    if (unknown.length > 0) {
      const some = await db.query<{ name: string }>(SOME_PRODUCT_NAMES_SQL, [orgId]);
      return {
        ok: false,
        message:
          `No product called ${unknown.map((u) => `"${u}"`).join(", ")} in your company. Nothing was added to the draft. ` +
          `Use exact product names, for example: ${some.rows.map((r) => r.name).join(", ")}.`,
      };
    }
    change.lines = input.items.map((i) => {
      const p = byName.get(i.product.trim().toLowerCase())!;
      return { product: p.name, quantity: i.quantity, list_price: p.list_price };
    });
  }
  return { ok: true, change };
}

// ---------------------------------------------------------------------------
// What the draft tools return

export const DraftSchema = z.object({
  draft_id: z.string(),
  customer: z.object({ name: z.string(), email: z.string() }).nullable(),
  lines: z.array(z.object({ product: z.string(), quantity: z.number(), list_price: z.number() })),
  created_at: z.string(),
  updated_at: z.string(),
});

/** The draft's value at the prices stored when each line was added. */
export function estimatedTotal(draft: Draft): number {
  return Math.round(draft.lines.reduce((sum, l) => sum + l.quantity * l.list_price, 0) * 100) / 100;
}

/** The draft as plain text, for the tool result the model reads. */
export function draftAsText(draft: Draft | null): string {
  if (!draft || (draft.lines.length === 0 && !draft.customer)) {
    return "Your draft order is empty. Use add_to_draft to choose a customer and add products.";
  }
  const customer = draft.customer ? `${draft.customer.name} <${draft.customer.email}>` : "not chosen yet (add_to_draft with customer)";
  const lines = draft.lines.length
    ? draft.lines.map((l) => `- ${l.product}: ${l.quantity} x ${l.list_price.toFixed(2)} = ${(l.quantity * l.list_price).toFixed(2)}`).join("\n")
    : "- no products yet";
  return [
    `Draft order (started ${draft.created_at}, last changed ${draft.updated_at}):`,
    `Customer: ${customer}`,
    lines,
    `Estimated total: ${estimatedTotal(draft).toFixed(2)} (submit_draft prices each line at its list price when it is submitted).`,
    "A draft nobody changes for 24 hours is cleared automatically.",
  ].join("\n");
}
