-- Copies the demo company's sales into another company, so a signed-in user
-- sees data in their own company. $1 is the target company's id (org_id).
--
-- Row-level security (migration 006) is forced on every business table, for
-- the owner role too, so this script must say which company it acts for, just
-- like the Worker does. It can only act for one company at a time, so it
-- works in two halves:
--   1. as the demo company, copy its rows into temporary tables;
--   2. as the target company, insert them from those temporary tables.
-- Temporary tables belong to this one session and vanish at COMMIT.
--
-- Products bring their stock code and description (step 08) but not their
-- embedding: `npm run embed` makes those for the new company.
--
-- Each row is matched by its natural key (category and product name, customer
-- email, order reference) because the target company gets new ids. Running it
-- twice changes nothing: ON CONFLICT DO NOTHING skips rows already copied.
-- scripts/seed-company.ts runs it in one transaction.

-- 1. Read the demo company's rows.
SELECT set_config('app.tenant_id', 'org_demo_stockroom', true);

CREATE TEMP TABLE demo_flat ON COMMIT DROP AS
SELECT row_id, order_ref, order_date, customer_name, customer_email, customer_city,
       product_name, category, unit_price, quantity
FROM staging.flat_sales WHERE org_id = 'org_demo_stockroom';

CREATE TEMP TABLE demo_products ON COMMIT DROP AS
SELECT p.name, p.list_price, p.sku, p.description, c.name AS category
FROM products p
JOIN categories c ON c.org_id = p.org_id AND c.category_id = p.category_id
WHERE p.org_id = 'org_demo_stockroom';

CREATE TEMP TABLE demo_customers ON COMMIT DROP AS
SELECT name, email, city FROM customers WHERE org_id = 'org_demo_stockroom';

CREATE TEMP TABLE demo_orders ON COMMIT DROP AS
SELECT o.order_ref, o.ordered_on, c.email
FROM orders o
JOIN customers c ON c.org_id = o.org_id AND c.customer_id = o.customer_id
WHERE o.org_id = 'org_demo_stockroom';

CREATE TEMP TABLE demo_items ON COMMIT DROP AS
SELECT o.order_ref, p.name AS product, i.quantity, i.unit_price
FROM order_items i
JOIN orders o   ON o.org_id = i.org_id AND o.order_id = i.order_id
JOIN products p ON p.org_id = i.org_id AND p.product_id = i.product_id
WHERE i.org_id = 'org_demo_stockroom';

-- 2. Write them as the target company.
SELECT set_config('app.tenant_id', $1, true);

INSERT INTO staging.flat_sales
  (org_id, order_ref, order_date, customer_name, customer_email, customer_city,
   product_name, category, unit_price, quantity)
SELECT $1, order_ref, order_date, customer_name, customer_email, customer_city,
       product_name, category, unit_price, quantity
FROM demo_flat
WHERE NOT EXISTS (SELECT 1 FROM staging.flat_sales WHERE org_id = $1)
ORDER BY row_id;

INSERT INTO categories (org_id, name)
SELECT DISTINCT $1, category FROM demo_products
ON CONFLICT DO NOTHING;

INSERT INTO products (org_id, category_id, name, list_price, sku, description)
SELECT $1, c.category_id, d.name, d.list_price, d.sku, d.description
FROM demo_products d
JOIN categories c ON c.org_id = $1 AND c.name = d.category
ON CONFLICT DO NOTHING;

INSERT INTO customers (org_id, name, email, city)
SELECT $1, name, email, city FROM demo_customers
ON CONFLICT DO NOTHING;

INSERT INTO orders (org_id, order_ref, customer_id, ordered_on)
SELECT $1, d.order_ref, c.customer_id, d.ordered_on
FROM demo_orders d
JOIN customers c ON c.org_id = $1 AND c.email = d.email
ORDER BY d.order_ref
ON CONFLICT DO NOTHING;

INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price)
SELECT $1, o.order_id, p.product_id, d.quantity, d.unit_price
FROM demo_items d
JOIN orders o   ON o.org_id = $1 AND o.order_ref = d.order_ref
JOIN products p ON p.org_id = $1 AND p.name = d.product
ON CONFLICT DO NOTHING;
