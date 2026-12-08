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
import type { OrderFormOptions, SalesSummary } from "../../widgets/shared/types.ts";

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
