// Step 09: the MCP Apps side of the server, tested through /mcp like a host.
//
// 1. Linking: the three tools name a ui:// widget, and each widget is served
//    as a self-contained MCP Apps page.
// 2. The text answer behind every screen: each tool is still complete without
//    its widget (book lesson 20.9).
// 3. The contract: real results have every field the widgets read
//    (widgets/shared/types.ts), so the screens and the server can't drift.
// 4. What the widgets do through the host: load more orders, switch the
//    chart, save an order from the form. A widget's call is an ordinary
//    tools/call with the user's own token, so the company is checked again.
import { beforeAll, describe, expect, it } from "vitest";
import { asOwner, seedDemoSales, signUpAndConnect, type Connected } from "../helpers.js";

const MCP_APP_MIME = "text/html;profile=mcp-app";
const LINKS = {
  list_orders: "ui://stockroom/orders-table.html",
  get_sales_summary: "ui://stockroom/sales-chart.html",
  open_order_form: "ui://stockroom/order-form.html",
  // Step 14: the report task's screen.
  generate_sales_report: "ui://stockroom/task-status.html",
  // Step 19: the dashboard.
  show_sales_dashboard: "ui://stockroom/sales-dashboard.html",
};

describe("widgets: tools linked to ui:// pages", () => {
  let ali: Connected;
  beforeAll(async () => {
    ali = await signUpAndConnect("Ali");
    await seedDemoSales(ali.orgId);
  });

  it("links exactly five tools to a widget, and each link points at a listed resource", async () => {
    const tools = (await ali.rpc("tools/list")).result.tools as { name: string; _meta?: { ui?: { resourceUri?: string } } }[];
    const linked = Object.fromEntries(tools.filter((t) => t._meta?.ui?.resourceUri).map((t) => [t.name, t._meta!.ui!.resourceUri]));
    expect(linked).toEqual(LINKS);
    const resources = (await ali.rpc("resources/list")).result.resources as { uri: string; mimeType: string }[];
    for (const uri of Object.values(LINKS)) {
      expect(resources.find((r) => r.uri === uri)?.mimeType, uri).toBe(MCP_APP_MIME);
    }
  });

  it("leaves create_order callable by the model and by the form", async () => {
    const tools = (await ali.rpc("tools/list")).result.tools as { name: string; _meta?: { ui?: { visibility?: string[] } } }[];
    const create = tools.find((t) => t.name === "create_order")!;
    // No visibility list means both: the model may call it, and so may a widget.
    expect(create._meta?.ui?.visibility ?? ["model", "app"]).toEqual(expect.arrayContaining(["model", "app"]));
  });

  it("serves each widget as one self-contained HTML page with no outside domain", async () => {
    for (const uri of Object.values(LINKS)) {
      const { result } = await ali.rpc("resources/read", { uri });
      const [page] = result.contents;
      expect(page.uri).toBe(uri);
      expect(page.mimeType).toBe(MCP_APP_MIME);
      expect(page.text).toMatch(/^<!doctype html>/i);
      expect(page.text).toContain('<div id="root"></div>');
      // Inlined, not loaded: no script, stylesheet or image from a URL.
      expect(page.text, uri).not.toMatch(/<(script|link|img)\b[^>]*\b(src|href)=["'](?!data:)/i);
      // It asks for no network or frame domains: the sandbox's default
      // (block everything) stands, and data only comes through the host.
      expect(page._meta?.ui?.csp, uri).toBeUndefined();
      // Small enough to send on every read (payload budget).
      expect(page.text.length, uri).toBeLessThan(600 * 1024);
    }
  });

  it("answers a read of a widget that doesn't exist with an error, not a page", async () => {
    const res = await ali.rpc("resources/read", { uri: "ui://stockroom/admin-panel.html" });
    expect(res.result).toBeUndefined();
    expect(res.error).toBeDefined();
  });
});

describe("widgets: a text answer behind every screen", () => {
  let ali: Connected;
  beforeAll(async () => {
    ali = await signUpAndConnect("Ali");
    await seedDemoSales(ali.orgId);
  });

  it("each linked tool returns text a host without MCP Apps can show, plus the structured data", async () => {
    const orders = await ali.call("list_orders", { limit: 5 });
    expect(orders.content[0].text).toMatch(/order\(s\) match/);
    expect(orders.content[0].text).toContain(orders.structuredContent.orders[0].order_ref);

    const summary = await ali.call("get_sales_summary", { by: "month" });
    expect(summary.content[0].text).toMatch(/^\d+ order\(s\), revenue PKR/);

    const form = await ali.call("open_order_form");
    expect(form.isError).toBeFalsy();
    expect(form.content[0].text).toMatch(/^The order form is ready with \d+ customer\(s\) and \d+ product\(s\)/);
    // The fallback tells the model what to do where no form appears.
    expect(form.content[0].text).toMatch(/If the form doesn't show in this app, ask the user .* then call create_order\./);
    expect(form.content[0].text).toContain("Karachi Foods");
    expect(form.content[0].text).toContain("Cooking Oil 5L");
  });

  it("open_order_form says clearly when there is nothing to order yet", async () => {
    const empty = await signUpAndConnect("Newcomer");
    const form = await empty.call("open_order_form");
    expect(form.isError).toBe(true);
    expect(form.content[0].text).toMatch(/no customers or no products yet/);
  });

  it("the descriptions tell the model which screen each tool shows", async () => {
    const tools = (await ali.rpc("tools/list")).result.tools as { name: string; description: string }[];
    const describe = (name: string) => tools.find((t) => t.name === name)!.description;
    expect(describe("list_orders")).toMatch(/orders table/);
    expect(describe("get_sales_summary")).toMatch(/bar chart/);
    expect(describe("open_order_form")).toMatch(/order-entry form/);
    // And when NOT to open the form.
    expect(describe("open_order_form")).toMatch(/call create_order directly instead/);
  });
});

describe("widgets: the contract between results and screens", () => {
  let ali: Connected;
  beforeAll(async () => {
    ali = await signUpAndConnect("Ali");
    await seedDemoSales(ali.orgId);
  });

  it("list_orders has every field the orders table reads", async () => {
    const { structuredContent: page } = await ali.call("list_orders", { limit: 3 });
    expect(Object.keys(page).sort()).toEqual(["matching", "next_cursor", "orders"]);
    expect(page.orders[0]).toEqual({
      order_ref: expect.any(String), date: expect.any(String), customer: expect.any(String), lines: expect.any(Number), total: expect.any(Number),
    });
    expect(page.matching).toEqual({ orders: expect.any(Number), revenue: expect.any(Number) });
  });

  it("get_sales_summary has a label column named after `by`, and revenue and orders, for every breakdown", async () => {
    for (const by of ["month", "product", "customer"]) {
      const { structuredContent: s } = await ali.call("get_sales_summary", { by });
      expect(s).toMatchObject({ by, currency: expect.any(String), sales_threshold: expect.any(Number), period: { from: null, to: null } });
      expect(s.totals).toEqual({ orders: expect.any(Number), revenue: expect.any(Number), average_order_value: expect.any(Number) });
      expect(s.rows.length, by).toBeGreaterThan(0);
      for (const row of s.rows) {
        expect(typeof row[by], by).toBe("string");
        expect(typeof row.revenue, by).toBe("number");
      }
    }
  });

  it("open_order_form has customers with email and products with a numeric list price", async () => {
    const { structuredContent: o } = await ali.call("open_order_form");
    expect(o.more_customers).toBe(false);
    expect(o.more_products).toBe(false);
    expect(o.customers[0]).toEqual({ name: expect.any(String), email: expect.stringContaining("@"), city: expect.any(String) });
    expect(o.products[0]).toEqual({ name: expect.any(String), list_price: expect.any(Number) });
  });
});

describe("widgets: what a widget does through the host", () => {
  let ali: Connected;
  let sara: Connected;
  beforeAll(async () => {
    ali = await signUpAndConnect("Ali");
    sara = await signUpAndConnect("Sara");
    await seedDemoSales(ali.orgId);
    await seedDemoSales(sara.orgId);
  });

  it("the orders table's Load more: the model's filters plus next_cursor give the next page, with no repeats", async () => {
    const input = { from: "2026-01-01", limit: 2 };
    const first = (await ali.call("list_orders", input)).structuredContent;
    expect(first.next_cursor).not.toBeNull();
    const second = (await ali.call("list_orders", { ...input, cursor: first.next_cursor })).structuredContent;
    expect(second.orders).toHaveLength(2);
    const refs = [...first.orders, ...second.orders].map((o: { order_ref: string }) => o.order_ref);
    expect(new Set(refs).size).toBe(4);
    // Still inside the model's filter.
    for (const o of second.orders) expect(o.date >= "2026-01-01").toBe(true);
  });

  it("the chart's breakdown buttons: the same period, a different `by`", async () => {
    const byMonth = (await ali.call("get_sales_summary", { by: "month", from: "2026-01-01", to: "2026-06-30" })).structuredContent;
    const byProduct = (await ali.call("get_sales_summary", { by: "product", from: "2026-01-01", to: "2026-06-30" })).structuredContent;
    expect(byProduct.by).toBe("product");
    expect(byProduct.period).toEqual(byMonth.period);
    expect(byProduct.totals).toEqual(byMonth.totals);
  });

  it("the form's Save: create_order with a customer and products picked from open_order_form", async () => {
    const options = (await ali.call("open_order_form")).structuredContent;
    const customer = options.customers[0];
    const [p1, p2] = options.products;
    const saved = await ali.call("create_order", { customer: customer.email, items: [{ product: p1.name, quantity: 2 }, { product: p2.name, quantity: 1 }] });
    expect(saved.isError).toBeFalsy();
    const { order } = saved.structuredContent;
    expect(order.customer).toBe(customer.name);
    // Priced by the server from the list price, not by the page.
    expect(order.total).toBeCloseTo(p1.list_price * 2 + p2.list_price, 2);
    // It is Ali's company's order: Ali can read it, Sara's company can't.
    expect((await ali.call("get_order", { order_ref: order.order_ref })).isError).toBeFalsy();
    const other = await sara.call("get_order", { order_ref: order.order_ref });
    expect(JSON.stringify(other)).not.toContain(customer.email);
  });

  it("the form can't reach another company: Sara's own customer is in her form, not Ali's, and Ali can't order for it", async () => {
    await asOwner(sara.orgId, "INSERT INTO customers (org_id, name, email, city) VALUES ($1, 'Sara Only Traders', 'only-sara@example.test', 'Sukkur')", [sara.orgId]);
    const saraForm = JSON.stringify((await sara.call("open_order_form")).structuredContent);
    const aliForm = JSON.stringify((await ali.call("open_order_form")).structuredContent);
    expect(saraForm).toContain("only-sara@example.test");
    expect(aliForm).not.toContain("only-sara@example.test");
    // A page edited to send Sara's customer anyway is refused by the server.
    const res = await ali.call("create_order", { customer: "only-sara@example.test", items: [{ product: "Cooking Oil 5L", quantity: 1 }] });
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toMatch(/^No customer "only-sara@example.test" in your company/);
  });

  it("a server-side refusal reaches the form as words it can show", async () => {
    const res = await ali.call("create_order", { customer: "Karachi Foods", items: [{ product: "Unicorn Milk", quantity: 1 }] });
    expect(res.isError).toBe(true);
    expect(res.content[0].type).toBe("text");
    expect(res.content[0].text).toMatch(/No product called "Unicorn Milk"/);
  });
});
