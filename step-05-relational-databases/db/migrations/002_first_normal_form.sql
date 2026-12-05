-- 002: first normal form (1NF).
--
-- The rule: every cell holds ONE value, and there are no repeating groups.
--
-- What breaks it in staging.flat_sales: product_name, category, unit_price
-- and quantity. On a packed row they hold lists ('Basmati Rice 5kg; Cooking
-- Oil 5L'), so you can't sum unit_price, filter on one product, or say which
-- quantity goes with which product without splitting strings.
--
-- The fix: one row per order line. unnest(... WITH ORDINALITY) splits the four
-- lists side by side, so the 2nd product keeps the 2nd price and 2nd quantity.
-- Now prices and quantities can be real numbers, and each row has a key:
-- (org_id, order_ref, product_name), because one order lists a product once.

CREATE TABLE staging.sales_1nf (
  org_id         text NOT NULL,
  order_ref      text NOT NULL,
  order_date     date NOT NULL,
  customer_name  text NOT NULL,
  customer_email text NOT NULL,
  customer_city  text NOT NULL,
  product_name   text NOT NULL,
  category       text NOT NULL,
  unit_price     numeric(10, 2) NOT NULL CHECK (unit_price >= 0),
  quantity       integer NOT NULL CHECK (quantity > 0),
  PRIMARY KEY (org_id, order_ref, product_name)
);

INSERT INTO staging.sales_1nf
SELECT f.org_id, f.order_ref, f.order_date,
       f.customer_name, f.customer_email, f.customer_city,
       trim(item.product_name), trim(item.category),
       trim(item.unit_price)::numeric(10, 2), trim(item.quantity)::integer
FROM staging.flat_sales f
CROSS JOIN LATERAL unnest(
  string_to_array(f.product_name, ';'),
  string_to_array(f.category, ';'),
  string_to_array(f.unit_price, ';'),
  string_to_array(f.quantity, ';')
) AS item(product_name, category, unit_price, quantity);
