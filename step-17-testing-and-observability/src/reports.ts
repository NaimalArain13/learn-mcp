// Year-end sales reports (step 13): the SQL the report Workflow and the three
// report tools run, and the totals the Workflow computes.
//
// Step 14 adds reports that run as MCP tasks (generate_sales_report, see
// src/report-tasks.ts): the same Workflow and the same row, with kind 'task',
// a period of months instead of a calendar year, no approval (the report is
// for the person who asked and is never published), and two new waits and
// ends: waiting_for_confirmation (the task asks before reading more than a
// year) and cancelled. Migration 015 adds the columns and states.
//
// The flow:
// 1. start_year_end_report (src/index.ts) records a row in sales_reports with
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

// Step 14: reports over a period of months, run as MCP tasks.

/** The longest period one report may cover. */
export const MAX_MONTHS = 24;
/** A task covering more months than this asks the person to confirm first. */
export const CONFIRM_OVER_MONTHS = 12;
/** The event type tasks/update sends with the person's answer. */
export const CONFIRMATION_EVENT = "report-confirmation";
/** How long a task waits for that answer before it is cancelled. */
export const CONFIRMATION_TIMEOUT = "1 day";

/** A month, written YYYY-MM. */
export const MonthSchema = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, "Write the month as YYYY-MM, for example 2026-03.");
/** A period of whole months, both ends included. */
export const PeriodSchema = z.object({ from: MonthSchema, to: MonthSchema });
export type Period = z.infer<typeof PeriodSchema>;

/** The whole calendar year as a period. */
export const yearPeriod = (year: number): Period => ({ from: `${year}-01`, to: `${year}-12` });

/** Every month of the period, in order ("2025-11", "2025-12", "2026-01", ...). */
export function monthsIn(period: Period): string[] {
  const [fy, fm] = period.from.split("-").map(Number) as [number, number];
  const [ty, tm] = period.to.split("-").map(Number) as [number, number];
  const out: string[] = [];
  for (let y = fy, m = fm; y < ty || (y === ty && m <= tm); m === 12 ? ((y += 1), (m = 1)) : (m += 1)) {
    out.push(`${y}-${String(m).padStart(2, "0")}`);
  }
  return out;
}

/** The first day of the period and the first day AFTER it (YYYY-MM-DD), for SQL. */
export function periodDates(period: Period): { start: string; end: string } {
  const [ty, tm] = period.to.split("-").map(Number) as [number, number];
  const end = tm === 12 ? `${ty + 1}-01-01` : `${ty}-${String(tm + 1).padStart(2, "0")}-01`;
  return { start: `${period.from}-01`, end };
}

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

export async function readOrdersPage(db: Db, orgId: string, year: number | Period, afterOrderId: string): Promise<PageTotals> {
  const { start, end } = periodDates(typeof year === "number" ? yearPeriod(year) : year);
  const { rows } = await db.query<{ dim: string; key: string; name: string; orders: number; units: number; cents: string }>(READ_PAGE_SQL, [
    orgId,
    start,
    end,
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

/**
 * How many orders the period has (step 14), counted once when the run
 * starts, so progress can say "750 of 1,180 orders" and the confirmation can
 * state the size. $1 company, $2 first day, $3 first day after.
 */
export const COUNT_ORDERS_SQL = `SELECT count(*)::int AS orders FROM orders WHERE org_id = $1 AND ordered_on >= $2::date AND ordered_on < $3::date`;

export async function countOrders(db: Db, orgId: string, period: Period): Promise<number> {
  const { start, end } = periodDates(period);
  const { rows } = await db.query<{ orders: number }>(COUNT_ORDERS_SQL, [orgId, start, end]);
  return rows[0]?.orders ?? 0;
}

// ---------------------------------------------------------------------------
// The finished report: what "compute totals" makes from the pages, what
// "save report" stores, and what get_report_status shows.

const LineSchema = z.object({ name: z.string(), orders: z.number(), units: z.number(), revenue: z.number() });
export const ReportSchema = z.object({
  /** The first year of the period (the only one, for a year-end report). */
  year: z.number(),
  /** The months covered (step 14). Step 13's saved reports have no period: their year. */
  period: PeriodSchema.optional(),
  orders: z.number(),
  units: z.number(),
  revenue: z.number(),
  /** Every month of the period (all twelve for a year), first month first, zero where nothing was sold. */
  by_month: z.array(z.object({ month: z.string(), orders: z.number(), revenue: z.number() })),
  top_products: z.array(LineSchema),
  top_customers: z.array(LineSchema),
  products_sold: z.number(),
  customers_buying: z.number(),
});
export type Report = z.infer<typeof ReportSchema>;

const toMoney = (cents: number) => Math.round(cents) / 100;

/** Adds the pages up. Pure: the same pages always give the same report. */
export function mergePages(year: number | Period, pages: PageTotals[]): Report {
  const period = typeof year === "number" ? yearPeriod(year) : year;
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
    year: Number(period.from.slice(0, 4)),
    period,
    orders,
    units,
    revenue: toMoney(totalCents),
    by_month: monthsIn(period).map((key) => {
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
  const label = periodLabel(r);
  if (r.orders === 0) return `${label}: no orders in this ${r.period && r.period.from.slice(5) === "01" && r.period.to === `${r.year}-12` ? "year" : "period"}.`;
  const bestMonth = [...r.by_month].sort((a, b) => b.revenue - a.revenue)[0]!;
  const top = (list: Report["top_products"]) => list.slice(0, 3).map((l) => `${l.name} (${money(l.revenue)})`).join(", ");
  return [
    `${label}: ${r.orders.toLocaleString("en-US")} orders, ${r.units.toLocaleString("en-US")} units, revenue ${money(r.revenue)}.`,
    `Best month: ${bestMonth.month} (${money(bestMonth.revenue)}, ${bestMonth.orders} orders).`,
    `Top products: ${top(r.top_products)}.`,
    `Top customers: ${top(r.top_customers)}.`,
  ].join("\n");
}

/** "2026" for a calendar year, "2025-07 to 2026-12" for any other period. */
export function periodLabel(r: { year: number; period?: Period | undefined }): string {
  if (!r.period || (r.period.from === `${r.year}-01` && r.period.to === `${r.year}-12`)) return String(r.year);
  return `${r.period.from} to ${r.period.to}`;
}

// ---------------------------------------------------------------------------
// The sales_reports row

export const REPORT_STATES = [
  "building",
  "waiting_for_approval",
  "published",
  "refused",
  "expired",
  "failed",
  // Step 14, task reports only (migration 015):
  "waiting_for_confirmation",
  "ready",
  "cancelled",
] as const;
export type ReportState = (typeof REPORT_STATES)[number];

export type ReportKind = "year_end" | "task";

export interface ReportRow {
  report_id: string;
  kind: ReportKind;
  /** The months covered: the year for a step 13 report. */
  period: Period;
  orders_total: number | null;
  updated_at: string;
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

const ROW_COLUMNS = `report_id::text, kind,
  json_build_object('from', coalesce(to_char(period_start, 'YYYY-MM'), year || '-01'),
                    'to', coalesce(to_char(period_end - 1, 'YYYY-MM'), year || '-12')) AS period,
  orders_total, to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS updated_at,
  started_by, year, state, current_step, pages_read, orders_read, report, approved_by,
  to_char(published_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS published_at, ended_reason,
  to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS started_at`;

export async function recordReport(
  db: Db,
  orgId: string,
  r: { reportId: string; userId: string; requestId: string; year: number; kind?: ReportKind; period?: Period },
): Promise<void> {
  // A task report stores its months; a year-end report its year only.
  const dates = r.period ? periodDates(r.period) : null;
  await db.query(
    "INSERT INTO sales_reports (org_id, report_id, started_by, request_id, year, kind, period_start, period_end) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)",
    [orgId, r.reportId, r.userId, r.requestId, r.year, r.kind ?? "year_end", dates?.start ?? null, dates?.end ?? null],
  );
}

/** One report of this company, by id, or null. */
export const FIND_REPORT_SQL = `SELECT ${ROW_COLUMNS} FROM sales_reports WHERE org_id = $1 AND report_id = $2::uuid`;

export async function findReport(db: Db, orgId: string, reportId: string): Promise<ReportRow | null> {
  const { rows } = await db.query<ReportRow>(FIND_REPORT_SQL, [orgId, reportId]);
  return rows[0] ?? null;
}

/**
 * Runs still going for this company and year (start_year_end_report returns one
 * of those instead of starting a second).
 */
export const ACTIVE_REPORTS_SQL = `SELECT ${ROW_COLUMNS} FROM sales_reports
  WHERE org_id = $1 AND year = $2 AND kind = 'year_end' AND state IN ('building', 'waiting_for_approval') ORDER BY created_at DESC LIMIT 5`;

export async function activeReports(db: Db, orgId: string, year: number): Promise<ReportRow[]> {
  return (await db.query<ReportRow>(ACTIVE_REPORTS_SQL, [orgId, year])).rows;
}

/**
 * The reports a person may see, newest first: the ones they started, every
 * published one, and (for an admin, who approves them) all of the company's
 * year-end reports. A task report (step 14) is private to the person who
 * asked for it: an admin has nothing to approve there.
 */
export const LIST_REPORTS_SQL = `SELECT ${ROW_COLUMNS} FROM sales_reports
  WHERE org_id = $1 AND (($3::boolean AND kind = 'year_end') OR started_by = $2 OR state = 'published')
  ORDER BY created_at DESC LIMIT $4`;

export async function listReports(db: Db, orgId: string, viewer: { userId: string; isAdmin: boolean }, limit: number): Promise<ReportRow[]> {
  return (await db.query<ReportRow>(LIST_REPORTS_SQL, [orgId, viewer.userId, viewer.isAdmin, limit])).rows;
}

/** May this person see this report? The same rule as LIST_REPORTS_SQL. */
export function canSee(row: ReportRow, viewer: { userId: string; isAdmin: boolean }): boolean {
  return (viewer.isAdmin && row.kind === "year_end") || row.started_by === viewer.userId || row.state === "published";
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

/**
 * Saves the finished totals. A year-end report then waits for approval; a
 * task report (step 14) is ready: its task is completed.
 */
export async function saveReport(db: Db, orgId: string, reportId: string, report: Report): Promise<void> {
  await db.query(
    `UPDATE sales_reports SET report = $3::jsonb,
            state = CASE kind WHEN 'task' THEN 'ready' ELSE 'waiting_for_approval' END,
            current_step = CASE kind WHEN 'task' THEN 'finished' ELSE 'waiting for an admin to approve it' END,
            updated_at = now()
      WHERE org_id = $1 AND report_id = $2 AND state = 'building'`,
    [orgId, reportId, JSON.stringify(report)],
  );
}

/**
 * Step 14: the period's order count, once (a repeat sets the same number).
 * Recorded while the run is still building, before any confirmation.
 */
export async function recordOrdersTotal(db: Db, orgId: string, reportId: string, ordersTotal: number): Promise<void> {
  await db.query(
    `UPDATE sales_reports SET orders_total = $3, updated_at = now()
      WHERE org_id = $1 AND report_id = $2 AND state = 'building'`,
    [orgId, reportId, ordersTotal],
  );
}

/**
 * Step 14: the task asks the person before it reads a long period. Its task
 * shows input_required with a confirmation form until the answer comes back.
 */
export async function askForConfirmation(db: Db, orgId: string, reportId: string): Promise<void> {
  await db.query(
    `UPDATE sales_reports SET state = 'waiting_for_confirmation', current_step = 'waiting for you to confirm the size', updated_at = now()
      WHERE org_id = $1 AND report_id = $2 AND state = 'building' AND kind = 'task'`,
    [orgId, reportId],
  );
}

/**
 * Step 14: an answer arrived (tasks/update), so the task is working again
 * while the Workflow checks it. Returns whether this call moved it (false if
 * it was already answered, cancelled or never waiting).
 */
export async function answerReceived(db: Db, orgId: string, reportId: string): Promise<boolean> {
  const { rowCount } = await db.query(
    `UPDATE sales_reports SET state = 'building', current_step = 'checking your answer', updated_at = now()
      WHERE org_id = $1 AND report_id = $2 AND state = 'waiting_for_confirmation'`,
    [orgId, reportId],
  );
  return (rowCount ?? 0) > 0;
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

/**
 * Ends a run that is still going without publishing, with a reason. Never
 * touches a report that already ended (published, ready, cancelled...), so a
 * late cancel can't undo a finished report and a late finish can't undo a
 * cancel: saveReport only writes while the state is still 'building'.
 */
export async function endReport(
  db: Db,
  orgId: string,
  reportId: string,
  state: "refused" | "expired" | "failed" | "cancelled",
  reason: string,
): Promise<ReportState | null> {
  await db.query(
    `UPDATE sales_reports SET state = $3, ended_reason = $4, current_step = 'ended', updated_at = now()
      WHERE org_id = $1 AND report_id = $2 AND state IN ('building', 'waiting_for_approval', 'waiting_for_confirmation')`,
    [orgId, reportId, state, reason.slice(0, 500)],
  );
  return (await findReport(db, orgId, reportId))?.state ?? null;
}
