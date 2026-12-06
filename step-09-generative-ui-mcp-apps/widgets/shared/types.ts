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
