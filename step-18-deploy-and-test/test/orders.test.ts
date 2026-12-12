// Tests for the production tools: list_orders (filters and cursor paging),
// get_order, get_sales_summary and create_order (validated, transactional).
// Every tool call goes through the HYPERDRIVE binding as the connector role,
// so row-level security is on for all of them.
import { beforeAll, describe, expect, it } from "vitest";
import { forTenant, type Db } from "../src/db.js";
import { INSERT_ORDER_ITEMS_SQL, createOrder } from "../src/orders.js";
import { asOwner, seedDemoSales, signUpAndConnect, type Connected } from "./helpers.js";

let ali: Connected;
beforeAll(async () => {
  ali = await signUpAndConnect("Ali");
  await seedDemoSales(ali.orgId);
});

async function orderCount(orgId: string): Promise<number> {
  const [row] = await asOwner<{ n: number }>(orgId, "SELECT count(*)::int AS n FROM orders WHERE org_id = $1", [orgId]);
  return row!.n;
}

describe("list_orders", () => {
  it("pages through every order exactly once, newest first", async () => {
    const total = await orderCount(ali.orgId);
    const first = await ali.call("list_orders", { limit: 50 });
    expect(first.isError).toBeFalsy();
    expect(first.structuredContent.matching.orders).toBe(total);

    const seen: string[] = [];
    const dates: string[] = [];
    let page = first.structuredContent;
    for (let calls = 1; ; calls++) {
      expect(page.orders.length).toBeLessThanOrEqual(50);
      seen.push(...page.orders.map((o: { order_ref: string }) => o.order_ref));
      dates.push(...page.orders.map((o: { date: string }) => o.date));
      if (!page.next_cursor) break;
      expect(calls).toBeLessThan(100);
      const next = await ali.call("list_orders", { limit: 50, cursor: page.next_cursor });
      // Totals only on the first page, to keep later pages small.
      expect(next.structuredContent.matching).toBeNull();
      page = next.structuredContent;
    }
    expect(seen).toHaveLength(total);
    expect(new Set(seen).size).toBe(total);
    expect([...dates].sort().reverse()).toEqual(dates);
  });

  it("keeps a page small: 20 orders by default, and the text says how to get more", async () => {
    const result = await ali.call("list_orders");
    expect(result.structuredContent.orders).toHaveLength(20);
    expect(result.content[0].text).toMatch(/call list_orders again with cursor/);
  });

  it("filters by customer, product and dates", async () => {
    const karachi = await ali.call("list_orders", { customer: "karachi", limit: 50 });
    expect(karachi.structuredContent.orders.length).toBeGreaterThan(0);
    for (const o of karachi.structuredContent.orders) expect(o.customer).toMatch(/Karachi/);

    const november = await ali.call("list_orders", { from: "2026-11-01", to: "2026-11-30", limit: 50 });
    for (const o of november.structuredContent.orders) expect(o.date >= "2026-11-01" && o.date <= "2026-11-30").toBe(true);

    const rice = await ali.call("list_orders", { product: "basmati", limit: 5 });
    const detail = await ali.call("get_order", { order_ref: rice.structuredContent.orders[0].order_ref });
    expect(detail.structuredContent.order.lines.some((l: { product: string }) => /Basmati/.test(l.product))).toBe(true);
  });

  it("treats % and _ in a filter as plain text, not wildcards", async () => {
    const result = await ali.call("list_orders", { customer: "%" });
    expect(result.structuredContent.orders).toEqual([]);
    expect(result.structuredContent.matching.orders).toBe(0);
  });

  it("refuses a cursor it didn't make, with a way forward", async () => {
    const result = await ali.call("list_orders", { cursor: "not-a-cursor" });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toMatch(/Leave cursor out/);
  });
});

describe("get_order and get_sales_summary", () => {
  it("get_order returns the lines and a total that adds up", async () => {
    const [ref] = await asOwner<{ order_ref: string }>(ali.orgId, "SELECT order_ref FROM orders WHERE org_id = $1 ORDER BY order_ref LIMIT 1", [ali.orgId]);
    const result = await ali.call("get_order", { order_ref: ref!.order_ref.toLowerCase() });
    expect(result.isError).toBeFalsy();
    const { order } = result.structuredContent;
    expect(order.order_ref).toBe(ref!.order_ref);
    const sum = order.lines.reduce((s: number, l: { line_total: number }) => s + l.line_total, 0);
    expect(order.total).toBeCloseTo(sum, 2);
  });

  it("get_order says 'not in your company' for a reference that doesn't exist", async () => {
    const result = await ali.call("get_order", { order_ref: "SR-99999999" });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toBe("No order SR-99999999 in your company. Check the reference with list_orders.");
  });

  it("get_sales_summary's months add up to its total, and match the database", async () => {
    const result = await ali.call("get_sales_summary", { by: "month", limit: 50 });
    const { totals, rows } = result.structuredContent;
    const summed = rows.reduce((s: number, r: { revenue: number }) => s + r.revenue, 0);
    expect(summed).toBeCloseTo(totals.revenue, 2);
    expect(totals.orders).toBe(await orderCount(ali.orgId));
  });

  it("get_sales_summary breaks down by product and by customer, biggest first", async () => {
    for (const by of ["product", "customer"]) {
      const result = await ali.call("get_sales_summary", { by, limit: 5 });
      const revenues = result.structuredContent.rows.map((r: { revenue: number }) => r.revenue);
      expect(revenues).toHaveLength(5);
      expect([...revenues].sort((a, b) => b - a)).toEqual(revenues);
    }
  });
});

describe("create_order", () => {
  it("creates an order with the next reference, priced at today's list price", async () => {
    const before = await orderCount(ali.orgId);
    const [last] = await asOwner<{ n: number }>(ali.orgId, "SELECT max(substring(order_ref FROM 4)::int) AS n FROM orders WHERE org_id = $1", [ali.orgId]);
    const result = await ali.call("create_order", {
      customer: "orders@karachifoods.pk",
      items: [
        { product: "basmati rice 5kg", quantity: 3 },
        { product: "Cooking Oil 5L", quantity: 2 },
      ],
    });
    expect(result.isError, result.content?.[0]?.text).toBeFalsy();
    const { order } = result.structuredContent;
    expect(order.order_ref).toBe(`SR-${last!.n + 1}`);
    expect(order.customer).toBe("Karachi Foods");
    expect(order.date).toBe(new Date().toISOString().slice(0, 10));
    expect(order.lines).toHaveLength(2);
    const [rice] = await asOwner<{ list_price: number }>(ali.orgId, "SELECT list_price::float8 AS list_price FROM products WHERE org_id = $1 AND name = 'Basmati Rice 5kg'", [ali.orgId]);
    expect(order.lines.find((l: { product: string }) => l.product === "Basmati Rice 5kg").unit_price).toBe(rice!.list_price);
    expect(await orderCount(ali.orgId)).toBe(before + 1);

    // The new order is there for the read tools too.
    const fetched = await ali.call("get_order", { order_ref: order.order_ref });
    expect(fetched.structuredContent.order).toEqual(order);
  });

  it("marks itself as a write that isn't idempotent", async () => {
    const { result } = await ali.rpc("tools/list");
    const tool = result.tools.find((t: { name: string }) => t.name === "create_order");
    expect(tool.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: false, idempotentHint: false });
  });

  it("refuses an unknown product, names some real ones, and writes nothing", async () => {
    const before = await orderCount(ali.orgId);
    const result = await ali.call("create_order", { customer: "Karachi Foods", items: [{ product: "Unicorn Milk", quantity: 1 }] });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toMatch(/No product called "Unicorn Milk" in your company\. Use exact product names, for example: /);
    expect(await orderCount(ali.orgId)).toBe(before);
  });

  it("refuses an unknown customer, a future date, a repeated product and a zero quantity", async () => {
    const unknown = await ali.call("create_order", { customer: "nobody@example.com", items: [{ product: "Cooking Oil 5L", quantity: 1 }] });
    expect(unknown.content[0].text).toMatch(/^No customer "nobody@example.com" in your company/);
    const future = await ali.call("create_order", { customer: "Karachi Foods", ordered_on: "2999-01-01", items: [{ product: "Cooking Oil 5L", quantity: 1 }] });
    expect(future.content[0].text).toMatch(/is in the future/);
    const repeated = await ali.call("create_order", {
      customer: "Karachi Foods",
      items: [{ product: "Cooking Oil 5L", quantity: 1 }, { product: "cooking oil 5l", quantity: 2 }],
    });
    expect(repeated.isError).toBe(true);
    expect(JSON.stringify(repeated)).toMatch(/Each product may appear once/);
    const zero = await ali.call("create_order", { customer: "Karachi Foods", items: [{ product: "Cooking Oil 5L", quantity: 0 }] });
    expect(zero.isError).toBe(true);
  });

  it("saves nothing at all if a line fails after the order header was written", async () => {
    const before = await orderCount(ali.orgId);
    // A database that fails on the order lines, after the header INSERT ran.
    const failingLines = (db: Db): Db => ({
      query: ((text: string, params?: unknown[]) => {
        if (text === INSERT_ORDER_ITEMS_SQL) return Promise.reject(new Error("simulated failure on the order lines"));
        return db.query(text, params);
      }) as Db["query"],
    });
    await expect(
      forTenant({ orgId: ali.orgId, database: "HYPERDRIVE" }, (db) =>
        createOrder(failingLines(db), ali.orgId, { customer: "Karachi Foods", ordered_on: "2026-12-01", items: [{ product: "Cooking Oil 5L", quantity: 1 }], envelope: { userId: ali.userId, requestId: "test" } }),
      ),
    ).rejects.toThrow(/simulated failure/);
    // The header was rolled back with the lines: no orphan order.
    expect(await orderCount(ali.orgId)).toBe(before);
    const orphans = await asOwner<{ n: number }>(
      ali.orgId,
      "SELECT count(*)::int AS n FROM orders o WHERE org_id = $1 AND NOT EXISTS (SELECT 1 FROM order_items i WHERE i.org_id = o.org_id AND i.order_id = o.order_id)",
      [ali.orgId],
    );
    expect(orphans[0]!.n).toBe(0);
  });

  it("numbers orders created at the same moment without a clash", async () => {
    const calls = await Promise.all(
      [1, 2, 3].map(() => ali.call("create_order", { customer: "Karachi Foods", items: [{ product: "Cooking Oil 5L", quantity: 1 }] })),
    );
    const refs = calls.map((c) => c.structuredContent?.order?.order_ref);
    expect(calls.every((c) => !c.isError)).toBe(true);
    expect(new Set(refs).size).toBe(3);
  });
});
