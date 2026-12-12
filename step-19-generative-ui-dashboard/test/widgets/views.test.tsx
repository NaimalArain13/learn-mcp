// Step 09: the widgets' screens on their own, with sample results (book: MCP
// Apps field guide F1, testing a page). Each view is a pure React component,
// so it renders here to HTML without a host, and every state can be checked:
// loading, error, empty and full.
//
// This file is type-checked with the widgets (widgets/tsconfig.json, which has
// the browser's DOM types), not with the server's tests.
import { createElement } from "react";
import { renderToString } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { OrdersTable, type OrdersTableProps } from "../../widgets/orders-table/OrdersTable.tsx";
import { SalesChart, toBars } from "../../widgets/sales-chart/SalesChart.tsx";
import { OrderForm, formProblem } from "../../widgets/order-form/OrderForm.tsx";
import { TaskStatus, percentDone, type TaskStatusProps } from "../../widgets/task-status/TaskStatus.tsx";
import type { OrderFormOptions, ReportStatus, SalesSummary } from "../../widgets/shared/types.ts";

const HOSTILE = `<img src=x onerror=alert(1)>`;
const noop = () => {};
// React marks text boundaries with <!-- --> in server HTML; drop them to read the text.
const plain = (html: string) => html.replaceAll("<!-- -->", "");
const notSaved = async () => ({ ok: false as const, message: "not saved in this test" });

const table = (props: Partial<OrdersTableProps>) =>
  renderToString(
    createElement(OrdersTable, { orders: [], matching: null, hasMore: false, loadingMore: false, error: null, onLoadMore: noop, onAskAbout: noop, ...props }),
  );

const summary = (over: Partial<SalesSummary> = {}): SalesSummary => ({
  by: "month",
  currency: "PKR",
  sales_threshold: 0,
  period: { from: null, to: null },
  totals: { orders: 3, revenue: 6000, average_order_value: 2000 },
  rows: [
    { month: "2026-01", orders: 1, revenue: 1000 },
    { month: "2026-02", orders: 2, revenue: 5000 },
  ],
  ...over,
});

const options: OrderFormOptions = {
  customers: [{ name: "Karachi Foods", email: "orders@karachifoods.pk", city: "Karachi" }],
  products: [{ name: "Cooking Oil 5L", list_price: 2100 }],
  more_customers: false,
  more_products: false,
};

describe("views: OrdersTable", () => {
  it("shows loading, then the rows, the match line and Load more", () => {
    expect(table({ orders: null })).toContain("Loading orders");
    const html = table({
      orders: [{ order_ref: "SR-000101", date: "2026-11-02", customer: "Karachi Foods", lines: 2, total: 4200 }],
      matching: { orders: 9, revenue: 50000 },
      hasMore: true,
    });
    expect(html).toContain("SR-000101");
    expect(html).toContain("Karachi Foods");
    expect(html).toMatch(/9 order\(s\) match/);
    expect(html).toContain("Load more orders");
  });

  it("shows the empty state, and an error in place of the data", () => {
    expect(table({ orders: [] })).toContain("No orders match");
    expect(table({ orders: null, error: "The sales database didn't answer just now." })).toMatch(/role="alert"[^>]*>The sales database didn&#x27;t answer/);
  });

  it("renders a customer name that holds HTML as text, never as markup", () => {
    const html = table({ orders: [{ order_ref: "SR-1", date: "2026-11-02", customer: HOSTILE, lines: 1, total: 1 }] });
    expect(html).not.toContain("<img");
    expect(html).toContain("&lt;img src=x onerror=alert(1)&gt;");
  });
});

describe("views: SalesChart", () => {
  it("turns each breakdown's rows into bars labelled by that column", () => {
    expect(toBars(summary())).toEqual([
      { label: "2026-01", revenue: 1000, orders: 1 },
      { label: "2026-02", revenue: 5000, orders: 2 },
    ]);
    const byProduct = summary({ by: "product", rows: [{ product: "Cooking Oil 5L", category: "Oil", units: 4, revenue: 8400 }] });
    expect(toBars(byProduct)).toEqual([{ label: "Cooking Oil 5L", revenue: 8400, orders: null }]);
  });

  it("draws one bar per row, a table view, and the totals", () => {
    const html = renderToString(createElement(SalesChart, { summary: summary(), loading: false, error: null, onChangeBy: noop }));
    expect(html.match(/<path /g)).toHaveLength(2);
    expect(html).toContain("Show as a table");
    expect(plain(html)).toContain("Revenue by month (PKR)");
    expect(html).toMatch(/role="img"/);
    // The current breakdown is marked as pressed, for screen readers too.
    expect(html).toMatch(/aria-pressed="true"[^>]*>Month</);
  });

  it("draws the company's threshold line by month only", () => {
    const withLine = renderToString(createElement(SalesChart, { summary: summary({ sales_threshold: 3000 }), loading: false, error: null, onChangeBy: noop }));
    expect(withLine).toContain("Your threshold");
    const byCustomer = summary({ by: "customer", sales_threshold: 3000, rows: [{ customer: "Karachi Foods", city: "Karachi", orders: 3, revenue: 6000 }] });
    expect(renderToString(createElement(SalesChart, { summary: byCustomer, loading: false, error: null, onChangeBy: noop }))).not.toContain("Your threshold");
  });

  it("shows no sales, loading and errors in words, and escapes labels", () => {
    expect(renderToString(createElement(SalesChart, { summary: summary({ rows: [] }), loading: false, error: null, onChangeBy: noop }))).toContain("No sales in this period yet.");
    expect(renderToString(createElement(SalesChart, { summary: null, loading: false, error: null, onChangeBy: noop }))).toContain("Loading the sales summary");
    const hostile = summary({ by: "customer", rows: [{ customer: HOSTILE, city: "X", orders: 1, revenue: 10 }] });
    const html = renderToString(createElement(SalesChart, { summary: hostile, loading: false, error: null, onChangeBy: noop }));
    expect(html).not.toContain("<img");
  });
});

describe("views: OrderForm", () => {
  const today = "2026-12-06";

  it("explains what is missing before calling the server", () => {
    expect(formProblem("", [{ product: "A", quantity: 1 }], today, today)).toBe("Choose a customer.");
    expect(formProblem("c@x.pk", [{ product: "", quantity: 1 }], today, today)).toBe("Add at least one product.");
    expect(formProblem("c@x.pk", [{ product: "A", quantity: 1 }, { product: "a", quantity: 2 }], today, today)).toMatch(/Each product may appear once/);
    expect(formProblem("c@x.pk", [{ product: "A", quantity: 0 }], today, today)).toMatch(/whole number from 1 to 10,000/);
    expect(formProblem("c@x.pk", [{ product: "A", quantity: 1.5 }], today, today)).toMatch(/whole number/);
    expect(formProblem("c@x.pk", [{ product: "A", quantity: 1 }], "2026-12-07", today)).toMatch(/can't be in the future/);
    expect(formProblem("c@x.pk", [{ product: "A", quantity: 1 }], today, today)).toBeNull();
  });

  it("offers the company's customers and products, and says nothing is saved yet", () => {
    const html = renderToString(createElement(OrderForm, { options, error: null, today, onSubmit: notSaved }));
    expect(html).toContain('value="orders@karachifoods.pk"');
    expect(plain(html)).toContain("Karachi Foods (Karachi)");
    expect(html).toContain("Cooking Oil 5L");
    expect(html).toContain("Nothing is saved until you press Save order.");
    expect(html).toMatch(/max="2026-12-06"/);
  });

  it("shows loading and errors, and escapes product names", () => {
    expect(renderToString(createElement(OrderForm, { options: null, error: null, today, onSubmit: notSaved }))).toContain("Loading your customers");
    const hostile = { ...options, products: [{ name: HOSTILE, list_price: 1 }] };
    const html = renderToString(createElement(OrderForm, { options: hostile, error: null, today, onSubmit: notSaved }));
    expect(html).not.toContain("<img");
  });
});

describe("views: no widget writes HTML from data", () => {
  it("no widget source uses dangerouslySetInnerHTML or innerHTML", () => {
    const sources = import.meta.glob("../../widgets/**/*.{ts,tsx}", { query: "?raw", import: "default", eager: true }) as Record<string, string>;
    expect(Object.keys(sources).length).toBeGreaterThanOrEqual(9);
    for (const [file, text] of Object.entries(sources)) {
      expect(text, file).not.toMatch(/dangerouslySetInnerHTML|\.innerHTML\s*=/);
    }
  });
});

// Step 14: the TaskStatus screen.
describe("views: TaskStatus", () => {
  const status = (over: Partial<ReportStatus> = {}): ReportStatus => ({
    report_id: "6b1f2c4e-0000-4000-8000-000000000001",
    kind: "task",
    period: { from: "2025-07", to: "2026-12" },
    orders_total: 1180,
    year: 2025,
    state: "building",
    current_step: "reading orders, page 3",
    pages_read: 2,
    orders_read: 500,
    problem: null,
    report: null,
    ...over,
  });
  const view = (props: Partial<TaskStatusProps>) => plain(renderToString(createElement(TaskStatus, { status: null, confirm: null, error: null, ...props })));

  it("shows real progress while building (orders read of the period's total), and stops showing it when done", () => {
    expect(view({})).toContain("Starting the report");
    const html = view({ status: status() });
    expect(html).toContain("2025-07 to 2026-12");
    expect(html).toMatch(/aria-valuenow="42"/);
    expect(html).toMatch(/500 of 1,?180 orders \(42%\)/);
    expect(percentDone(status({ orders_total: null }))).toBeNull();
    expect(percentDone(status({ orders_total: 0, orders_read: 0 }))).toBe(100);
  });

  it("shows the finished report, a cancelled reason, a size to confirm, and never runs hostile text as HTML", () => {
    const report = {
      year: 2026,
      period: { from: "2026-01", to: "2026-02" },
      orders: 3,
      units: 7,
      revenue: 6000,
      by_month: [
        { month: "2026-01", orders: 1, revenue: 1000 },
        { month: "2026-02", orders: 2, revenue: 5000 },
      ],
      top_products: [{ name: HOSTILE, orders: 1, units: 2, revenue: 5000 }],
      top_customers: [{ name: "Karachi Foods", orders: 3, units: 7, revenue: 6000 }],
      products_sold: 1,
      customers_buying: 1,
    };
    const ready = view({ status: status({ state: "ready", report, period: { from: "2026-01", to: "2026-02" } }) });
    expect(ready).toContain("Revenue by month");
    expect(ready).toContain("Karachi Foods");
    expect(ready).not.toContain("progressbar");
    expect(ready).not.toContain(HOSTILE);
    const cancelled = view({ status: status({ state: "cancelled", problem: { step: "ended", reason: "Cancelled at your request.", next: "Ask again." } }) });
    expect(cancelled).toContain("Cancelled at your request.");
    expect(view({ confirm: { months: 18, orders: 1180, period: { from: "2025-07", to: "2026-12" } } })).toMatch(/Not started yet: 18 months, 1,?180 orders/);
  });
});

// Step 19: the widget library and the dashboard that composes it.
import { SalesDashboard } from "../../widgets/sales-dashboard/SalesDashboard.tsx";
import { changeLabel } from "../../widgets/library/KpiCards.tsx";
import { formatCell } from "../../widgets/library/DataTable.tsx";
import { dashboardSample } from "../../widgets/preview/samples.ts";
import type { SalesDashboard as DashboardData } from "../../widgets/shared/types.ts";

describe("dashboard view (widget library)", () => {
  const render = (dashboard: DashboardData | null, error: string | null = null) =>
    plain(renderToString(createElement(SalesDashboard, { dashboard, loading: false, error, onChangePeriod: noop })));

  it("draws every panel the server sent, with its component, and lights the period button", () => {
    const html = render(dashboardSample());
    expect(html).toContain("Q3 2026");
    expect(html).toContain('class="kpis"');
    expect(html).toContain("<svg");
    expect(html).toContain("<table");
    expect(html).toContain('class="status"');
    expect(html).toMatch(/aria-pressed="true"[^>]*>Last quarter/);
  });

  it("shows a name holding page code as text, never as an element", () => {
    const html = render(dashboardSample());
    expect(html).not.toContain(HOSTILE);
    expect(html).toContain("&lt;img src=x onerror=alert(1)&gt; Traders");
  });

  it("marks projected bars so a forecast never passes for real sales", () => {
    const html = render(dashboardSample());
    expect(html).toContain("2026-12 (projected)");
    expect(html).toMatch(/stroke-dasharray="4 3"/);
  });

  it("shows loading, then the server's error words", () => {
    expect(render(null)).toContain("Building your dashboard");
    expect(render(null, "The sales database didn't answer just now.")).toContain("The sales database didn&#x27;t answer just now.");
  });

  it("works out the KPI change from the two figures, and says when there is nothing to compare", () => {
    expect(changeLabel(110, 100)).toBe("+10.0%");
    expect(changeLabel(90, 100)).toBe("-10.0%");
    expect(changeLabel(5, 0)).toBe("new");
    expect(changeLabel(5, null)).toBeNull();
    expect(formatCell(null, "money")).toBe("");
  });
});
