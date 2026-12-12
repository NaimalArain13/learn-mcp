// Sample results for the test host: the same shapes the server returns (see
// widgets/shared/types.ts). One customer name holds HTML on purpose, to see
// that the widget shows it as text.
import type { CreatedOrder, OrderFormOptions, OrdersPage, SalesSummary, SummaryBy, ReportStatus, PeriodPreset, SalesDashboard } from "../shared/types.ts";

export const ORDERS_PAGE_1: OrdersPage = {
  orders: [
    { order_ref: "SR-000120", date: "2026-11-28", customer: "Karachi Foods", lines: 3, total: 18450 },
    { order_ref: "SR-000119", date: "2026-11-26", customer: "Lahore Mart", lines: 1, total: 2695 },
    { order_ref: "SR-000118", date: "2026-11-20", customer: `<img src=x onerror=alert(1)> Traders`, lines: 2, total: 7300 },
  ],
  next_cursor: "page-2",
  matching: { orders: 5, revenue: 36945 },
};

export const ORDERS_PAGE_2: OrdersPage = {
  orders: [
    { order_ref: "SR-000117", date: "2026-11-11", customer: "Quetta Wholesale", lines: 4, total: 6100 },
    { order_ref: "SR-000116", date: "2026-11-02", customer: "Karachi Foods", lines: 1, total: 2400 },
  ],
  next_cursor: null,
  matching: null,
};

const ROWS: Record<SummaryBy, SalesSummary["rows"]> = {
  month: ["2026-01", "2026-02", "2026-03", "2026-04", "2026-05", "2026-06", "2026-07", "2026-08", "2026-09", "2026-10", "2026-11"].map((month, i) => ({
    month,
    orders: 8 + ((i * 5) % 7),
    revenue: 120000 + ((i * 37000) % 90000),
  })),
  product: [
    { product: "Basmati Rice 5kg", category: "Grains", units: 210, revenue: 565950 },
    { product: "Cooking Oil 5L", category: "Oil", units: 180, revenue: 432000 },
    { product: "Sugar 10kg", category: "Baking", units: 95, revenue: 190000 },
    { product: "Atta 20kg", category: "Grains", units: 60, revenue: 150000 },
  ],
  customer: [
    { customer: "Karachi Foods", city: "Karachi", orders: 31, revenue: 610000 },
    { customer: "Lahore Mart", city: "Lahore", orders: 22, revenue: 402000 },
    { customer: "Quetta Wholesale", city: "Quetta", orders: 9, revenue: 151000 },
  ],
};

export function summary(by: SummaryBy): SalesSummary {
  return {
    by,
    currency: "PKR",
    sales_threshold: 180000,
    period: { from: "2026-01-01", to: "2026-11-30" },
    totals: { orders: 112, revenue: 1337950, average_order_value: 11946 },
    rows: ROWS[by],
  };
}

export const FORM_OPTIONS: OrderFormOptions = {
  customers: [
    { name: "Karachi Foods", email: "orders@karachifoods.pk", city: "Karachi" },
    { name: "Lahore Mart", email: "buying@lahoremart.pk", city: "Lahore" },
  ],
  products: [
    { name: "Basmati Rice 5kg", list_price: 2695 },
    { name: "Cooking Oil 5L", list_price: 2400 },
    { name: "Sugar 10kg", list_price: 2000 },
  ],
  more_customers: false,
  more_products: false,
};

export function created(args: { customer: string; items: { product: string; quantity: number }[] }): CreatedOrder {
  const c = FORM_OPTIONS.customers.find((x) => x.email === args.customer) ?? FORM_OPTIONS.customers[0]!;
  const lines = args.items.map((i) => {
    const unit = FORM_OPTIONS.products.find((p) => p.name === i.product)?.list_price ?? 0;
    return { product: i.product, quantity: i.quantity, unit_price: unit, line_total: unit * i.quantity };
  });
  return {
    order: {
      order_ref: "SR-000121",
      date: new Date().toISOString().slice(0, 10),
      customer: c.name,
      customer_email: c.email,
      city: c.city,
      lines,
      total: lines.reduce((s, l) => s + l.line_total, 0),
    },
  };
}

// Step 14: the TaskStatus widget. Each get_report_status call reads one more
// page, then the report is ready.
export const REPORT_PERIOD = { from: "2025-07", to: "2026-06" };
export function reportStatus(call: number): ReportStatus {
  const total = 1180;
  const read = Math.min(total, call * 250);
  const ready = read >= total;
  const by_month = ["2025-07", "2025-08", "2025-09", "2025-10", "2025-11", "2025-12", "2026-01", "2026-02", "2026-03", "2026-04", "2026-05", "2026-06"].map((month, i) => ({
    month,
    orders: 80 + i * 3,
    revenue: 400_000 + i * 25_000,
  }));
  return {
    report_id: "6b1f2c4e-0000-4000-8000-000000000001",
    kind: "task",
    period: REPORT_PERIOD,
    orders_total: total,
    year: 2025,
    state: ready ? "ready" : "building",
    current_step: ready ? "finished" : `reading orders, page ${call + 1}`,
    pages_read: call,
    orders_read: read,
    problem: null,
    report: ready
      ? {
          year: 2025,
          period: REPORT_PERIOD,
          orders: total,
          units: 9_400,
          revenue: by_month.reduce((s, m) => s + m.revenue, 0),
          by_month,
          top_products: [{ name: "Cooking Oil 5L", orders: 300, units: 900, revenue: 1_890_000 }],
          top_customers: [{ name: "Karachi Foods", orders: 120, units: 2_000, revenue: 1_200_000 }],
          products_sold: 24,
          customers_buying: 18,
        }
      : null,
  };
}

// Step 19: a dashboard for "how did we do last quarter?". One name holds
// page code on purpose: the table must show it as text, never run it.
export function dashboardSample(preset: PeriodPreset = "last_quarter"): SalesDashboard {
  return {
    title: "Sales dashboard",
    currency: "PKR",
    preset,
    period: { label: preset === "last_quarter" ? "Q3 2026" : "Q4 2026 so far", from: "2026-07-01", to: "2026-09-30" },
    panels: [
      {
        panel: "kpis",
        component: "kpi_cards",
        title: "Sales, Q3 2026",
        cards: [
          { label: "Revenue", value: 1_284_500, format: "money", previous: 1_102_300 },
          { label: "Orders", value: 96, format: "count", previous: 104 },
          { label: "Average order", value: 13_380.21, format: "money", previous: 10_599.04 },
        ],
      },
      {
        panel: "forecast",
        component: "bar_chart",
        title: "Revenue trend and 3-month forecast",
        bars: [
          { label: "2026-04", value: 380_000, projected: false },
          { label: "2026-05", value: 395_500, projected: false },
          { label: "2026-06", value: 402_000, projected: false },
          { label: "2026-07", value: 410_000, projected: false },
          { label: "2026-08", value: 431_000, projected: false },
          { label: "2026-09", value: 443_500, projected: false },
          { label: "2026-10", value: 452_100, projected: true },
          { label: "2026-11", value: 464_800, projected: true },
          { label: "2026-12", value: 477_500, projected: true },
        ],
        note: "Projected bars continue a straight-line trend. It is a trend, not a promise.",
      },
      {
        panel: "recent_orders",
        component: "table",
        title: "Latest orders, Q3 2026",
        columns: [
          { key: "order_ref", label: "Order", format: "text" },
          { key: "customer", label: "Customer", format: "text" },
          { key: "total", label: "Total", format: "money" },
        ],
        rows: [
          { order_ref: "SR-10612", customer: "Lahore Mega Retail", total: 18_250 },
          { order_ref: "SR-10611", customer: "<img src=x onerror=alert(1)> Traders", total: 7_400 },
        ],
        note: null,
      },
      {
        panel: "imports",
        component: "status_list",
        title: "Your latest imports",
        items: [{ title: "Import started 2026-09-28 10:15", state: "finished", detail: "48 of 50 row(s) imported into 12 order(s), 2 failed, 0 waiting." }],
        empty: "You haven't started any imports yet.",
      },
    ],
  };
}
