// Step 19: the intent-driven sales dashboard (generative UI).
//
// The model turns what the user asked ("how did we do last quarter?") into a
// short list of APPROVED panels and a period, and calls show_sales_dashboard
// with them. The server fills each panel from the store that owns that data
// (Neon for sales, orders, imports and reports; the user's own Durable Object
// for the draft) and returns a small, fixed-shape result. The widget
// (widgets/sales-dashboard/) draws each panel with one of four components
// from the widget library: KPI cards, a bar chart, a table, a status list.
//
// What keeps it safe (book lesson 20.10, "approved parts"):
// - The model picks panels by NAME from a Zod enum. It never sends HTML,
//   SQL, a widget type it made up, or a company: anything else is refused by
//   the input schema before this code runs.
// - Every number is computed here, on the server (totals, change, forecast),
//   so the widget only draws and the chat gets only what the screen needs.
// - Every query runs inside forTenant() for the company in the verified token.

import { z } from "zod";
import type { Db } from "./db.js";
import { estimatedTotal } from "./drafts.js";
import { importStatus } from "./imports.js";
import { listOrders } from "./orders.js";
import { canSee, listReports } from "./reports.js";
import { answerQuestion, type Period } from "./sales.js";
import type { Draft } from "./user-state.js";

// ---------------------------------------------------------------------------
// What the model may ask for

/** The approved panels. The descriptions go into the tool description. */
export const PANELS = {
  kpis: "headline cards: revenue, orders and average order value, each with the change from the period before",
  trend: "bar chart of revenue by month in the period",
  forecast: "bar chart of the last 6 months' revenue plus a 3-month projection from a simple linear trend",
  top_products: "bar chart of the 5 best-selling products by revenue",
  top_customers: "bar chart of the 5 customers who spent the most",
  by_category: "table of units and revenue for each product category",
  recent_orders: "table of the 5 latest orders in the period",
  my_draft: "the signed-in user's own draft order (customer, lines, estimated total)",
  imports: "status of the user's 3 latest bulk order imports",
  reports: "status of the 3 latest sales reports the user can see",
} as const;
export type PanelName = keyof typeof PANELS;
export const PANEL_NAMES = Object.keys(PANELS) as [PanelName, ...PanelName[]];

/** Named periods, so the model never has to work out quarter boundaries. */
export const PERIOD_PRESETS = ["this_month", "last_month", "this_quarter", "last_quarter", "year_to_date", "last_year", "all_time"] as const;
export type PeriodPreset = (typeof PERIOD_PRESETS)[number];

export interface DashboardPeriod {
  label: string;
  from: string | null;
  to: string | null;
  /** The period of the same length just before, for the KPI change. Null for all time. */
  previous: { from: string; to: string } | null;
}

const iso = (d: Date) => d.toISOString().slice(0, 10);
const utc = (y: number, m: number, d: number) => new Date(Date.UTC(y, m, d));
const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

/** Days in [from, to], both included. */
function days(from: string, to: string): number {
  return Math.round((Date.parse(to) - Date.parse(from)) / 86_400_000) + 1;
}

/** The period just before [from, to], of the same length in days. */
function before(from: string, to: string): { from: string; to: string } {
  const end = new Date(Date.parse(from) - 86_400_000);
  const start = new Date(end.getTime() - (days(from, to) - 1) * 86_400_000);
  return { from: iso(start), to: iso(end) };
}

/**
 * Turns a preset (or an explicit from/to, which wins) into dates. `today`
 * is passed in, so the tests can fix it.
 */
export function resolvePeriod(preset: PeriodPreset, today: Date, custom?: { from?: string; to?: string }): DashboardPeriod {
  if (custom?.from || custom?.to) {
    const from = custom.from ?? null;
    const to = custom.to ?? null;
    return { label: `${from ?? "the start"} to ${to ?? "today"}`, from, to, previous: from && to ? before(from, to) : null };
  }
  const y = today.getUTCFullYear();
  const m = today.getUTCMonth();
  const q = Math.floor(m / 3);
  let from: Date;
  let to: Date;
  let label: string;
  switch (preset) {
    case "this_month":
      [from, to, label] = [utc(y, m, 1), today, `${MONTHS[m]} ${y} so far`];
      break;
    case "last_month":
      [from, to] = [utc(y, m - 1, 1), utc(y, m, 0)];
      label = `${MONTHS[from.getUTCMonth()]} ${from.getUTCFullYear()}`;
      break;
    case "this_quarter":
      [from, to, label] = [utc(y, q * 3, 1), today, `Q${q + 1} ${y} so far`];
      break;
    case "last_quarter":
      [from, to] = [utc(y, q * 3 - 3, 1), utc(y, q * 3, 0)];
      label = `Q${Math.floor(from.getUTCMonth() / 3) + 1} ${from.getUTCFullYear()}`;
      break;
    case "year_to_date":
      [from, to, label] = [utc(y, 0, 1), today, `${y} so far`];
      break;
    case "last_year":
      [from, to, label] = [utc(y - 1, 0, 1), utc(y - 1, 11, 31), `${y - 1}`];
      break;
    case "all_time":
      return { label: "All time", from: null, to: null, previous: null };
  }
  const f = iso(from);
  const t = iso(to);
  return { label, from: f, to: t, previous: before(f, t) };
}

// ---------------------------------------------------------------------------
// The result: one entry per panel, each drawn by one library component

const Cell = z.union([z.string(), z.number(), z.null()]);
const ColumnSchema = z.object({ key: z.string(), label: z.string(), format: z.enum(["text", "money", "count"]) });

export const PanelSchema = z.discriminatedUnion("component", [
  z.object({
    panel: z.enum(PANEL_NAMES),
    component: z.literal("kpi_cards"),
    title: z.string(),
    cards: z.array(
      z.object({
        label: z.string(),
        value: z.number(),
        format: z.enum(["money", "count"]),
        /** The same figure for the period before, or null when there is none to compare. */
        previous: z.number().nullable(),
      }),
    ),
  }),
  z.object({
    panel: z.enum(PANEL_NAMES),
    component: z.literal("bar_chart"),
    title: z.string(),
    bars: z.array(z.object({ label: z.string(), value: z.number(), projected: z.boolean() })),
    note: z.string().nullable(),
  }),
  z.object({
    panel: z.enum(PANEL_NAMES),
    component: z.literal("table"),
    title: z.string(),
    columns: z.array(ColumnSchema),
    rows: z.array(z.record(z.string(), Cell)),
    note: z.string().nullable(),
  }),
  z.object({
    panel: z.enum(PANEL_NAMES),
    component: z.literal("status_list"),
    title: z.string(),
    items: z.array(z.object({ title: z.string(), state: z.string(), detail: z.string() })),
    empty: z.string(),
  }),
]);
export type Panel = z.infer<typeof PanelSchema>;

export const DashboardSchema = z.object({
  title: z.string(),
  currency: z.string(),
  preset: z.enum(PERIOD_PRESETS),
  period: z.object({ label: z.string(), from: z.string().nullable(), to: z.string().nullable() }),
  panels: z.array(PanelSchema),
});
export type Dashboard = z.infer<typeof DashboardSchema>;

// ---------------------------------------------------------------------------
// Filling the panels from Neon (inside forTenant)

const num = (v: unknown) => Number(v ?? 0);

async function totals(db: Db, orgId: string, period: Period) {
  const [row] = await answerQuestion(db, orgId, "average_order_value", period, 1);
  return { orders: num(row?.orders), revenue: num(row?.revenue), aov: num(row?.average_order_value) };
}

/**
 * A straight line through the monthly revenue (least squares), projected
 * `ahead` months on. Deliberately simple and labelled as such: it is a trend,
 * not a prediction. Needs at least 3 months; never projects below zero.
 */
export function linearForecast(values: number[], ahead: number): number[] | null {
  const n = values.length;
  if (n < 3) return null;
  const meanX = (n - 1) / 2;
  const meanY = values.reduce((a, b) => a + b, 0) / n;
  let sxy = 0;
  let sxx = 0;
  values.forEach((y, x) => {
    sxy += (x - meanX) * (y - meanY);
    sxx += (x - meanX) ** 2;
  });
  const slope = sxx === 0 ? 0 : sxy / sxx;
  return Array.from({ length: ahead }, (_, i) => Math.max(0, Math.round((meanY + slope * (n + i - meanX)) * 100) / 100));
}

/** YYYY-MM after `month`, `k` months on. */
function addMonths(month: string, k: number): string {
  const [y, m] = month.split("-").map(Number) as [number, number];
  const d = utc(y, m - 1 + k, 1);
  return d.toISOString().slice(0, 7);
}

/** The Neon-backed panels, in the order asked. One transaction, a handful of small queries. */
export async function salesPanels(db: Db, orgId: string, wanted: PanelName[], period: DashboardPeriod, today: Date): Promise<Map<PanelName, Panel>> {
  const out = new Map<PanelName, Panel>();
  const p: Period = { from: period.from, to: period.to };

  if (wanted.includes("kpis")) {
    const now = await totals(db, orgId, p);
    const prev = period.previous ? await totals(db, orgId, period.previous) : null;
    out.set("kpis", {
      panel: "kpis",
      component: "kpi_cards",
      title: `Sales, ${period.label}`,
      cards: [
        { label: "Revenue", value: now.revenue, format: "money", previous: prev?.revenue ?? null },
        { label: "Orders", value: now.orders, format: "count", previous: prev?.orders ?? null },
        { label: "Average order", value: now.aov, format: "money", previous: prev?.aov ?? null },
      ],
    });
  }
  if (wanted.includes("trend")) {
    const rows = await answerQuestion(db, orgId, "monthly_revenue", p, 24);
    out.set("trend", {
      panel: "trend",
      component: "bar_chart",
      title: `Revenue by month, ${period.label}`,
      bars: rows.map((r) => ({ label: String(r.month), value: num(r.revenue), projected: false })),
      note: null,
    });
  }
  if (wanted.includes("forecast")) {
    // The 12 months up to the end of the period (or today), whatever period
    // the rest of the screen shows: a trend needs history.
    const end = period.to ?? iso(today);
    const start = `${addMonths(end.slice(0, 7), -11)}-01`;
    const rows = await answerQuestion(db, orgId, "monthly_revenue", { from: start, to: end }, 12);
    const byMonth = new Map(rows.map((r) => [String(r.month), num(r.revenue)]));
    // Months with no sales count as zero, so a quiet month pulls the line down.
    const first = rows[0] ? String(rows[0].month) : null;
    const months: string[] = [];
    if (first) for (let mo = first; mo <= end.slice(0, 7); mo = addMonths(mo, 1)) months.push(mo);
    const values = months.map((mo) => byMonth.get(mo) ?? 0);
    const projection = linearForecast(values, 3);
    const last = months.at(-1);
    out.set("forecast", {
      panel: "forecast",
      component: "bar_chart",
      title: "Revenue trend and 3-month forecast",
      bars: [
        ...months.slice(-6).map((mo, i, shown) => ({ label: mo, value: values[values.length - shown.length + i]!, projected: false })),
        ...(projection && last ? projection.map((v, i) => ({ label: addMonths(last, i + 1), value: v, projected: true })) : []),
      ],
      note: projection
        ? `Projected bars continue a straight-line trend through the last ${values.length} month(s) of revenue. It is a trend, not a promise: it knows nothing about seasons, prices or new customers.`
        : "Not enough history for a forecast: it needs at least 3 months of sales.",
    });
  }
  if (wanted.includes("top_products")) {
    const rows = await answerQuestion(db, orgId, "top_products", p, 5);
    out.set("top_products", {
      panel: "top_products",
      component: "bar_chart",
      title: `Top products, ${period.label}`,
      bars: rows.map((r) => ({ label: String(r.product), value: num(r.revenue), projected: false })),
      note: null,
    });
  }
  if (wanted.includes("top_customers")) {
    const rows = await answerQuestion(db, orgId, "best_customers", p, 5);
    out.set("top_customers", {
      panel: "top_customers",
      component: "bar_chart",
      title: `Top customers, ${period.label}`,
      bars: rows.map((r) => ({ label: String(r.customer), value: num(r.revenue), projected: false })),
      note: null,
    });
  }
  if (wanted.includes("by_category")) {
    const rows = await answerQuestion(db, orgId, "revenue_by_category", p, 20);
    out.set("by_category", {
      panel: "by_category",
      component: "table",
      title: `Revenue by category, ${period.label}`,
      columns: [
        { key: "category", label: "Category", format: "text" },
        { key: "units", label: "Units", format: "count" },
        { key: "revenue", label: "Revenue", format: "money" },
      ],
      rows,
      note: null,
    });
  }
  if (wanted.includes("recent_orders")) {
    const page = await listOrders(db, orgId, { ...p, customer: null, product: null }, null, 5);
    out.set("recent_orders", {
      panel: "recent_orders",
      component: "table",
      title: `Latest orders, ${period.label}`,
      columns: [
        { key: "order_ref", label: "Order", format: "text" },
        { key: "date", label: "Date", format: "text" },
        { key: "customer", label: "Customer", format: "text" },
        { key: "total", label: "Total", format: "money" },
      ],
      rows: page.orders.map((o) => ({ order_ref: o.order_ref, date: o.date, customer: o.customer, total: o.total })),
      note: page.matching ? `${page.matching.orders} order(s) in the period; list_orders pages through them all.` : null,
    });
  }
  return out;
}

/** The person's own imports and the reports they may see (Neon, same transaction). */
export async function workPanels(db: Db, orgId: string, wanted: PanelName[], viewer: { userId: string; isAdmin: boolean }): Promise<Map<PanelName, Panel>> {
  const out = new Map<PanelName, Panel>();
  if (wanted.includes("imports")) {
    const imports = await importStatus(db, orgId, viewer.userId, null, 3);
    out.set("imports", {
      panel: "imports",
      component: "status_list",
      title: "Your latest imports",
      items: imports.map((i) => ({
        title: `Import started ${i.started_at.slice(0, 16).replace("T", " ")}`,
        state: i.state,
        detail: `${i.rows.imported} of ${i.rows.total} row(s) imported into ${i.orders_created} order(s), ${i.rows.failed} failed, ${i.rows.waiting} waiting.`,
      })),
      empty: "You haven't started any imports yet. bulk_import_orders starts one.",
    });
  }
  if (wanted.includes("reports")) {
    const rows = (await listReports(db, orgId, viewer, 3)).filter((r) => canSee(r, viewer));
    out.set("reports", {
      panel: "reports",
      component: "status_list",
      title: "Sales reports",
      items: rows.map((r) => ({
        title: r.kind === "year_end" ? `Year-end report ${r.year}` : `Report ${r.period.from} to ${r.period.to}`,
        // The state as recorded; get_report_status also asks the Workflow.
        state: r.state.replaceAll("_", " "),
        detail: r.state === "building" ? `${r.orders_read} order(s) read so far.` : r.orders_total !== null ? `${r.orders_total} order(s) in the period.` : "",
      })),
      empty: "There are no sales reports you can see yet. start_year_end_report starts one.",
    });
  }
  return out;
}

/** The user's own draft, from their Durable Object (never copied into Neon or KV). */
export function draftPanel(draft: Draft | null): Panel {
  const lines = draft?.lines ?? [];
  return {
    panel: "my_draft",
    component: "table",
    title: draft?.customer ? `Your draft order for ${draft.customer.name}` : "Your draft order",
    columns: [
      { key: "product", label: "Product", format: "text" },
      { key: "quantity", label: "Qty", format: "count" },
      { key: "line_total", label: "Estimated", format: "money" },
    ],
    rows: lines.map((l) => ({ product: l.product, quantity: l.quantity, line_total: Math.round(l.quantity * l.list_price * 100) / 100 })),
    note: draft && lines.length
      ? `Estimated total ${estimatedTotal(draft).toFixed(2)}. submit_draft saves it as an order.`
      : "Your draft is empty. add_to_draft starts one.",
  };
}

// ---------------------------------------------------------------------------
// The text the model reads (hosts without screens show only this)

const money = (n: number) => n.toFixed(2);

export function dashboardText(d: Dashboard): string {
  const parts = d.panels.map((p) => {
    switch (p.component) {
      case "kpi_cards":
        return `${p.title} (${d.currency}):\n` +
          p.cards.map((c) => {
            const v = c.format === "money" ? money(c.value) : String(c.value);
            const was = c.previous === null ? "" : ` (period before: ${c.format === "money" ? money(c.previous) : c.previous})`;
            return `- ${c.label}: ${v}${was}`;
          }).join("\n");
      case "bar_chart":
        return `${p.title} (${d.currency}):\n` +
          (p.bars.length ? p.bars.map((b) => `- ${b.label}: ${money(b.value)}${b.projected ? " (projected)" : ""}`).join("\n") : "- no sales in this period") +
          (p.note ? `\n${p.note}` : "");
      case "table":
        return `${p.title}:\n` +
          (p.rows.length ? p.rows.map((r) => "- " + p.columns.map((c) => `${c.label} ${r[c.key] ?? ""}`).join(", ")).join("\n") : "- none") +
          (p.note ? `\n${p.note}` : "");
      case "status_list":
        return `${p.title}:\n` + (p.items.length ? p.items.map((i) => `- ${i.title}: ${i.state}. ${i.detail}`).join("\n") : `- ${p.empty}`);
    }
  });
  return `${d.title} (${d.period.label}). Names below are the company's own data.\n\n${parts.join("\n\n")}`;
}
