-- 004: third normal form (3NF), and the real tables the tools read.
--
-- The rule: no column depends on another NON-key column. Each fact is stored
-- once, in the table it describes.
--
-- What breaks it in staging.orders_2nf (key: org_id, order_ref):
-- customer_name and customer_city depend on customer_email, which is not the
-- key. The chain is order -> customer email -> customer's city, a "transitive"
-- dependency, so a customer's city is copied onto every order and can differ
-- between them (Karachi Foods shows both Karachi and Hyderabad).
--
-- The fix: a customers table with one row per customer, and orders that point
-- to it by key. Categories get their own table too, so a category is one row
-- with one name: renaming it is one UPDATE, and a product can only point at a
-- category that exists.
--
-- Every table is owned by a company. The company (org_id) is part of every
-- primary key and every foreign key, so no row can point at another
-- company's row, even by mistake (book lesson 19.7). Ids come from identity
-- columns; org_id comes first so each company's rows sit together in the index.

CREATE TABLE customers (
  org_id      text   NOT NULL CHECK (length(org_id) BETWEEN 1 AND 100),
  customer_id bigint GENERATED ALWAYS AS IDENTITY,
  name        text   NOT NULL CHECK (length(name) BETWEEN 1 AND 200),
  email       text   NOT NULL CHECK (email LIKE '%_@_%'),
  city        text   NOT NULL CHECK (length(city) BETWEEN 1 AND 100),
  PRIMARY KEY (org_id, customer_id),
  UNIQUE (org_id, email)           -- one row per customer in each company
);

CREATE TABLE categories (
  org_id      text   NOT NULL,
  category_id bigint GENERATED ALWAYS AS IDENTITY,
  name        text   NOT NULL CHECK (length(name) BETWEEN 1 AND 100),
  PRIMARY KEY (org_id, category_id),
  UNIQUE (org_id, name)
);

CREATE TABLE products (
  org_id      text   NOT NULL,
  product_id  bigint GENERATED ALWAYS AS IDENTITY,
  category_id bigint NOT NULL,
  name        text   NOT NULL CHECK (length(name) BETWEEN 1 AND 200),
  -- Today's catalog price. It changes when the price list changes.
  list_price  numeric(10, 2) NOT NULL CHECK (list_price > 0),
  PRIMARY KEY (org_id, product_id),
  UNIQUE (org_id, name),
  FOREIGN KEY (org_id, category_id) REFERENCES categories (org_id, category_id)
);

CREATE TABLE orders (
  org_id      text   NOT NULL,
  order_id    bigint GENERATED ALWAYS AS IDENTITY,
  order_ref   text   NOT NULL CHECK (order_ref ~ '^SR-[0-9]+$'),
  customer_id bigint NOT NULL,
  ordered_on  date   NOT NULL,
  PRIMARY KEY (org_id, order_id),
  UNIQUE (org_id, order_ref),
  FOREIGN KEY (org_id, customer_id) REFERENCES customers (org_id, customer_id)
);

CREATE TABLE order_items (
  org_id     text    NOT NULL,
  order_id   bigint  NOT NULL,
  product_id bigint  NOT NULL,
  quantity   integer NOT NULL CHECK (quantity > 0),
  -- A COPY ON PURPOSE. Strictly, the price is a fact about the product and
  -- belongs in products.list_price. But an order must keep the price the
  -- customer actually paid: when the June price rise changed list_price, last
  -- year's invoices must not change with it. So we copy the price onto each
  -- line at the moment of sale and never update it afterwards.
  unit_price numeric(10, 2) NOT NULL CHECK (unit_price >= 0),
  PRIMARY KEY (org_id, order_id, product_id),
  FOREIGN KEY (org_id, order_id) REFERENCES orders (org_id, order_id) ON DELETE CASCADE,
  FOREIGN KEY (org_id, product_id) REFERENCES products (org_id, product_id)
);

-- Indexes for the questions the tools ask most (monthly totals per company).
CREATE INDEX orders_org_date_idx ON orders (org_id, ordered_on);
CREATE INDEX order_items_org_product_idx ON order_items (org_id, product_id);

-- Move the data from the 2NF tables.

INSERT INTO categories (org_id, name)
SELECT DISTINCT org_id, category FROM staging.products_2nf;

-- list_price is today's price: what the product sold for on its latest order.
INSERT INTO products (org_id, category_id, name, list_price)
SELECT p.org_id, c.category_id, p.product_name,
       (SELECT l.unit_price
          FROM staging.order_lines_2nf l
          JOIN staging.orders_2nf o USING (org_id, order_ref)
         WHERE l.org_id = p.org_id AND l.product_name = p.product_name
         ORDER BY o.order_date DESC, o.order_ref DESC
         LIMIT 1)
FROM staging.products_2nf p
JOIN categories c ON c.org_id = p.org_id AND c.name = p.category;

-- One row per customer. Their orders disagree about some facts (Karachi Foods'
-- city), so we keep what their LATEST order says: the newest fact wins.
INSERT INTO customers (org_id, name, email, city)
SELECT DISTINCT ON (org_id, customer_email)
       org_id, customer_name, customer_email, customer_city
FROM staging.orders_2nf
ORDER BY org_id, customer_email, order_date DESC, order_ref DESC;

INSERT INTO orders (org_id, order_ref, customer_id, ordered_on)
SELECT o.org_id, o.order_ref, c.customer_id, o.order_date
FROM staging.orders_2nf o
JOIN customers c ON c.org_id = o.org_id AND c.email = o.customer_email
ORDER BY o.org_id, o.order_ref;

INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price)
SELECT l.org_id, o.order_id, p.product_id, l.quantity, l.unit_price
FROM staging.order_lines_2nf l
JOIN orders o   ON o.org_id = l.org_id AND o.order_ref = l.order_ref
JOIN products p ON p.org_id = l.org_id AND p.name = l.product_name;
