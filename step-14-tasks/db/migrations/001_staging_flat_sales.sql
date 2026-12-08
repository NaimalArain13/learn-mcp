-- 001: the flat spreadsheet, loaded as it arrived.
--
-- Stockroom's customer kept a year of sales (December 2025 to November 2026)
-- in one spreadsheet: one row per order line, with the customer's name, email
-- and city and the product's name, category and price typed out again on
-- every row. Some rows were typed in a hurry and hold SEVERAL products in one
-- cell ("Basmati Rice 5kg; Cooking Oil 5L"), with matching lists of
-- categories, prices and quantities.
--
-- We load it untouched into a separate `staging` schema, so the messy copy
-- never mixes with the real tables. Migrations 002 to 004 normalize it.
--
-- The rows belong to a demo company. `org_id` is the company (organization)
-- id from Better Auth in D1; the demo company isn't in D1, so nobody signs in
-- as it. scripts/seed-company.ts copies its data into your own company.

CREATE SCHEMA staging;

CREATE TABLE staging.flat_sales (
  row_id         integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY, -- the spreadsheet row number
  org_id         text NOT NULL,
  order_ref      text NOT NULL,   -- e.g. SR-10001
  order_date     date NOT NULL,
  customer_name  text NOT NULL,
  customer_email text NOT NULL,
  customer_city  text NOT NULL,
  -- These four are text, not numbers, because a hurried row can hold a list
  -- such as '2450.00; 1980.00'. That is exactly what 1NF forbids.
  product_name   text NOT NULL,
  category       text NOT NULL,
  unit_price     text NOT NULL,
  quantity       text NOT NULL
);

-- A year of realistic sales, generated the same way every time.
-- setseed() fixes the random numbers, so every database gets identical rows
-- and the anomalies below are always in the same places.
SELECT setseed(0.42);

INSERT INTO staging.flat_sales
  (org_id, order_ref, order_date, customer_name, customer_email, customer_city,
   product_name, category, unit_price, quantity)
WITH customer_list (customer_no, name, email, city) AS (
  VALUES
    (1,  'Karachi Foods',          'orders@karachifoods.pk',     'Karachi'),
    (2,  'Lahore Traders',         'buying@lahoretraders.pk',    'Lahore'),
    (3,  'Islamabad Mart',         'stock@islamabadmart.pk',     'Islamabad'),
    (4,  'Peshawar Grocers',       'hello@peshawargrocers.pk',   'Peshawar'),
    (5,  'Quetta Wholesale',       'orders@quettawholesale.pk',  'Quetta'),
    (6,  'Multan Superstore',      'purchase@multansuper.pk',    'Multan'),
    (7,  'Faisalabad Cash & Carry','info@fsdcashcarry.pk',       'Faisalabad'),
    (8,  'Hyderabad Kiryana',      'owner@hydkiryana.pk',        'Hyderabad'),
    (9,  'Sialkot Daily Needs',    'orders@sialkotdaily.pk',     'Sialkot'),
    (10, 'Rawalpindi Bazaar',      'accounts@pindibazaar.pk',    'Rawalpindi'),
    (11, 'Gwadar Port Supplies',   'supply@gwadarport.pk',       'Gwadar'),
    (12, 'Clifton Corner Shop',    'clifton.corner@gmail.com',   'Karachi')
),
product_list (product_no, name, category, list_price) AS (
  VALUES
    (1,  'Basmati Rice 5kg',     'Rice',      2450.00),
    (2,  'Sella Rice 5kg',       'Rice',      2100.00),
    (3,  'Brown Rice 2kg',       'Rice',       980.00),
    (4,  'Cooking Oil 5L',       'Oil & Ghee', 2850.00),
    (5,  'Banaspati Ghee 1kg',   'Oil & Ghee',  560.00),
    (6,  'Olive Oil 1L',         'Oil & Ghee', 3200.00),
    (7,  'Red Lentils 1kg',      'Pulses',     390.00),
    (8,  'Chickpeas 1kg',        'Pulses',     420.00),
    (9,  'Mung Beans 1kg',       'Pulses',     450.00),
    (10, 'Green Tea 100 bags',   'Beverages',  650.00),
    (11, 'Black Tea 900g',       'Beverages', 1650.00),
    (12, 'Instant Coffee 200g',  'Beverages', 1450.00),
    (13, 'Chakki Atta 10kg',     'Flour',     1380.00),
    (14, 'Maida 5kg',            'Flour',      820.00),
    (15, 'Sooji 1kg',            'Flour',      210.00)
),
-- 600 orders spread over the year, each for one customer, with 1 to 3 lines.
-- `packed` marks the hurried orders typed as one row with lists in the cells.
orders AS (
  SELECT n AS order_no,
         DATE '2025-12-01' + floor(random() * 365)::int AS order_date,
         1 + floor(random() * 12)::int AS customer_no,
         1 + floor(random() * 3)::int AS line_count,
         random() < 0.08 AS packed
  FROM generate_series(1, 600) AS n
),
-- One row per order line. The product number is picked by arithmetic so the
-- same product never appears twice in one order.
lines AS (
  SELECT o.*, l AS line_no,
         ((o.order_no * 7 + o.customer_no * 4 + l * 5) % 15) + 1 AS product_no,
         1 + floor(random() * 20)::int AS qty
  FROM orders o
  CROSS JOIN LATERAL generate_series(1, o.line_count) AS l
),
detailed AS (
  SELECT l.order_no, l.order_date, l.packed, l.line_no, l.qty,
         c.name AS customer_name, c.email AS customer_email,
         -- ANOMALY 1 (update anomaly): Karachi Foods moved to Hyderabad in
         -- September 2026. New orders say Hyderabad, but whoever kept the
         -- sheet changed only SOME of the older rows. Its city now depends on
         -- which row you read.
         CASE WHEN c.customer_no = 1 AND (l.order_date >= DATE '2026-09-01' OR l.order_no % 3 = 0)
              THEN 'Hyderabad' ELSE c.city END AS customer_city,
         p.name AS product_name,
         -- ANOMALY 2: the same product filed under two categories.
         CASE WHEN p.product_no = 1 AND l.order_no % 7 = 0 THEN 'Grains' ELSE p.category END AS category,
         -- Prices rose 10% on 1 June 2026. Old orders keep the old price: this
         -- is real history, not an anomaly (see order_items.unit_price in 004).
         round(p.list_price * CASE WHEN l.order_date >= DATE '2026-06-01' THEN 1.10 ELSE 1 END, 2) AS unit_price
  FROM lines l
  JOIN customer_list c USING (customer_no)
  JOIN product_list p USING (product_no)
)
-- Normal orders: one row per line.
SELECT 'org_demo_stockroom', 'SR-' || (10000 + order_no), order_date,
       customer_name, customer_email, customer_city,
       product_name, category, unit_price::text, qty::text
FROM detailed
WHERE NOT packed
UNION ALL
-- Packed orders: every line squeezed into one row, values joined with '; '.
SELECT 'org_demo_stockroom', 'SR-' || (10000 + order_no), order_date,
       customer_name, customer_email, customer_city,
       string_agg(product_name, '; ' ORDER BY line_no),
       string_agg(category, '; ' ORDER BY line_no),
       string_agg(unit_price::text, '; ' ORDER BY line_no),
       string_agg(qty::text, '; ' ORDER BY line_no)
FROM detailed
WHERE packed
GROUP BY order_no, order_date, customer_name, customer_email, customer_city
ORDER BY 2;
