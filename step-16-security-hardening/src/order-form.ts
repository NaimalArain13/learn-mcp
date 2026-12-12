// The data behind the order form widget (step 09): the company's customers and
// products to pick from, nothing else.
//
// Same rules as src/orders.ts: fixed, parameterized queries that filter on
// org_id = $1 (the company from the verified token), and row-level security
// checks the same thing again inside Postgres. Each function receives a Db
// that forTenant() has already put in a transaction for that company.

import { z } from "zod";
import type { Db } from "./db.js";

// The form only needs enough to pick from. A company with more customers or
// products than this types an exact name instead (create_order accepts it),
// and the widget says so. Keeping the lists short keeps the tool result small
// enough for the model's context and the chat (payload budgeting).
export const FORM_LIMIT = 100;

export const FORM_CUSTOMERS_SQL = `
  SELECT name, email, city
    FROM customers
   WHERE org_id = $1
   ORDER BY name, email
   LIMIT $2`;

export const FORM_PRODUCTS_SQL = `
  SELECT name, list_price::float8 AS list_price
    FROM products
   WHERE org_id = $1
   ORDER BY name
   LIMIT $2`;

export const FormCustomerSchema = z.object({ name: z.string(), email: z.string(), city: z.string() });
export const FormProductSchema = z.object({ name: z.string(), list_price: z.number() });
export const OrderFormOptionsSchema = z.object({
  customers: z.array(FormCustomerSchema),
  products: z.array(FormProductSchema),
  // True when there were more than FORM_LIMIT of either, so the list is cut.
  more_customers: z.boolean(),
  more_products: z.boolean(),
});
export type OrderFormOptions = z.infer<typeof OrderFormOptionsSchema>;

/** The customers and products the form offers, for this company only. */
export async function orderFormOptions(db: Db, orgId: string): Promise<OrderFormOptions> {
  // Ask for one more than we show: if it comes back, the list was cut.
  const customers = (await db.query<z.infer<typeof FormCustomerSchema>>(FORM_CUSTOMERS_SQL, [orgId, FORM_LIMIT + 1])).rows;
  const products = (await db.query<z.infer<typeof FormProductSchema>>(FORM_PRODUCTS_SQL, [orgId, FORM_LIMIT + 1])).rows;
  return {
    customers: customers.slice(0, FORM_LIMIT),
    products: products.slice(0, FORM_LIMIT).map((p) => ({ name: p.name, list_price: Number(p.list_price) })),
    more_customers: customers.length > FORM_LIMIT,
    more_products: products.length > FORM_LIMIT,
  };
}
