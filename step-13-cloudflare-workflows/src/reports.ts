// Year-end sales reports (step 13): the SQL the report Workflow and the three
// report tools run, and the totals the Workflow computes.
//
// The flow:
// 1. start_sales_report (src/index.ts) records a row in sales_reports with
//    recordReport(), then starts a SalesReport Workflow instance whose id is
//    the report_id. It answers at once with that id.
// 2. The Workflow (src/report-workflow.ts) reads the year's orders in pages
//    (readOrdersPage), adds the pages up (mergePages), saves the report
//    (saveReport), waits for an admin's approval, then publishes it
//    (publishReport) or records why not (endReport).
// 3. get_report_status reads reportStatus() below, plus the Workflow's own
//    status for a run that is still going. approve_report reads the same row
//    before it sends the approval event.
//
// Every query filters on org_id = $1 (the company from the verified token,
// carried in the Workflow's tenant envelope) and runs inside forTenant(), so
// row-level security checks the same thing a second time.
//
// Every write is safe to run twice, because a Workflow step that times out
// or fails is retried: each UPDATE sets fixed values and only applies in the
// state it expects (see migration 014).

import { z } from "zod";
import type { Db } from "./db.js";

// ---------------------------------------------------------------------------
// Limits

/** Orders read per page step. One page is one database round trip. */
export const ORDERS_PER_PAGE = 250;
/**
 * At most this many page steps (125,000 orders). The free plan allows 1,024
 * steps per Workflow run and 50 outside calls (subrequests) per run, so a
 * year far bigger than this should be split, not read in more pages.
 */
export const MAX_PAGES = 40;
/** How many products and customers the saved report lists, best first. */
export const TOP_N = 10;
/** How long a finished report waits for an admin's approval. */
export const APPROVAL_TIMEOUT = "7 days";
/** The event type approve_report sends and the Workflow waits for. */
export const APPROVAL_EVENT = "report-approval";

// ---------------------------------------------------------------------------
// What a page step returns: the page's totals, never its rows. A step's
// result is saved by the Workflow (at most 1 MiB), and is what the next run
// of the Workflow reads back instead of asking Neon again, so it stays small:
// one line per month, product and customer that appeared in the page.

export interface Bucket {
  key: string;
  name: string;
  orders: number;
  units: number;
  /** Money in paisa (hundredths), as whole numbers, so adding never rounds. */
  cents: number;
}

export interface PageTotals {
  /** The highest order_id in this page, where the next page starts. Null if the page was empty. */
  last_order_id: string | null;
  orders: number;
  months: Bucket[];
  products: Bucket[];
  customers: Bucket[];
}

/**
 * One page of the year's orders, by order_id (keyset paging: "the orders
 * after the last one I read"), added up in Postgres. Only the totals come
 * back, which keeps the step's saved result and its CPU time small (the free
 * plan gives a step 10 ms of CPU; waiting on the database doesn't count).
 *
 * $1 company, $2 first day of the year, $3 first day of the next year,
 * $4 the last order_id already read (0 for the first page), $5 page size.
 */
export const READ_PAGE_SQL = `
  WITH page AS (
    SELECT o.order_id, o.customer_id, o.ordered_on
      FROM orders o
     WHERE o.org_id = $1 AND o.ordered_on >= $2::date AND o.ordered_on < $3::date AND o.order_id > $4::bigint
     ORDER BY o.order_id
     LIMIT $5
  ),
  lines AS (
    SELECT p.order_id, to_char(p.ordered_on, 'YYYY-MM') AS month, p.customer_id, i.product_id, i.quantity,
           round(i.quantity * i.unit_price * 100)::bigint AS cents
      FROM page p
      JOIN order_items i ON i.org_id = $1 AND i.order_id = p.order_id
  )
  SELECT 'page' AS dim, coalesce(max(order_id), 0)::text AS key, '' AS name, count(*)::int AS orders, 0::int AS units, 0::bigint AS cents FROM page
  UNION ALL
  SELECT 'month', month, month, count(DISTINCT order_id)::int, sum(quantity)::int, sum(cents)::bigint FROM lines GROUP BY month
  UNION ALL
  SELECT 'product', l.product_id::text, pr.name, count(DISTINCT l.order_id)::int, sum(l.quantity)::int, sum(l.cents)::bigint
    FROM lines l JOIN products pr ON pr.org_id = $1 AND pr.product_id = l.product_id
   GROUP BY l.product_id, pr.name
  UNION ALL
  SELECT 'customer', l.customer_id::text, c.name, count(DISTINCT l.order_id)::int, sum(l.quantity)::int, sum(l.cents)::bigint
    FROM lines l JOIN customers c ON c.org_id = $1 AND c.customer_id = l.customer_id
   GROUP BY l.customer_id, c.name`;

export async function readOrdersPage(db: Db, orgId: string, year: number, afterOrderId: string): Promise<PageTotals> {
  const { rows } = await db.query<{ dim: string; key: string; name: string; orders: number; units: number; cents: string }>(READ_PAGE_SQL, [
    orgId,
    `${year}-01-01`,
    `${year + 1}-01-01`,
    afterOrderId,
    ORDERS_PER_PAGE,
  ]);
  const out: PageTotals = { last_order_id: null, orders: 0, months: [], products: [], customers: [] };
  for (const r of rows) {
    const bucket: Bucket = { key: r.key, name: r.name, orders: r.orders, units: r.units, cents: Number(r.cents) };
    if (r.dim === "page") {
      out.orders = r.orders;
      out.last_order_id = r.orders > 0 ? r.key : null;
    } else if (r.dim === "month") out.months.push(bucket);
    else if (r.dim === "product") out.products.push(bucket);
    else out.customers.push(bucket);
  }
  // Same order every time, so a step that runs twice saves the same result.
  for (const list of [out.months, out.products, out.customers]) list.sort((a, b) => a.key.localeCompare(b.key));
  return out;
}

// ---------------------------------------------------------------------------
// The finished report: what "compute totals" makes from the pages, what
// "save report" stores, and what get_report_status shows.

const LineSchema = z.object({ name: z.string(), orders: z.number(), units: z.number(), revenue: z.number() });
export const ReportSchema = z.object({
  year: z.number(),
  orders: z.number(),
  units: z.number(),
  revenue: z.number(),
  /** All twelve months, January first, zero where nothing was sold. */
  by_month: z.array(z.object({ month: z.string(), orders: z.number(), revenue: z.number() })),
  top_products: z.array(LineSchema),
  top_customers: z.array(LineSchema),
  products_sold: z.number(),
  customers_buying: z.number(),
});
export type Report = z.infer<typeof ReportSchema>;

const toMoney = (cents: number) => Math.round(cents) / 100;

/** Adds the pages up. Pure: the same pages always give the same report. */
export function mergePages(year: number, pages: PageTotals[]): Report {
  const add = (into: Map<string, Bucket>, b: Bucket) => {
    const was = into.get(b.key);
    into.set(b.key, was ? { ...was, orders: was.orders + b.orders, units: was.units + b.units, cents: was.cents + b.cents } : { ...b });
  };
  const months = new Map<string, Bucket>();
  const products = new Map<string, Bucket>();
  const customers = new Map<string, Bucket>();
  let orders = 0;
  for (const page of pages) {
    orders += page.orders;
    page.months.forEach((b) => add(months, b));
    page.products.forEach((b) => add(products, b));
    page.customers.forEach((b) => add(customers, b));
  }
  // Best first; ties broken by name, so the order never depends on the pages.
  const best = (m: Map<string, Bucket>) =>
    [...m.values()]
      .sort((a, b) => b.cents - a.cents || a.name.localeCompare(b.name))
      .slice(0, TOP_N)
      .map((b) => ({ name: b.name, orders: b.orders, units: b.units, revenue: toMoney(b.cents) }));
  const totalCents = [...months.values()].reduce((s, b) => s + b.cents, 0);
  const units = [...months.values()].reduce((s, b) => s + b.units, 0);
  return {
    year,
    orders,
    units,
    revenue: toMoney(totalCents),
    by_month: Array.from({ length: 12 }, (_, i) => {
      const key = `${year}-${String(i + 1).padStart(2, "0")}`;
      const b = months.get(key);
      return { month: key, orders: b?.orders ?? 0, revenue: toMoney(b?.cents ?? 0) };
    }),
    top_products: best(products),
    top_customers: best(customers),
    products_sold: products.size,
    customers_buying: customers.size,
  };
}

/** The report in a few lines, for the model and the person. */
export function reportAsText(r: Report): string {
  const money = (n: number) => `Rs ${n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  if (r.orders === 0) return `${r.year}: no orders in this year.`;
  const bestMonth = [...r.by_month].sort((a, b) => b.revenue - a.revenue)[0]!;
  const top = (list: Report["top_products"]) => list.slice(0, 3).map((l) => `${l.name} (${money(l.revenue)})`).join(", ");
  return [
    `${r.year}: ${r.orders.toLocaleString("en-US")} orders, ${r.units.toLocaleString("en-US")} units, revenue ${money(r.revenue)}.`,
    `Best month: ${bestMonth.month} (${money(bestMonth.revenue)}, ${bestMonth.orders} orders).`,
    `Top products: ${top(r.top_products)}.`,
    `Top customers: ${top(r.top_customers)}.`,
  ].join("\n");
}

// ---------------------------------------------------------------------------
// The sales_reports row

export const REPORT_STATES = ["building", "waiting_for_approval", "published", "refused", "expired", "failed"] as const;
export type ReportState = (typeof REPORT_STATES)[number];

export interface ReportRow {
  report_id: string;
  started_by: string;
  year: number;
  state: ReportState;
  current_step: string;
  pages_read: number;
  orders_read: number;
  report: Report | null;
  approved_by: string | null;
  published_at: string | null;
  ended_reason: string | null;
  started_at: string;
}

const ROW_COLUMNS = `report_id::text, started_by, year, state, current_step, pages_read, orders_read, report, approved_by,
  to_char(published_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS published_at, ended_reason,
  to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS started_at`;

export async function recordReport(db: Db, orgId: string, r: { reportId: string; userId: string; requestId: string; year: number }): Promise<void> {
  await db.query("INSERT INTO sales_reports (org_id, report_id, started_by, request_id, year) VALUES ($1, $2, $3, $4, $5)", [
    orgId,
    r.reportId,
    r.userId,
    r.requestId,
    r.year,
  ]);
}

/** One report of this company, by id, or null. */
export const FIND_REPORT_SQL = `SELECT ${ROW_COLUMNS} FROM sales_reports WHERE org_id = $1 AND report_id = $2::uuid`;

export async function findReport(db: Db, orgId: string, reportId: string): Promise<ReportRow | null> {
  const { rows } = await db.query<ReportRow>(FIND_REPORT_SQL, [orgId, reportId]);
  return rows[0] ?? null;
}

/**
 * Runs still going for this company and year (start_sales_report returns one
 * of those instead of starting a second).
 */
export const ACTIVE_REPORTS_SQL = `SELECT ${ROW_COLUMNS} FROM sales_reports
  WHERE org_id = $1 AND year = $2 AND state IN ('building', 'waiting_for_approval') ORDER BY created_at DESC LIMIT 5`;

export async function activeReports(db: Db, orgId: string, year: number): Promise<ReportRow[]> {
  return (await db.query<ReportRow>(ACTIVE_REPORTS_SQL, [orgId, year])).rows;
}

/**
 * The reports a person may see, newest first: the ones they started, every
 * published one, and (for an admin, who approves them) all of the company's.
 */
export const LIST_REPORTS_SQL = `SELECT ${ROW_COLUMNS} FROM sales_reports
  WHERE org_id = $1 AND ($3::boolean OR started_by = $2 OR state = 'published')
  ORDER BY created_at DESC LIMIT $4`;

export async function listReports(db: Db, orgId: string, viewer: { userId: string; isAdmin: boolean }, limit: number): Promise<ReportRow[]> {
  return (await db.query<ReportRow>(LIST_REPORTS_SQL, [orgId, viewer.userId, viewer.isAdmin, limit])).rows;
}

/** May this person see this report? The same rule as LIST_REPORTS_SQL. */
export function canSee(row: ReportRow, viewer: { userId: string; isAdmin: boolean }): boolean {
  return viewer.isAdmin || row.started_by === viewer.userId || row.state === "published";
}

// The Workflow's writes. Each is guarded by the state it expects, so running
// it twice changes nothing the second time.

/** Progress, written by each page step as it finishes: what comes next. */
export async function recordProgress(db: Db, orgId: string, reportId: string, p: { currentStep: string; pagesRead: number; ordersRead: number }): Promise<void> {
  await db.query(
    `UPDATE sales_reports SET current_step = $3, pages_read = $4, orders_read = $5, updated_at = now()
      WHERE org_id = $1 AND report_id = $2 AND state = 'building'`,
    [orgId, reportId, p.currentStep, p.pagesRead, p.ordersRead],
  );
}

/** Saves the finished totals and starts waiting for approval. */
export async function saveReport(db: Db, orgId: string, reportId: string, report: Report): Promise<void> {
  await db.query(
    `UPDATE sales_reports SET report = $3::jsonb, state = 'waiting_for_approval', current_step = 'waiting for an admin to approve it', updated_at = now()
      WHERE org_id = $1 AND report_id = $2 AND state = 'building'`,
    [orgId, reportId, JSON.stringify(report)],
  );
}

/**
 * Publishes a report that is waiting for approval. Returns the row's state
 * afterwards: "published" also when an earlier attempt of the same step
 * already published it (so a retry reports the truth, not a refusal).
 */
export async function publishReport(db: Db, orgId: string, reportId: string, approvedBy: string): Promise<ReportState | null> {
  await db.query(
    `UPDATE sales_reports SET state = 'published', approved_by = $3, published_at = now(), current_step = 'published', updated_at = now()
      WHERE org_id = $1 AND report_id = $2 AND state = 'waiting_for_approval'`,
    [orgId, reportId, approvedBy],
  );
  return (await findReport(db, orgId, reportId))?.state ?? null;
}

/** Ends a run that is still going without publishing, with a reason. */
export async function endReport(db: Db, orgId: string, reportId: string, state: "refused" | "expired" | "failed", reason: string): Promise<ReportState | null> {
  await db.query(
    `UPDATE sales_reports SET state = $3, ended_reason = $4, current_step = 'ended', updated_at = now()
      WHERE org_id = $1 AND report_id = $2 AND state IN ('building', 'waiting_for_approval')`,
    [orgId, reportId, state, reason.slice(0, 500)],
  );
  return (await findReport(db, orgId, reportId))?.state ?? null;
}
