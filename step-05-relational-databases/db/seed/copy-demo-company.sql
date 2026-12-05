-- Copies the demo company's sales into another company, so a signed-in user
-- sees data in their own company. $1 is the target company's id (org_id).
--
-- Each row is matched by its natural key (category and product name, customer
-- email, order reference) because the target company gets new ids. Running it
-- twice changes nothing: ON CONFLICT DO NOTHING skips rows already copied.
-- scripts/seed-company.ts runs it in one transaction.

INSERT INTO staging.flat_sales
  (org_id, order_ref, order_date, customer_name, customer_email, customer_city,
   product_name, category, unit_price, quantity)
SELECT $1, order_ref, order_date, customer_name, customer_email, customer_city,
       product_name, category, unit_price, quantity
FROM staging.flat_sales
WHERE org_id = 'org_demo_stockroom'
  AND NOT EXISTS (SELECT 1 FROM staging.flat_sales WHERE org_id = $1)
ORDER BY row_id;

INSERT INTO categories (org_id, name)
SELECT $1, name FROM categories WHERE org_id = 'org_demo_stockroom'
ON CONFLICT DO NOTHING;

INSERT INTO products (org_id, category_id, name, list_price)
SELECT $1, tc.category_id, p.name, p.list_price
FROM products p
JOIN categories dc ON dc.org_id = p.org_id AND dc.category_id = p.category_id
JOIN categories tc ON tc.org_id = $1 AND tc.name = dc.name
WHERE p.org_id = 'org_demo_stockroom'
ON CONFLICT DO NOTHING;

INSERT INTO customers (org_id, name, email, city)
SELECT $1, name, email, city FROM customers WHERE org_id = 'org_demo_stockroom'
ON CONFLICT DO NOTHING;

INSERT INTO orders (org_id, order_ref, customer_id, ordered_on)
SELECT $1, o.order_ref, tc.customer_id, o.ordered_on
FROM orders o
JOIN customers dc ON dc.org_id = o.org_id AND dc.customer_id = o.customer_id
JOIN customers tc ON tc.org_id = $1 AND tc.email = dc.email
WHERE o.org_id = 'org_demo_stockroom'
ORDER BY o.order_ref
ON CONFLICT DO NOTHING;

INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price)
SELECT $1, tor.order_id, tp.product_id, i.quantity, i.unit_price
FROM order_items i
JOIN orders dor   ON dor.org_id = i.org_id AND dor.order_id = i.order_id
JOIN orders tor   ON tor.org_id = $1 AND tor.order_ref = dor.order_ref
JOIN products dp  ON dp.org_id = i.org_id AND dp.product_id = i.product_id
JOIN products tp  ON tp.org_id = $1 AND tp.name = dp.name
WHERE i.org_id = 'org_demo_stockroom'
ON CONFLICT DO NOTHING;
