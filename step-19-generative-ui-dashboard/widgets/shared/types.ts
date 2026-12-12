// The shapes of the tool results each widget reads. They mirror the output
// schemas in src/ (orders.ts, order-form.ts and the get_sales_summary tool in
// index.ts); test/widgets/resources.test.ts checks that real results from the
// server have every field the widgets read, so the two can't drift apart.

export interface OrderSummary {
  order_ref: string;
  date: string;
  customer: string;
  lines: number;
  total: number;
}

/** list_orders' structured result. */
export interface OrdersPage {
  orders: OrderSummary[];
  next_cursor: string | null;
  matching: { orders: number; revenue: number } | null;
}

export type SummaryBy = "month" | "product" | "customer";

/** get_sales_summary's structured result. */
export interface SalesSummary {
  by: SummaryBy;
  currency: string;
  sales_threshold: number;
  period: { from: string | null; to: string | null };
  totals: { orders: number; revenue: number; average_order_value: number };
  rows: Record<string, string | number | null>[];
}

/** open_order_form's structured result. */
export interface OrderFormOptions {
  customers: { name: string; email: string; city: string }[];
  products: { name: string; list_price: number }[];
  more_customers: boolean;
  more_products: boolean;
}

/** create_order's structured result. */
export interface CreatedOrder {
  order: {
    order_ref: string;
    date: string;
    customer: string;
    customer_email: string;
    city: string;
    lines: { product: string; quantity: number; unit_price: number; line_total: number }[];
    total: number;
  };
}

/** What create_order takes, as the form sends it. */
export interface NewOrderInput {
  customer: string;
  ordered_on?: string;
  items: { product: string; quantity: number }[];
}

/** A tool call from inside a widget: the data, or the server's own error text. */
export type CallOutcome<T> = { ok: true; data: T } | { ok: false; message: string };

// Step 14: the TaskStatus widget (generate_sales_report and get_report_status).

export interface ReportLine {
  name: string;
  orders: number;
  units: number;
  revenue: number;
}

/** A finished report (ReportSchema in src/reports.ts). */
export interface SalesReport {
  year: number;
  period?: { from: string; to: string };
  orders: number;
  units: number;
  revenue: number;
  by_month: { month: string; orders: number; revenue: number }[];
  top_products: ReportLine[];
  top_customers: ReportLine[];
  products_sold: number;
  customers_buying: number;
}

/** One entry of get_report_status' structured result. */
export interface ReportStatus {
  report_id: string;
  kind: "year_end" | "task";
  period: { from: string; to: string };
  orders_total: number | null;
  year: number;
  state: string;
  current_step: string;
  pages_read: number;
  orders_read: number;
  problem: { step: string; reason: string; next: string } | null;
  report: SalesReport | null;
}

/**
 * What opens the widget: generate_sales_report's result (started, or a size
 * to confirm first), or a finished task's result (with the report).
 */
export interface ReportTaskResult {
  started?: boolean;
  report_id?: string;
  state?: string;
  period: { from: string; to: string };
  months?: number;
  orders?: number;
  report?: SalesReport;
}

// Step 19: show_sales_dashboard's structured result (DashboardSchema in
// src/dashboard.ts). Each panel names the library component that draws it.

export type CellValue = string | number | null;

export interface KpiCard {
  label: string;
  value: number;
  format: "money" | "count";
  previous: number | null;
}

export interface ChartBar {
  label: string;
  value: number;
  projected: boolean;
}

export interface TableColumn {
  key: string;
  label: string;
  format: "text" | "money" | "count";
}

export interface StatusItem {
  title: string;
  state: string;
  detail: string;
}

interface PanelBase {
  panel: string;
  title: string;
}

export type DashboardPanel =
  | (PanelBase & { component: "kpi_cards"; cards: KpiCard[] })
  | (PanelBase & { component: "bar_chart"; bars: ChartBar[]; note: string | null })
  | (PanelBase & { component: "table"; columns: TableColumn[]; rows: Record<string, CellValue>[]; note: string | null })
  | (PanelBase & { component: "status_list"; items: StatusItem[]; empty: string });

export type PeriodPreset = "this_month" | "last_month" | "this_quarter" | "last_quarter" | "year_to_date" | "last_year" | "all_time";

export interface SalesDashboard {
  title: string;
  currency: string;
  preset: PeriodPreset;
  period: { label: string; from: string | null; to: string | null };
  panels: DashboardPanel[];
}
