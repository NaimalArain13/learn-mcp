// The SQL behind the production tools: list_orders, get_order,
// get_sales_summary and create_order.
//
// Same rules as src/sales.ts: every query is fixed and parameterized, and
// every query that touches business rows filters on org_id = $1, the company
// from the verified token. Row-level security (migration 006) enforces the
// same thing a second time, inside Postgres. Each function receives a Db that
// forTenant() has already put in a transaction for that company.

import { z } from "zod";
import type { Db } from "./db.js";
import { answerQuestion, type Period, type Row } from "./sales.js";
import { recordOrderEvents, type WrittenEvents } from "./events.js";

const LINE_TOTAL = "i.quantity * i.unit_price";
const IN_PERIOD = "($2::date IS NULL OR o.ordered_on >= $2::date) AND ($3::date IS NULL OR o.ordered_on <= $3::date)";

/** Text the user typed, made safe to use inside ILIKE '%...%'. */
function likePattern(text: string): string {
  return `%${text.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
}

// ---------------------------------------------------------------------------
// list_orders: filters and cursor pagination

export interface OrderFilters extends Period {
  /** Part of a customer's name or email. */
  customer: string | null;
  /** Part of a product's name: orders with at least one such line. */
  product: string | null;
}

/**
 * Where the next page starts. Orders come newest first, ordered by
 * (ordered_on, order_id), so "the next page" means "older than the last order
 * on this page". The cursor holds only that position, never a company: the
 * company always comes from the token.
 */
const CursorSchema = z.object({ d: z.iso.date(), id: z.string().regex(/^\d{1,18}$/) });
type Cursor = z.infer<typeof CursorSchema>;

export function encodeCursor(cursor: Cursor): string {
  return btoa(JSON.stringify(cursor)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** Returns null for anything that isn't a cursor this server made. */
export function decodeCursor(text: string): Cursor | null {
  try {
    const json = atob(text.replace(/-/g, "+").replace(/_/g, "/"));
    const parsed = CursorSchema.safeParse(JSON.parse(json));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

export const OrderSummarySchema = z.object({
  order_ref: z.string(),
  date: z.string(),
  customer: z.string(),
  lines: z.number(),
  total: z.number(),
});
export type OrderSummary = z.infer<typeof OrderSummarySchema>;

/** $1 company, $2 from, $3 to, $4 customer, $5 product. Shared by the page and the totals. */
const ORDER_FILTERS = `
  o.org_id = $1 AND ${IN_PERIOD}
  AND ($4::text IS NULL OR cu.name ILIKE $4 OR cu.email ILIKE $4)
  AND ($5::text IS NULL OR EXISTS (
        SELECT 1
          FROM order_items pi
          JOIN products p ON p.org_id = pi.org_id AND p.product_id = pi.product_id
         WHERE pi.org_id = o.org_id AND pi.order_id = o.order_id AND p.name ILIKE $5))`;

export const LIST_ORDERS_SQL = `
  SELECT o.order_id::text AS order_id, o.order_ref, o.ordered_on::text AS date, cu.name AS customer,
         count(*)::int AS lines,
         round(sum(${LINE_TOTAL}), 2)::float8 AS total
    FROM orders o
    JOIN customers cu  ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id
    JOIN order_items i ON i.org_id = o.org_id AND i.order_id = o.order_id
   WHERE ${ORDER_FILTERS}
     AND ($6::date IS NULL OR (o.ordered_on, o.order_id) < ($6::date, $7::bigint))
   GROUP BY o.order_id, o.order_ref, o.ordered_on, cu.name
   ORDER BY o.ordered_on DESC, o.order_id DESC
   LIMIT $8`;

export const MATCHING_ORDERS_SQL = `
  SELECT count(DISTINCT o.order_id)::int AS orders,
         coalesce(round(sum(${LINE_TOTAL}), 2), 0)::float8 AS revenue
    FROM orders o
    JOIN customers cu  ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id
    JOIN order_items i ON i.org_id = o.org_id AND i.order_id = o.order_id
   WHERE ${ORDER_FILTERS}`;

export interface OrderPage {
  orders: OrderSummary[];
  /** Pass back as `cursor` to get the next page; null on the last page. */
  next_cursor: string | null;
  /** Totals for everything that matches the filters (first page only, to save a query). */
  matching: { orders: number; revenue: number } | null;
}

export async function listOrders(db: Db, orgId: string, filters: OrderFilters, cursor: Cursor | null, limit: number): Promise<OrderPage> {
  const filterParams = [
    orgId,
    filters.from,
    filters.to,
    filters.customer ? likePattern(filters.customer) : null,
    filters.product ? likePattern(filters.product) : null,
  ];
  // Ask for one extra row: if it comes back, there is another page.
  const { rows } = await db.query<OrderSummary & { order_id: string }>(LIST_ORDERS_SQL, [
    ...filterParams,
    cursor?.d ?? null,
    cursor?.id ?? null,
    limit + 1,
  ]);
  const page = rows.slice(0, limit);
  const last = page.at(-1);
  const next_cursor = rows.length > limit && last ? encodeCursor({ d: last.date, id: last.order_id }) : null;

  let matching: OrderPage["matching"] = null;
  if (!cursor) {
    const totals = await db.query<{ orders: number; revenue: number }>(MATCHING_ORDERS_SQL, filterParams);
    matching = totals.rows[0] ?? { orders: 0, revenue: 0 };
  }
  // order_id is internal (the cursor uses it); people and models use order_ref.
  return { orders: page.map(({ order_id: _id, ...order }) => order), next_cursor, matching };
}

// ---------------------------------------------------------------------------
// get_order

export const OrderDetailSchema = z.object({
  order_ref: z.string(),
  date: z.string(),
  customer: z.string(),
  customer_email: z.string(),
  city: z.string(),
  lines: z.array(z.object({ product: z.string(), quantity: z.number(), unit_price: z.number(), line_total: z.number() })),
  total: z.number(),
});
export type OrderDetail = z.infer<typeof OrderDetailSchema>;

export const GET_ORDER_SQL = `
  SELECT o.order_ref, o.ordered_on::text AS date, cu.name AS customer, cu.email AS customer_email, cu.city,
         p.name AS product, i.quantity, i.unit_price::float8 AS unit_price,
         round(${LINE_TOTAL}, 2)::float8 AS line_total
    FROM orders o
    JOIN customers cu  ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id
    JOIN order_items i ON i.org_id = o.org_id AND i.order_id = o.order_id
    JOIN products p    ON p.org_id = i.org_id AND p.product_id = i.product_id
   WHERE o.org_id = $1 AND o.order_ref = $2
   ORDER BY p.name`;

/**
 * One order with its lines, or null. Null means "not in your company":
 * the caller can't tell a missing order from another company's, and the tool
 * gives the same message for both (book lesson 19.10).
 */
export async function getOrder(db: Db, orgId: string, orderRef: string): Promise<OrderDetail | null> {
  const { rows } = await db.query<{
    order_ref: string; date: string; customer: string; customer_email: string; city: string;
    product: string; quantity: number; unit_price: number; line_total: number;
  }>(GET_ORDER_SQL, [orgId, orderRef]);
  const first = rows[0];
  if (!first) return null;
  const lines = rows.map(({ product, quantity, unit_price, line_total }) => ({ product, quantity, unit_price, line_total }));
  const total = Math.round(lines.reduce((sum, l) => sum + l.line_total, 0) * 100) / 100;
  const { order_ref, date, customer, customer_email, city } = first;
  return { order_ref, date, customer, customer_email, city, lines, total };
}

// ---------------------------------------------------------------------------
// get_sales_summary: reuses answer_business_question's queries

export const SUMMARY_GROUPS = {
  month: "monthly_revenue",
  product: "top_products",
  customer: "best_customers",
} as const;
export type SummaryGroup = keyof typeof SUMMARY_GROUPS;
export const SUMMARY_GROUP_NAMES = Object.keys(SUMMARY_GROUPS) as [SummaryGroup, ...SummaryGroup[]];

export interface SalesSummary {
  by: SummaryGroup;
  period: Period;
  totals: { orders: number; revenue: number; average_order_value: number };
  rows: Row[];
}

export async function salesSummary(db: Db, orgId: string, by: SummaryGroup, period: Period, limit: number): Promise<SalesSummary> {
  const [totalsRow] = await answerQuestion(db, orgId, "average_order_value", period, 1);
  const rows = await answerQuestion(db, orgId, SUMMARY_GROUPS[by], period, limit);
  const totals = {
    orders: Number(totalsRow?.orders ?? 0),
    revenue: Number(totalsRow?.revenue ?? 0),
    average_order_value: Number(totalsRow?.average_order_value ?? 0),
  };
  return { by, period, totals, rows };
}

// ---------------------------------------------------------------------------
// create_order

export interface NewOrder {
  /** The customer's exact email, or their exact name. */
  customer: string;
  ordered_on: string;
  items: { product: string; quantity: number }[];
  /**
   * Step 11: the UserState draft this order is submitted from. An order that
   * already carries this id is returned instead of creating another, so a
   * retried submit_draft can't make a second order (migration 012).
   */
  draftId?: string;
  /**
   * Step 15: who is creating it (the tenant envelope's user and request).
   * The order's events (order.created, and sales.threshold_reached when the
   * month reaches the threshold) are written with it, in this transaction.
   */
  envelope: { userId: string; requestId: string };
}

export type CreateOrderResult =
  | { ok: true; order: OrderDetail; already_submitted: boolean; events: WrittenEvents }
  | { ok: false; message: string };

export const FIND_CUSTOMER_SQL = `
  SELECT customer_id::text AS customer_id, name, email
    FROM customers
   WHERE org_id = $1 AND (email = lower($2) OR lower(name) = lower($2))
   ORDER BY name
   LIMIT 3`;

export const FIND_PRODUCTS_SQL = `
  SELECT product_id::text AS product_id, name
    FROM products
   WHERE org_id = $1 AND lower(name) = ANY ($2::text[])`;

export const SOME_PRODUCT_NAMES_SQL = `SELECT name FROM products WHERE org_id = $1 ORDER BY name LIMIT 15`;

/**
 * Serializes order numbering within ONE company: two orders created at the
 * same moment would otherwise both read the same highest number. The lock key
 * includes the company, so companies never wait for each other, and it ends
 * with the transaction.
 */
export const LOCK_ORDER_NUMBERS_SQL = `SELECT pg_advisory_xact_lock(hashtextextended('orders:' || $1, 0))`;

export const NEXT_ORDER_REF_SQL = `
  SELECT 'SR-' || (coalesce(max(substring(order_ref FROM 4)::bigint), 1000) + 1)::text AS order_ref
    FROM orders
   WHERE org_id = $1`;

/** Step 11: the order already saved from this draft, if any. */
export const FIND_ORDER_BY_DRAFT_SQL = `
  SELECT order_ref
    FROM orders
   WHERE org_id = $1 AND draft_id = $2`;

/** draft_id ($5) is null for orders made by create_order. */
export const INSERT_ORDER_SQL = `
  INSERT INTO orders (org_id, order_ref, customer_id, ordered_on, draft_id)
  VALUES ($1, $2, $3, $4, $5)
  RETURNING order_id::text AS order_id`;

/** unit_price is copied from today's list_price, on purpose (see migration 004). */
export const INSERT_ORDER_ITEMS_SQL = `
  INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price)
  SELECT $1, $2, p.product_id, q.quantity, p.list_price
    FROM unnest($3::bigint[], $4::int[]) AS q(product_id, quantity)
    JOIN products p ON p.org_id = $1 AND p.product_id = q.product_id`;

/**
 * Creates an order and its lines. Runs inside forTenant's transaction, so
 * either the order and every line are saved, or nothing is: a failure on the
 * last line rolls back the order header too.
 *
 * Problems the user can fix (unknown customer, unknown product) come back as
 * { ok: false } before anything is written. Anything else throws, and
 * forTenant rolls the transaction back.
 */
export async function createOrder(db: Db, orgId: string, input: NewOrder): Promise<CreateOrderResult> {
  if (input.draftId) {
    // Step 11: has this draft been saved already? Checked under the same
    // per-company lock that numbers orders, so two submits of one draft at
    // the same moment take turns, and the second one finds the first's order.
    await db.query(LOCK_ORDER_NUMBERS_SQL, [orgId]);
    const { rows } = await db.query<{ order_ref: string }>(FIND_ORDER_BY_DRAFT_SQL, [orgId, input.draftId]);
    const saved = rows[0];
    // Already saved (a retry): its events were written with it the first time.
    if (saved) return { ok: true, order: (await getOrder(db, orgId, saved.order_ref))!, already_submitted: true, events: [] };
  }

  const customers = await db.query<{ customer_id: string; name: string; email: string }>(FIND_CUSTOMER_SQL, [orgId, input.customer.trim()]);
  if (customers.rows.length === 0) {
    // The same words whether the customer doesn't exist at all or belongs to
    // another company: the second must not be revealed.
    return { ok: false, message: `No customer "${input.customer}" in your company. Use the customer's exact email or exact name, as list_orders or get_order shows it.` };
  }
  if (customers.rows.length > 1) {
    return { ok: false, message: `More than one customer is called "${input.customer}". Use the customer's email instead.` };
  }
  const customer = customers.rows[0]!;

  const wanted = input.items.map((i) => i.product.trim().toLowerCase());
  const products = await db.query<{ product_id: string; name: string }>(FIND_PRODUCTS_SQL, [orgId, wanted]);
  const byName = new Map(products.rows.map((p) => [p.name.toLowerCase(), p]));
  const unknown = input.items.filter((i) => !byName.has(i.product.trim().toLowerCase())).map((i) => i.product);
  if (unknown.length > 0) {
    const some = await db.query<{ name: string }>(SOME_PRODUCT_NAMES_SQL, [orgId]);
    return {
      ok: false,
      message:
        `No product called ${unknown.map((u) => `"${u}"`).join(", ")} in your company. ` +
        `Use exact product names, for example: ${some.rows.map((r) => r.name).join(", ")}.`,
    };
  }

  // (Taken a second time for a draft: harmless, both end with the transaction.)
  await db.query(LOCK_ORDER_NUMBERS_SQL, [orgId]);
  const { rows: refRows } = await db.query<{ order_ref: string }>(NEXT_ORDER_REF_SQL, [orgId]);
  const orderRef = refRows[0]!.order_ref;
  const { rows: inserted } = await db.query<{ order_id: string }>(INSERT_ORDER_SQL, [orgId, orderRef, customer.customer_id, input.ordered_on, input.draftId ?? null]);
  const orderId = inserted[0]!.order_id;
  const productIds = input.items.map((i) => byName.get(i.product.trim().toLowerCase())!.product_id);
  const quantities = input.items.map((i) => i.quantity);
  const lines = await db.query(INSERT_ORDER_ITEMS_SQL, [orgId, orderId, productIds, quantities]);
  if (lines.rowCount !== input.items.length) {
    // Can't happen unless a product vanished mid-call. Throwing rolls back the header too.
    throw new Error("Not every order line was saved.");
  }

  const order = (await getOrder(db, orgId, orderRef))!;
  // Step 15: the transactional outbox. The events go in the SAME transaction
  // as the order, still under the company's order lock: if anything after
  // this throws, the order and its events roll back together, and if it
  // commits, the events are there for the publisher (and for poll clients)
  // even if the queue message sent after the commit is lost.
  const events = await recordOrderEvents(db, orgId, order, input.envelope);
  return { ok: true, order, already_submitted: false, events };
}
