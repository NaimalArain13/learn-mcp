# Step 05 notes: relational databases and normal forms with Neon

**Live /mcp URL:** https://learn-mcp-step-05.naimal-mcp.workers.dev/mcp

## What changed from step 04

- Business data moved to **Neon Postgres** (project `stockroom`, branch `step-05`, plus `step-05-dev` to experiment on). D1 (`learn-mcp-step-05-auth`, binding `DB`) keeps only sign-in data.
- The KV notes tools, the `note://` resources, the `summarize_notes` prompt and the `NOTES` binding are gone.
- The Worker connects with **pg** (node-postgres) in `src/db.ts`: one connection per call, closed at the end, with an `error` listener so a dropped connection is logged instead of crashing the request. The connection string is the `DATABASE_URL` secret (`.dev.vars` locally). Neon recommends pg because step 6 puts Hyperdrive in front of it, and Hyperdrive speaks the normal Postgres protocol that pg uses.
- **Migrations:** numbered SQL files in `db/migrations/`, applied by `npm run db:migrate` (`scripts/migrate.ts`). Each file runs once, in order, in its own transaction, and `schema_migrations` records its name and checksum. If a file that already ran is edited, the runner stops: changes go in a new numbered file.
- **Seed:** `npm run db:seed -- <company id>` copies the demo company's sales into my own company (`db/seed/copy-demo-company.sql`). Running it twice changes nothing.
- **Tools** (all read-only, all inside the signed-in user's company, no SQL from the model):
  - `describe_schema`: tables, what each is for, columns and keys. Structure only, no rows.
  - `answer_business_question`: ten named questions (`monthly_revenue`, `top_products`, `best_customers`, `revenue_by_category`, `revenue_by_city`, `average_order_value`, `largest_orders`, `repeat_customers`, `slow_movers`, `price_history`), each a fixed query in `src/sales.ts` with parameters for the company, an optional `from`/`to` period and a `limit`.
  - `compare_designs`: `customer_cities`, `product_categories` or `revenue_by_category`, asked of the flat sheet and the 3NF tables, with the anomalies listed.
  - `list_company_members` (admins only) is unchanged.
- **Tests** (37) run in the Workers runtime against a real Postgres database that each run creates on `TEST_DATABASE_URL`, migrates, and drops at the end. No mock, because a mock can't catch a wrong SQL statement.

## Tests

`npm test` runs **37 tests**, all passing, inside the Workers runtime, against a real Postgres database each run creates on `TEST_DATABASE_URL` (my Neon dev branch), migrates and drops.

| File | Tests | What they check |
| --- | --- | --- |
| `test/auth.test.ts` | 21 | Sign-in, discovery and the 401, roles and the CIMD fetcher (from step 04), and each company seeing only its own sales. |
| `test/sales.test.ts` | 16 | The four migrations (1NF to 3NF, no revenue lost, composite foreign keys, CHECK constraints) and the read-only tools: `describe_schema`, all ten questions, periods and limits, `compare_designs`' anomalies, SQL in a field refused. |

## Tables, rows and keys (with what we created)

- A **table** holds one kind of thing: `customers` holds customers, `orders` holds orders.
- A **row** is one of those things: one customer, one order.
- A **primary key** names one row and can never repeat. In `customers` it is `(org_id, customer_id)`: the company plus a number.
- A **foreign key** is a column that points at another table's primary key. `orders (org_id, customer_id)` points at `customers (org_id, customer_id)`, so an order can only belong to a customer that exists, **in the same company**. Because `org_id` is inside every key, a row can't point at another company's row, even by mistake.
- Relationships: one customer has many orders (one-to-many). An order has many products and a product is on many orders (many-to-many), so `order_items` sits between them, one row per product on an order.

## The flat spreadsheet and its anomalies

`001_staging_flat_sales.sql` loads a year of sales (Dec 2025 to Nov 2026, 600 orders) into `staging.flat_sales` exactly as the customer kept it: one row per order line, with the customer's name, email and city and the product's name, category and price typed on every row. 33 rows were typed in a hurry, with several products in one cell:

| order_ref | product_name | unit_price | quantity |
| --- | --- | --- | --- |
| SR-10001 | Brown Rice 2kg; Chickpeas 1kg; Chakki Atta 10kg | 1078.00; 462.00; 1518.00 | 2; 5; 10 |

**Update anomaly.** Karachi Foods moved to Hyderabad in September 2026. New rows say Hyderabad, but only some old rows were changed:

```sql
SELECT customer_city, count(*) FROM staging.flat_sales
WHERE customer_email = 'orders@karachifoods.pk' GROUP BY customer_city;
-- Karachi 47, Hyderabad 38
```

**Insert anomaly.** I can't add a new product (Pink Salt 1kg) until someone orders it, because every row needs an order, a date and a customer:

```sql
INSERT INTO staging.flat_sales (org_id, product_name, category, unit_price, quantity)
VALUES ('org_demo_stockroom', 'Pink Salt 1kg', 'Spices', '180.00', '0');
-- ERROR: null value in column "order_ref" violates not-null constraint
```

**Delete anomaly.** Deleting Gwadar Port Supplies' orders (say they were cancelled) deletes the customer too: their email and city exist nowhere else.

```sql
BEGIN;
DELETE FROM staging.flat_sales WHERE customer_email = 'supply@gwadarport.pk';  -- 89 rows
SELECT count(*) FROM staging.flat_sales WHERE customer_name = 'Gwadar Port Supplies';  -- 0
ROLLBACK;
```

There is also an **inconsistent fact**: Basmati Rice 5kg is filed under Rice in 62 rows and Grains in 8.

## Normalizing, one form at a time

### 1NF: one value per cell (`002_first_normal_form.sql`)

- **Rule:** every cell holds one value; no repeating groups.
- **What broke it:** `product_name`, `category`, `unit_price` and `quantity` hold lists on the 33 packed rows, so prices and quantities had to be text and couldn't be summed.
- **Fix:** `staging.sales_1nf`, one row per order line. `unnest(... WITH ORDINALITY)` splits the four lists side by side, so the 2nd product keeps the 2nd price and quantity. Prices are `numeric`, quantities `integer`, and the key is `(org_id, order_ref, product_name)`.

### 2NF: every fact depends on the whole key (`003_second_normal_form.sql`)

- **Rule:** with a composite key, every other column depends on the whole key, not part of it.
- **What broke it:** in `sales_1nf` (key `org_id, order_ref, product_name`), `order_date` and the customer columns depend only on `order_ref`, and `category` depends only on `product_name`. Only `quantity` and `unit_price` need the whole key.
- **Fix:** `orders_2nf` (one row per order), `products_2nf` (one row per product) and `order_lines_2nf` (one row per order line). Making one row per product forced a choice for Basmati Rice: the most-used category, Rice.

### 3NF: no fact depends on another non-key column (`004_third_normal_form.sql`)

- **Rule:** no column depends on a column that isn't the key.
- **What broke it:** in `orders_2nf`, the customer's name and city depend on `customer_email`, not on the order (order → email → city). That chain is why Karachi Foods had two cities.
- **Fix:** the final tables in `public`: `customers`, `categories`, `products`, `orders`, `order_items`. Each customer is one row (city from their latest order, so Karachi Foods is in Hyderabad), and each category is one row that products point to.
- **Constraints:** `NOT NULL` everywhere, `CHECK` (quantity > 0, prices not negative, list price > 0, order refs look like `SR-123`, emails have an `@`), `UNIQUE` (a customer's email, a product's or category's name, and an order ref, each per company) and the company in every primary and foreign key.

### The copy on purpose

`order_items.unit_price` repeats a price that "belongs" to the product, which breaks 3NF on purpose. Prices rose 10% on 1 June 2026: `products.list_price` for Basmati Rice is now 2695, but orders before June must still show the 2450 the customer paid. So the price is copied onto the line when the sale happens and never updated. `answer_business_question` with `price_history` shows both.

## ER diagram

```mermaid
erDiagram
    customers ||--o{ orders : places
    orders ||--|{ order_items : contains
    products ||--o{ order_items : "sold as"
    categories ||--o{ products : groups

    customers {
        text org_id PK
        bigint customer_id PK
        text name
        text email "unique per company"
        text city
    }
    categories {
        text org_id PK
        bigint category_id PK
        text name "unique per company"
    }
    products {
        text org_id PK
        bigint product_id PK
        bigint category_id FK
        text name "unique per company"
        numeric list_price "today's price"
    }
    orders {
        text org_id PK
        bigint order_id PK
        text order_ref "unique per company"
        bigint customer_id FK
        date ordered_on
    }
    order_items {
        text org_id PK
        bigint order_id PK
        bigint product_id PK
        integer quantity
        numeric unit_price "price at time of sale"
    }
```

## Running it (WSL, `/mnt/d/Q5/learn-mcp/step-05-relational-databases`)

1. `npm install`
2. `npx wrangler d1 create learn-mcp-step-05-auth`, id into `wrangler.jsonc` (binding kept as `DB`), then `npm run db:migrate:remote` for the auth tables.
3. Neon: project `stockroom`, branch `step-05` from `main`, branch `step-05-dev` from `step-05`.
4. `.dev.vars` from `.dev.vars.example`, with a new `BETTER_AUTH_SECRET` and the `step-05-dev` connection string as `DATABASE_URL` and `TEST_DATABASE_URL`.
5. `npm run db:migrate` (dev branch), then `npm test`.
6. Production: `DATABASE_URL="<step-05 string>" npm run db:migrate`, `npx wrangler secret put BETTER_AUTH_SECRET`, `npx wrangler secret put DATABASE_URL` (the `step-05` string), `npm run deploy`.
7. After signing in once: find my company id with `npx wrangler d1 execute learn-mcp-step-05-auth --remote --command "SELECT id, name FROM organization"`, then `DATABASE_URL="<step-05 string>" npm run db:seed -- <id>`.

## Practice questions

Practice: (my answers here, before opening the answers)

## Reflection

- **What I learned:** I learned about Neon branches.
- **What was hard, and how I got past it:** I couldn't find the connection string for the production branch. Claude showed me the steps to follow (Connect, then pick the branch), and then I found it.
- **What I will learn next on my own:** Hyperdrive and row-level security.
