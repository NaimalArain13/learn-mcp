// Tests for the sales database and the three read-only tools. They run real
// SQL against this run's own Postgres database (see vitest.config.ts), so a
// wrong query, key or constraint fails here, not in front of a customer.
import { beforeAll, describe, expect, it } from "vitest";
import { asOwner, seedDemoSales, signUpAndConnect, type Connected } from "./helpers.js";

const DEMO = "org_demo_stockroom";

// The owner's view, as one company (row-level security applies to the owner too).
const sql = asOwner;

describe("the migrations", () => {
  it("ran all seventeen, in order, once", async () => {
    const rows = await sql<{ filename: string }>(null, "SELECT filename FROM schema_migrations ORDER BY filename");
    expect(rows.map((r) => r.filename)).toEqual([
      "001_staging_flat_sales.sql",
      "002_first_normal_form.sql",
      "003_second_normal_form.sql",
      "004_third_normal_form.sql",
      "005_connector_role.sql",
      "006_row_level_security.sql",
      "007_company_settings.sql",
      "008_search_by_meaning.sql",
      "009_vector_indexes.sql",
      "010_vector_function_grants.sql",
      "011_company_playbook.sql",
      "012_order_draft_ids.sql",
      "013_order_imports.sql",
      "014_sales_reports.sql",
      "015_report_tasks.sql",
      "016_event_outbox.sql",
      "017_audit_log.sql",
    ]);
  });

  it("loaded a flat sheet that breaks 1NF, and split it into one row per order line", async () => {
    const [flat] = await sql<{ rows: number; packed: number }>(
      DEMO,
      `SELECT count(*)::int AS rows, count(*) FILTER (WHERE product_name LIKE '%;%')::int AS packed
         FROM staging.flat_sales WHERE org_id = $1`,
      [DEMO],
    );
    expect(flat!.packed).toBeGreaterThan(0);
    const [lines] = await sql<{ n: number }>(DEMO, "SELECT count(*)::int AS n FROM order_items WHERE org_id = $1", [DEMO]);
    // Every packed row became several lines, so there are more lines than rows.
    expect(lines!.n).toBeGreaterThan(flat!.rows);
  });

  it("keeps one row per customer, with the newest city", async () => {
    const rows = await sql<{ city: string }>(DEMO, "SELECT city FROM customers WHERE org_id = $1 AND email = 'orders@karachifoods.pk'", [DEMO]);
    expect(rows).toEqual([{ city: "Hyderabad" }]);
  });

  it("lost no revenue on the way from the flat sheet to 3NF", async () => {
    // Worked out another way: straight from the 1NF lines.
    const [expected] = await sql<{ total: string }>(DEMO, "SELECT sum(quantity * unit_price) AS total FROM staging.sales_1nf WHERE org_id = $1", [DEMO]);
    const [actual] = await sql<{ total: string }>(DEMO, "SELECT sum(quantity * unit_price) AS total FROM order_items WHERE org_id = $1", [DEMO]);
    expect(actual!.total).toBe(expected!.total);
  });

  it("won't let a row point at another company's row", async () => {
    const [demoOrder] = await sql<{ order_id: string }>(DEMO, "SELECT order_id FROM orders WHERE org_id = $1 LIMIT 1", [DEMO]);
    const [demoProduct] = await sql<{ product_id: string }>(DEMO, "SELECT product_id FROM products WHERE org_id = $1 LIMIT 1", [DEMO]);
    // The ids exist, but not in company "org_other": the composite foreign key refuses.
    await expect(
      sql("org_other", "INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price) VALUES ('org_other', $1, $2, 1, 10)", [
        demoOrder!.order_id,
        demoProduct!.product_id,
      ]),
    ).rejects.toThrow(/foreign key/);
  });

  it("enforces the CHECK constraints", async () => {
    const [line] = await sql<{ order_id: string; product_id: string }>(DEMO, "SELECT order_id, product_id FROM order_items WHERE org_id = $1 LIMIT 1", [DEMO]);
    await expect(
      sql(DEMO, "UPDATE order_items SET quantity = 0 WHERE org_id = $1 AND order_id = $2 AND product_id = $3", [DEMO, line!.order_id, line!.product_id]),
    ).rejects.toThrow(/check constraint/);
  });
});

describe("the read-only sales tools", () => {
  let ali: Connected;
  beforeAll(async () => {
    ali = await signUpAndConnect("Ali");
    await seedDemoSales(ali.orgId);
  });

  it("marks only the thirteen tools that write as not read-only, and only remove_member, add_policy_document and clear_draft as destructive", async () => {
    const { result } = await ali.rpc("tools/list");
    const names = result.tools.map((t: { name: string }) => t.name).sort();
    expect(names).toEqual([
      "add_policy_document", "add_to_draft", "answer_business_question", "approve_report", "bulk_import_orders", "clear_draft", "compare_designs", "create_order",
      "describe_schema", "find_products", "generate_sales_report", "get_company_playbook", "get_company_settings", "get_import_status", "get_order", "get_report_status", "get_sales_summary",
      "invite_member", "list_audit_log", "list_company_members", "list_my_companies", "list_orders", "list_recent_events", "open_order_form", "remove_member", "search_sales_policy", "start_sales_report",
      "submit_draft", "update_company_playbook", "update_company_settings", "view_draft",
    ]);
    const writers = [
      "add_policy_document", "add_to_draft", "approve_report", "bulk_import_orders", "clear_draft", "create_order", "generate_sales_report", "invite_member", "remove_member",
      "start_sales_report", "submit_draft", "update_company_playbook", "update_company_settings",
    ];
    const destructive = ["add_policy_document", "clear_draft", "remove_member"];
    for (const tool of result.tools) {
      expect(tool.annotations.readOnlyHint, tool.name).toBe(!writers.includes(tool.name));
      expect(tool.annotations.destructiveHint, tool.name).toBe(destructive.includes(tool.name));
    }
  });

  it("describe_schema returns tables, columns and keys, and no rows", async () => {
    const result = await ali.call("describe_schema");
    expect(result.isError).toBeFalsy();
    const tables = result.structuredContent.tables;
    expect(tables.map((t: { table: string }) => t.table)).toEqual([
      "public.customers",
      "public.categories",
      "public.products",
      "public.orders",
      "public.order_items",
      "staging.flat_sales",
    ]);
    const items = tables.find((t: { table: string }) => t.table === "public.order_items");
    expect(items.keys).toContain("PRIMARY KEY (org_id, order_id, product_id)");
    expect(items.keys).toContain("FOREIGN KEY (org_id, order_id) REFERENCES orders(org_id, order_id) ON DELETE CASCADE");
    expect(JSON.stringify(result.structuredContent)).not.toContain("Karachi Foods");
  });

  it("monthly_revenue covers twelve months and adds up to the company's total", async () => {
    const result = await ali.call("answer_business_question", { question: "monthly_revenue", limit: 50 });
    const rows = result.structuredContent.rows as { month: string; revenue: number }[];
    expect(rows.map((r) => r.month)).toEqual([
      "2025-12", "2026-01", "2026-02", "2026-03", "2026-04", "2026-05",
      "2026-06", "2026-07", "2026-08", "2026-09", "2026-10", "2026-11",
    ]);
    const [total] = await sql<{ total: number }>(ali.orgId, "SELECT sum(quantity * unit_price)::float8 AS total FROM order_items WHERE org_id = $1", [ali.orgId]);
    const summed = rows.reduce((sum, r) => sum + r.revenue, 0);
    expect(summed).toBeCloseTo(total!.total, 2);
  });

  it("limits a question to a period and a number of rows", async () => {
    const result = await ali.call("answer_business_question", { question: "best_customers", from: "2026-11-01", to: "2026-11-30", limit: 3 });
    expect(result.structuredContent.period).toEqual({ from: "2026-11-01", to: "2026-11-30" });
    expect(result.structuredContent.rows).toHaveLength(3);
    const [november] = await sql<{ revenue: number }>(
      ali.orgId,
      `SELECT sum(i.quantity * i.unit_price)::float8 AS revenue
         FROM order_items i JOIN orders o USING (org_id, order_id)
         JOIN customers c USING (org_id, customer_id)
        WHERE o.org_id = $1 AND o.ordered_on BETWEEN '2026-11-01' AND '2026-11-30' AND c.name = $2`,
      [ali.orgId, result.structuredContent.rows[0].customer],
    );
    expect(result.structuredContent.rows[0].revenue).toBeCloseTo(november!.revenue, 2);
  });

  it("price_history shows the copy on purpose: old orders keep the old price", async () => {
    const result = await ali.call("answer_business_question", { question: "price_history", limit: 50 });
    const rice = result.structuredContent.rows.find((r: { product: string }) => r.product === "Basmati Rice 5kg");
    expect(rice).toEqual({ product: "Basmati Rice 5kg", list_price: 2695, lowest_paid: 2450, highest_paid: 2695 });
  });

  it("answers every one of the ten questions", async () => {
    const { result } = await ali.rpc("tools/list");
    const questions: string[] = result.tools.find((t: { name: string }) => t.name === "answer_business_question").inputSchema.properties.question.enum;
    expect(questions).toHaveLength(10);
    for (const question of questions) {
      const answer = await ali.call("answer_business_question", { question });
      expect(answer.isError, question).toBeFalsy();
      expect(answer.structuredContent.rows.length, question).toBeGreaterThan(0);
    }
  });

  it("refuses a question that isn't on the list, and SQL in any field", async () => {
    const unknown = await ali.call("answer_business_question", { question: "SELECT * FROM customers" });
    expect(unknown.isError).toBe(true);
    const badDate = await ali.call("answer_business_question", { question: "monthly_revenue", from: "2026-01-01' OR 1=1 --" });
    expect(badDate.isError).toBe(true);
    const backwards = await ali.call("answer_business_question", { question: "monthly_revenue", from: "2026-06-01", to: "2026-01-01" });
    expect(backwards.isError).toBe(true);
  });

  it("compare_designs finds the customer with two cities", async () => {
    const result = await ali.call("compare_designs", { question: "customer_cities" });
    const { flat, normalized, anomalies } = result.structuredContent;
    expect(flat.find((r: { customer: string }) => r.customer === "Karachi Foods").cities).toBe("Hyderabad, Karachi");
    expect(normalized.find((r: { customer: string }) => r.customer === "Karachi Foods").city).toBe("Hyderabad");
    expect(anomalies).toHaveLength(1);
    expect(anomalies[0]).toMatch(/^Update anomaly: Karachi Foods has 2 cities/);
  });

  it("compare_designs finds the product in two categories, and the rows the flat sheet can't sum", async () => {
    const categories = await ali.call("compare_designs", { question: "product_categories" });
    expect(categories.structuredContent.anomalies).toEqual([expect.stringMatching(/^Inconsistent fact: Basmati Rice 5kg is filed under Grains, Rice/)]);
    const revenue = await ali.call("compare_designs", { question: "revenue_by_category" });
    const text = revenue.structuredContent.anomalies.join("\n");
    expect(text).toMatch(/1NF violation: \d+ spreadsheet rows hold several products/);
    expect(text).toContain('category "Grains"');
    expect(text).toMatch(/The totals disagree/);
  });

  it("gives a company with no sales an empty answer, not an error", async () => {
    const newcomer = await signUpAndConnect("Newcomer");
    const result = await newcomer.call("answer_business_question", { question: "top_products" });
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent.rows).toEqual([]);
    expect(result.content[0].text).toMatch(/no sales data yet/);
  });
});
