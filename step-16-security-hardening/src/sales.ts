// The SQL behind the sales tools. Every query is written here, reviewed, and
// run with parameters ($1, $2, ...): the model picks WHICH question to ask and
// fills in dates and a limit, but it never writes or changes SQL.
//
// Every query that reads business rows filters on org_id = $1, the company
// from the verified token, so a company only ever sees its own sales.
// (Step 6 adds row-level security as a second lock on the same door.)

import { z } from "zod";
import type { Db } from "./db.js";

/** Revenue of one order line: what the customer paid, not today's price. */
const LINE_TOTAL = "i.quantity * i.unit_price";

/**
 * The common filters. $1 company, $2 first day, $3 last day (either may be
 * null for "no limit"), $4 how many rows.
 */
const IN_PERIOD = "($2::date IS NULL OR o.ordered_on >= $2::date) AND ($3::date IS NULL OR o.ordered_on <= $3::date)";

interface Question {
  title: string;
  /** Shown to the model in the tool description. */
  description: string;
  sql: string;
}

export const QUESTIONS = {
  monthly_revenue: {
    title: "Revenue by month",
    description: "orders and revenue for each month",
    sql: `
      SELECT to_char(date_trunc('month', o.ordered_on), 'YYYY-MM') AS month,
             count(DISTINCT o.order_id)::int AS orders,
             round(sum(${LINE_TOTAL}), 2)::float8 AS revenue
        FROM orders o
        JOIN order_items i ON i.org_id = o.org_id AND i.order_id = o.order_id
       WHERE o.org_id = $1 AND ${IN_PERIOD}
       GROUP BY 1
       ORDER BY 1
       LIMIT $4`,
  },
  top_products: {
    title: "Top products by revenue",
    description: "the best-selling products, with units sold and revenue",
    sql: `
      SELECT p.name AS product, c.name AS category,
             sum(i.quantity)::int AS units,
             round(sum(${LINE_TOTAL}), 2)::float8 AS revenue
        FROM order_items i
        JOIN orders o     ON o.org_id = i.org_id AND o.order_id = i.order_id
        JOIN products p   ON p.org_id = i.org_id AND p.product_id = i.product_id
        JOIN categories c ON c.org_id = p.org_id AND c.category_id = p.category_id
       WHERE i.org_id = $1 AND ${IN_PERIOD}
       GROUP BY p.name, c.name
       ORDER BY revenue DESC, product
       LIMIT $4`,
  },
  best_customers: {
    title: "Best customers by revenue",
    description: "the customers who spent the most",
    sql: `
      SELECT cu.name AS customer, cu.city,
             count(DISTINCT o.order_id)::int AS orders,
             round(sum(${LINE_TOTAL}), 2)::float8 AS revenue
        FROM orders o
        JOIN customers cu  ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id
        JOIN order_items i ON i.org_id = o.org_id AND i.order_id = o.order_id
       WHERE o.org_id = $1 AND ${IN_PERIOD}
       GROUP BY cu.name, cu.city
       ORDER BY revenue DESC, customer
       LIMIT $4`,
  },
  revenue_by_category: {
    title: "Revenue by product category",
    description: "units and revenue for each category",
    sql: `
      SELECT c.name AS category,
             sum(i.quantity)::int AS units,
             round(sum(${LINE_TOTAL}), 2)::float8 AS revenue
        FROM order_items i
        JOIN orders o     ON o.org_id = i.org_id AND o.order_id = i.order_id
        JOIN products p   ON p.org_id = i.org_id AND p.product_id = i.product_id
        JOIN categories c ON c.org_id = p.org_id AND c.category_id = p.category_id
       WHERE i.org_id = $1 AND ${IN_PERIOD}
       GROUP BY c.name
       ORDER BY revenue DESC
       LIMIT $4`,
  },
  revenue_by_city: {
    title: "Revenue by customer city",
    description: "revenue grouped by the city each customer is in now",
    sql: `
      SELECT cu.city,
             count(DISTINCT cu.customer_id)::int AS customers,
             round(sum(${LINE_TOTAL}), 2)::float8 AS revenue
        FROM orders o
        JOIN customers cu  ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id
        JOIN order_items i ON i.org_id = o.org_id AND i.order_id = o.order_id
       WHERE o.org_id = $1 AND ${IN_PERIOD}
       GROUP BY cu.city
       ORDER BY revenue DESC
       LIMIT $4`,
  },
  average_order_value: {
    title: "Average order value",
    description: "number of orders, total revenue and the average order's value (one row)",
    // Totals per order first, then the average of those totals.
    sql: `
      WITH order_totals AS (
        SELECT o.order_id, sum(${LINE_TOTAL}) AS total
          FROM orders o
          JOIN order_items i ON i.org_id = o.org_id AND i.order_id = o.order_id
         WHERE o.org_id = $1 AND ${IN_PERIOD}
         GROUP BY o.order_id
      )
      SELECT count(*)::int AS orders,
             coalesce(round(sum(total), 2), 0)::float8 AS revenue,
             coalesce(round(avg(total), 2), 0)::float8 AS average_order_value
        FROM order_totals
       LIMIT $4`,
  },
  largest_orders: {
    title: "Largest orders",
    description: "the biggest single orders, with customer, date and total",
    sql: `
      SELECT o.order_ref, o.ordered_on::text AS date, cu.name AS customer,
             count(*)::int AS lines,
             round(sum(${LINE_TOTAL}), 2)::float8 AS total
        FROM orders o
        JOIN customers cu  ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id
        JOIN order_items i ON i.org_id = o.org_id AND i.order_id = o.order_id
       WHERE o.org_id = $1 AND ${IN_PERIOD}
       GROUP BY o.order_ref, o.ordered_on, cu.name
       ORDER BY total DESC, o.order_ref
       LIMIT $4`,
  },
  repeat_customers: {
    title: "Repeat customers",
    description: "customers with more than one order, with their first and last order dates",
    sql: `
      SELECT cu.name AS customer,
             count(*)::int AS orders,
             min(o.ordered_on)::text AS first_order,
             max(o.ordered_on)::text AS last_order
        FROM orders o
        JOIN customers cu ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id
       WHERE o.org_id = $1 AND ${IN_PERIOD}
       GROUP BY cu.name
      HAVING count(*) > 1
       ORDER BY orders DESC, customer
       LIMIT $4`,
  },
  slow_movers: {
    title: "Slow-moving products",
    description: "the products that sold the fewest units, including any that sold none",
    // A LEFT JOIN keeps products with no sales in the period; the period
    // filter goes in the join, or it would drop them again.
    sql: `
      SELECT p.name AS product,
             coalesce(sum(i.quantity) FILTER (WHERE o.order_id IS NOT NULL), 0)::int AS units
        FROM products p
        LEFT JOIN order_items i ON i.org_id = p.org_id AND i.product_id = p.product_id
        LEFT JOIN orders o      ON o.org_id = i.org_id AND o.order_id = i.order_id AND ${IN_PERIOD}
       WHERE p.org_id = $1
       GROUP BY p.name
       ORDER BY units, product
       LIMIT $4`,
  },
  price_history: {
    title: "Price paid versus today's list price",
    description:
      "for each product, today's list price and the lowest and highest price customers actually paid " +
      "(order lines keep the price at the time of sale)",
    sql: `
      SELECT p.name AS product,
             p.list_price::float8 AS list_price,
             min(i.unit_price)::float8 AS lowest_paid,
             max(i.unit_price)::float8 AS highest_paid
        FROM products p
        JOIN order_items i ON i.org_id = p.org_id AND i.product_id = p.product_id
        JOIN orders o      ON o.org_id = i.org_id AND o.order_id = i.order_id
       WHERE p.org_id = $1 AND ${IN_PERIOD}
       GROUP BY p.name, p.list_price
       ORDER BY product
       LIMIT $4`,
  },
} satisfies Record<string, Question>;

export type QuestionName = keyof typeof QUESTIONS;
export const QUESTION_NAMES = Object.keys(QUESTIONS) as [QuestionName, ...QuestionName[]];

/** A result cell: Postgres gives back text, whole numbers and decimals. */
const Cell = z.union([z.string(), z.number(), z.null()]);
export const RowSchema = z.record(z.string(), Cell);
export type Row = z.infer<typeof RowSchema>;

export interface Period {
  from: string | null;
  to: string | null;
}

export async function answerQuestion(db: Db, orgId: string, question: QuestionName, period: Period, limit: number): Promise<Row[]> {
  const { rows } = await db.query<Row>(QUESTIONS[question].sql, [orgId, period.from, period.to, limit]);
  return rows;
}

// ---------------------------------------------------------------------------
// describe_schema

/** The tables the model may learn about, with what each one is for. */
const TABLE_PURPOSES: Record<string, string> = {
  "public.customers": "One row per customer of the company: name, email (unique per company) and current city.",
  "public.categories": "One row per product category.",
  "public.products": "One row per product, in one category, with today's list price.",
  "public.orders": "One row per order: which customer, on which day. order_ref is the reference people use.",
  "public.order_items":
    "One row per product on an order: quantity, and unit_price as it was at the time of sale (a copy on purpose, so old orders keep their price).",
  "staging.flat_sales":
    "The original flat spreadsheet, kept only to compare designs. Repeats customer and product details on every row, and some cells hold several values. Don't use it for business answers.",
};

export const TableSchema = z.object({
  table: z.string(),
  purpose: z.string(),
  columns: z.array(z.object({ name: z.string(), type: z.string(), nullable: z.boolean() })),
  keys: z.array(z.string()).describe("Primary key, unique and foreign key constraints, as Postgres writes them."),
});
export type TableInfo = z.infer<typeof TableSchema>;

export async function describeSchema(db: Db): Promise<TableInfo[]> {
  const tables = Object.keys(TABLE_PURPOSES);
  // The structure only, never rows, so the answer stays small and holds no
  // company's data. org_id is left in: it shows how each row is owned.
  const columns = await db.query<{ tbl: string; name: string; type: string; nullable: boolean }>(
    `SELECT c.table_schema || '.' || c.table_name AS tbl, c.column_name AS name,
            c.data_type AS type, c.is_nullable = 'YES' AS nullable
       FROM information_schema.columns c
      WHERE c.table_schema || '.' || c.table_name = ANY($1::text[])
      ORDER BY c.table_schema, c.table_name, c.ordinal_position`,
    [tables],
  );
  const keys = await db.query<{ tbl: string; def: string }>(
    `SELECT n.nspname || '.' || t.relname AS tbl, pg_get_constraintdef(k.oid) AS def
       FROM pg_constraint k
       JOIN pg_class t     ON t.oid = k.conrelid
       JOIN pg_namespace n ON n.oid = t.relnamespace
      WHERE k.contype IN ('p', 'u', 'f')
        AND n.nspname || '.' || t.relname = ANY($1::text[])
      ORDER BY k.contype DESC, k.conname`,
    [tables],
  );
  return tables.map((table) => ({
    table,
    purpose: TABLE_PURPOSES[table]!,
    columns: columns.rows.filter((c) => c.tbl === table).map(({ name, type, nullable }) => ({ name, type, nullable })),
    keys: keys.rows.filter((k) => k.tbl === table).map((k) => k.def),
  }));
}

// ---------------------------------------------------------------------------
// compare_designs: the same question against the flat sheet and the 3NF tables

export const COMPARISONS = {
  customer_cities: "Which city is each customer in?",
  product_categories: "Which category is each product in?",
  revenue_by_category: "How much revenue did each category bring in?",
} as const;
export type ComparisonName = keyof typeof COMPARISONS;
export const COMPARISON_NAMES = Object.keys(COMPARISONS) as [ComparisonName, ...ComparisonName[]];

export interface Comparison {
  question: ComparisonName;
  asked: string;
  flat: Row[];
  normalized: Row[];
  anomalies: string[];
}

export async function compareDesigns(db: Db, orgId: string, question: ComparisonName): Promise<Comparison> {
  const asked = COMPARISONS[question];

  if (question === "customer_cities") {
    // In the flat sheet the city is typed on every row, so one customer can
    // have several. Group by email (the customer) and collect every city.
    const flat = await db.query<{ customer: string; cities: string; rows: number }>(
      `SELECT customer_name AS customer,
              string_agg(DISTINCT customer_city, ', ') AS cities,
              count(*)::int AS rows
         FROM staging.flat_sales
        WHERE org_id = $1
        GROUP BY customer_email, customer_name
        ORDER BY customer`,
      [orgId],
    );
    const normalized = await db.query<Row>(
      `SELECT name AS customer, city FROM customers WHERE org_id = $1 ORDER BY name`,
      [orgId],
    );
    const anomalies = flat.rows
      .filter((r) => r.cities.includes(", "))
      .map(
        (r) =>
          `Update anomaly: ${r.customer} has ${r.cities.split(", ").length} cities (${r.cities}) across its ${r.rows} spreadsheet rows, ` +
          "because the city is copied onto every row and only some copies were changed. In the normalized design the city is one cell in customers.",
      );
    return { question, asked, flat: flat.rows, normalized: normalized.rows, anomalies };
  }

  if (question === "product_categories") {
    // Only single-product rows: on a packed row the category cell is a list.
    const flat = await db.query<{ product: string; categories: string }>(
      `SELECT product_name AS product, string_agg(DISTINCT category, ', ') AS categories
         FROM staging.flat_sales
        WHERE org_id = $1 AND position(';' IN product_name) = 0
        GROUP BY product_name
        ORDER BY product`,
      [orgId],
    );
    const normalized = await db.query<Row>(
      `SELECT p.name AS product, c.name AS category
         FROM products p
         JOIN categories c ON c.org_id = p.org_id AND c.category_id = p.category_id
        WHERE p.org_id = $1
        ORDER BY p.name`,
      [orgId],
    );
    const anomalies = flat.rows
      .filter((r) => r.categories.includes(", "))
      .map(
        (r) =>
          `Inconsistent fact: ${r.product} is filed under ${r.categories} in different rows. ` +
          "In the normalized design a product has exactly one category_id, so it can only be in one category.",
      );
    return { question, asked, flat: flat.rows, normalized: normalized.rows, anomalies };
  }

  // revenue_by_category: the honest way to sum the flat sheet. Packed rows
  // can't be summed (their price cell is a list), so they are skipped and
  // counted, and the same product under two categories splits its revenue.
  const flat = await db.query<{ category: string; revenue: number }>(
    `SELECT category, round(sum(unit_price::numeric * quantity::int), 2)::float8 AS revenue
       FROM staging.flat_sales
      WHERE org_id = $1 AND position(';' IN unit_price) = 0
      GROUP BY category
      ORDER BY revenue DESC`,
    [orgId],
  );
  const skipped = await db.query<{ rows: number }>(
    `SELECT count(*)::int AS rows FROM staging.flat_sales WHERE org_id = $1 AND position(';' IN unit_price) > 0`,
    [orgId],
  );
  const normalized = await answerQuestion(db, orgId, "revenue_by_category", { from: null, to: null }, 50);
  const anomalies: string[] = [];
  const skippedRows = skipped.rows[0]?.rows ?? 0;
  if (skippedRows > 0) {
    anomalies.push(
      `1NF violation: ${skippedRows} spreadsheet rows hold several products in one cell, so their prices can't be summed and are missing from the flat totals.`,
    );
  }
  const known = new Set(normalized.map((r) => r.category));
  for (const row of flat.rows) {
    if (!known.has(row.category)) {
      anomalies.push(
        `Inconsistent fact: the flat sheet has a category "${row.category}" (${row.revenue}) that the normalized design doesn't, because some rows filed a product under the wrong category.`,
      );
    }
  }
  const flatTotal = flat.rows.reduce((sum, r) => sum + r.revenue, 0);
  const normalizedTotal = normalized.reduce((sum, r) => sum + Number(r.revenue), 0);
  if (Math.abs(flatTotal - normalizedTotal) > 0.005) {
    anomalies.push(
      `The totals disagree: the flat sheet adds up to ${flatTotal.toFixed(2)}, the normalized tables to ${normalizedTotal.toFixed(2)}.`,
    );
  }
  return { question, asked, flat: flat.rows, normalized, anomalies };
}
