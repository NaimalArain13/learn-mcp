// Step 19: the intent-driven dashboard (src/dashboard.ts, show_sales_dashboard).
// - Periods and the forecast are plain functions, tested with a fixed "today".
// - The tool fills only the approved panels the model named, in that order,
//   with the same totals as the other sales tools, from the caller's company.
// - Anything else (an unknown panel, too many, a repeat) is refused by the
//   input schema before any data is read.
// Isolation across companies is also in the matrix in test/isolation.test.ts.
import { beforeAll, describe, expect, it } from "vitest";
import { linearForecast, resolvePeriod } from "../../src/dashboard.js";
import { asOwner, seedDemoSales, signUpAndConnect, type Connected } from "../helpers.js";

const TODAY = new Date(Date.UTC(2026, 11, 12)); // 12 December 2026

describe("dashboard periods", () => {
  it("names last quarter, last month and the year so far from today's date", () => {
    expect(resolvePeriod("last_quarter", TODAY)).toEqual({
      label: "Q3 2026",
      from: "2026-07-01",
      to: "2026-09-30",
      previous: { from: "2026-03-31", to: "2026-06-30" },
    });
    expect(resolvePeriod("last_month", TODAY)).toMatchObject({ label: "November 2026", from: "2026-11-01", to: "2026-11-30" });
    expect(resolvePeriod("this_quarter", TODAY)).toMatchObject({ label: "Q4 2026 so far", from: "2026-10-01", to: "2026-12-12" });
    expect(resolvePeriod("year_to_date", TODAY)).toMatchObject({ from: "2026-01-01", to: "2026-12-12" });
    expect(resolvePeriod("last_year", TODAY)).toMatchObject({ label: "2025", from: "2025-01-01", to: "2025-12-31" });
  });

  it("crosses a year boundary: last quarter in January is Q4 of the year before", () => {
    expect(resolvePeriod("last_quarter", new Date(Date.UTC(2027, 0, 5)))).toMatchObject({ label: "Q4 2026", from: "2026-10-01", to: "2026-12-31" });
  });

  it("uses explicit dates over the preset, and has nothing to compare for all time", () => {
    expect(resolvePeriod("last_quarter", TODAY, { from: "2026-02-01", to: "2026-02-10" })).toEqual({
      label: "2026-02-01 to 2026-02-10",
      from: "2026-02-01",
      to: "2026-02-10",
      previous: { from: "2026-01-22", to: "2026-01-31" },
    });
    expect(resolvePeriod("all_time", TODAY)).toEqual({ label: "All time", from: null, to: null, previous: null });
  });
});

describe("dashboard forecast", () => {
  it("continues a straight line, and never goes below zero", () => {
    expect(linearForecast([100, 200, 300], 2)).toEqual([400, 500]);
    expect(linearForecast([300, 200, 100], 4)).toEqual([0, 0, 0, 0]);
    expect(linearForecast([50, 50, 50, 50], 1)).toEqual([50]);
  });

  it("refuses to forecast from fewer than three months", () => {
    expect(linearForecast([100, 200], 3)).toBeNull();
  });
});

describe("show_sales_dashboard", () => {
  let ali: Connected;
  let sara: Connected;
  beforeAll(async () => {
    ali = await signUpAndConnect("Ali");
    sara = await signUpAndConnect("Sara");
    await seedDemoSales(ali.orgId);
  });

  it("shows only the panels asked for, in that order, each with its library component", async () => {
    const result = await ali.call("show_sales_dashboard", { panels: ["top_customers", "kpis", "recent_orders"], period: "all_time" });
    expect(result.isError).toBeFalsy();
    const d = result.structuredContent;
    expect(d.panels.map((p: { panel: string; component: string }) => [p.panel, p.component])).toEqual([
      ["top_customers", "bar_chart"],
      ["kpis", "kpi_cards"],
      ["recent_orders", "table"],
    ]);
    expect(d.period).toEqual({ label: "All time", from: null, to: null });
    expect(d.currency).toMatch(/^[A-Z]{3}$/);
    // The text has the same numbers, for hosts that show no screen.
    expect(result.content[0].text).toContain("Top customers");
  });

  it("totals agree with get_sales_summary and with the database", async () => {
    const d = (await ali.call("show_sales_dashboard", { panels: ["kpis"], from: "2026-11-01", to: "2026-11-30" })).structuredContent;
    const summary = (await ali.call("get_sales_summary", { by: "month", from: "2026-11-01", to: "2026-11-30" })).structuredContent;
    const [revenue, orders] = d.panels[0].cards;
    expect(revenue.value).toBeCloseTo(summary.totals.revenue, 2);
    expect(orders.value).toBe(summary.totals.orders);
    // The previous period is the 30 days before.
    const [before] = await asOwner<{ revenue: number }>(
      ali.orgId,
      `SELECT coalesce(sum(i.quantity * i.unit_price), 0)::float8 AS revenue
         FROM order_items i JOIN orders o USING (org_id, order_id)
        WHERE o.org_id = $1 AND o.ordered_on BETWEEN '2026-10-02' AND '2026-10-31'`,
      [ali.orgId],
    );
    expect(revenue.previous).toBeCloseTo(before!.revenue, 2);
  });

  it("marks projected bars in the forecast and says it is only a trend", async () => {
    const d = (await ali.call("show_sales_dashboard", { panels: ["forecast"], period: "year_to_date" })).structuredContent;
    const [forecast] = d.panels;
    const projected = forecast.bars.filter((b: { projected: boolean }) => b.projected);
    expect(projected).toHaveLength(3);
    expect(forecast.bars.at(-1).projected).toBe(true);
    expect(forecast.bars[0].projected).toBe(false);
    expect(forecast.note).toMatch(/trend, not a promise/);
  });

  it("shows the caller's own draft from their Durable Object", async () => {
    expect((await ali.call("add_to_draft", { customer: "Karachi Foods", items: [{ product: "cooking oil 5l", quantity: 2 }] })).isError).toBeFalsy();
    const d = (await ali.call("show_sales_dashboard", { panels: ["my_draft", "imports", "reports"] })).structuredContent;
    expect(d.panels[0].title).toContain("Karachi Foods");
    expect(d.panels[0].rows).toEqual([expect.objectContaining({ product: "Cooking Oil 5L", quantity: 2 })]);
    expect(d.panels[1]).toMatchObject({ component: "status_list", items: [] });
    expect(d.panels[2]).toMatchObject({ component: "status_list" });
    // Sara (another company) sees her own empty draft, never Ali's.
    const hers = (await sara.call("show_sales_dashboard", { panels: ["my_draft", "top_customers"], period: "all_time" })).structuredContent;
    expect(hers.panels[0].rows).toEqual([]);
    expect(hers.panels[1].bars).toEqual([]);
  });

  it("refuses panels that aren't approved, too many panels, and repeats", async () => {
    for (const args of [
      { panels: ["kpis", "html_widget"] },
      { panels: [] },
      { panels: ["kpis", "trend", "forecast", "top_products", "top_customers"] },
      { panels: ["kpis", "kpis"] },
      { panels: ["kpis"], period: "next_decade" },
      { panels: ["kpis"], from: "2026-12-01", to: "2026-11-01" },
    ]) {
      const result = await ali.call("show_sales_dashboard", args);
      expect(result.isError, JSON.stringify(args)).toBe(true);
    }
  });

  it("takes no company or user from its input", async () => {
    const tools = (await ali.rpc("tools/list")).result.tools as { name: string; inputSchema: { properties: Record<string, unknown> } }[];
    const tool = tools.find((t) => t.name === "show_sales_dashboard")!;
    expect(Object.keys(tool.inputSchema.properties).sort()).toEqual(["from", "panels", "period", "to"]);
  });
});
