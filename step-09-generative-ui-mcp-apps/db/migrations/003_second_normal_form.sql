-- 003: second normal form (2NF).
--
-- The rule: in a table with a composite key, every other column depends on
-- the WHOLE key, not on part of it.
--
-- What breaks it in staging.sales_1nf, whose key is
-- (org_id, order_ref, product_name):
--   - order_date, customer_name, customer_email and customer_city depend only
--     on order_ref (the order), so they repeat on every line of an order;
--   - category depends only on product_name (the product), so it repeats on
--     every line that sells that product, and two lines can disagree.
-- Only quantity and unit_price need the whole key: how many of THIS product
-- on THIS order, at what price.
--
-- The fix: split by what each fact depends on: one row per order, one row per
-- product, one row per order line.

CREATE TABLE staging.orders_2nf (
  org_id         text NOT NULL,
  order_ref      text NOT NULL,
  order_date     date NOT NULL,
  customer_name  text NOT NULL,
  customer_email text NOT NULL,
  customer_city  text NOT NULL,
  PRIMARY KEY (org_id, order_ref)
);

CREATE TABLE staging.products_2nf (
  org_id       text NOT NULL,
  product_name text NOT NULL,
  category     text NOT NULL,
  PRIMARY KEY (org_id, product_name)
);

CREATE TABLE staging.order_lines_2nf (
  org_id       text NOT NULL,
  order_ref    text NOT NULL,
  product_name text NOT NULL,
  quantity     integer NOT NULL CHECK (quantity > 0),
  unit_price   numeric(10, 2) NOT NULL CHECK (unit_price >= 0),
  PRIMARY KEY (org_id, order_ref, product_name),
  FOREIGN KEY (org_id, order_ref) REFERENCES staging.orders_2nf (org_id, order_ref),
  FOREIGN KEY (org_id, product_name) REFERENCES staging.products_2nf (org_id, product_name)
);

-- Every line of an order carries the same order facts, so any one row will do.
INSERT INTO staging.orders_2nf
SELECT DISTINCT ON (org_id, order_ref)
       org_id, order_ref, order_date, customer_name, customer_email, customer_city
FROM staging.sales_1nf
ORDER BY org_id, order_ref;

-- The product's category is NOT the same on every row (Basmati Rice is filed
-- under both 'Rice' and 'Grains'). Keeping one row per product forces us to
-- pick one: the category used most often. That choice is the point: the flat
-- sheet let two answers exist, the normalized table allows exactly one.
INSERT INTO staging.products_2nf
SELECT org_id, product_name, mode() WITHIN GROUP (ORDER BY category)
FROM staging.sales_1nf
GROUP BY org_id, product_name;

INSERT INTO staging.order_lines_2nf
SELECT org_id, order_ref, product_name, quantity, unit_price
FROM staging.sales_1nf;
