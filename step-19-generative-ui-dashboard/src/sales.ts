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

/**
 * Step 17 (tool-set review): the questions answer_business_question offers.
 * Rankings (top_products, best_customers) are left out, because
 * get_sales_summary (by product / by customer, with a chart) answers them;
 * two tools for one question made the model's choice a coin toss. The
 * queries stay here, because get_sales_summary runs them.
 */
const RANKINGS = new Set<QuestionName>(["top_products", "best_customers"]);
export const ASKABLE_QUESTION_NAMES = QUESTION_NAMES.filter((q) => !RANKINGS.has(q)) as [QuestionName, ...QuestionName[]];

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

// Step 17 (tool-set review) removed describe_schema and compare_designs, step
// 5's teaching tools, and the code behind them. Step 05's folder still has it.
