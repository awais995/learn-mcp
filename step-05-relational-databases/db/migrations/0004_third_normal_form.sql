-- 0004: third normal form (3NF), and the tables the server will use.
--
-- The rule: be in 2NF, and no non-key column depends on another non-key
-- column. Every fact depends on "the key, the whole key, and nothing but
-- the key".
--
-- What breaks it after 0003:
--   * staging.orders_2nf: customer_name and customer_city depend on
--     customer_email, which is not the key (order_no is). That chain,
--     order -> customer -> city, is why Harbor Café has two cities: the city
--     is stored once per order instead of once per customer.
--   * staging.products_2nf is in 3NF already, but the category is a fact of
--     its own (its spelling, and later things like a tax rate), repeated on
--     every product in it. It gets its own table, so it is typed once and a
--     rename happens in one row. That is what made "Ink and Toner" possible.
--
-- The result, in the public schema:
--   categories    one row per category
--   customers     one row per customer
--   products      one row per product, pointing to its category
--   orders        one row per order, pointing to its customer
--   order_items   one row per product in an order
--
-- The company in every key (book lesson 19.7). Every table has org_id, its
-- primary key starts with org_id, and every foreign key includes org_id. So
-- an order of company A can only point to a customer of company A: Postgres
-- itself refuses a row that points across companies, whatever the code does.
--
-- Two decisions the move forces, written down here:
--   * A customer has ONE city: the one on their most recent order. Harbor
--     Café is in Lahore.
--   * A product's list_price is the price it last sold at. The price each
--     order actually paid stays on order_items.unit_price (see below).

CREATE TABLE categories (
  org_id      text    NOT NULL,
  category_id integer GENERATED ALWAYS AS IDENTITY,
  name        text    NOT NULL CHECK (length(trim(name)) > 0),
  PRIMARY KEY (org_id, category_id),
  UNIQUE (org_id, name)  -- one "Ink & Toner" per company, never two spellings
);

CREATE TABLE customers (
  org_id      text    NOT NULL,
  customer_id integer GENERATED ALWAYS AS IDENTITY,
  name        text    NOT NULL CHECK (length(trim(name)) > 0),
  email       text    NOT NULL CHECK (email LIKE '_%@_%._%'),
  city        text    NOT NULL CHECK (length(trim(city)) > 0),
  PRIMARY KEY (org_id, customer_id),
  UNIQUE (org_id, email)  -- the same customer can't be added twice
);

CREATE TABLE products (
  org_id      text          NOT NULL,
  product_id  integer       GENERATED ALWAYS AS IDENTITY,
  category_id integer       NOT NULL,
  name        text          NOT NULL CHECK (length(trim(name)) > 0),
  list_price  numeric(10,2) NOT NULL CHECK (list_price >= 0),
  PRIMARY KEY (org_id, product_id),
  UNIQUE (org_id, name),
  FOREIGN KEY (org_id, category_id) REFERENCES categories (org_id, category_id)
);

CREATE TABLE orders (
  org_id      text    NOT NULL,
  order_id    integer GENERATED ALWAYS AS IDENTITY,
  order_no    text    NOT NULL CHECK (length(trim(order_no)) > 0),  -- the number the customer sees
  customer_id integer NOT NULL,
  order_date  date    NOT NULL,
  PRIMARY KEY (org_id, order_id),
  UNIQUE (org_id, order_no),
  FOREIGN KEY (org_id, customer_id) REFERENCES customers (org_id, customer_id)
);

CREATE TABLE order_items (
  org_id     text          NOT NULL,
  order_id   integer       NOT NULL,
  product_id integer       NOT NULL,
  quantity   integer       NOT NULL CHECK (quantity > 0),
  -- A copy on purpose. 3NF says a product's price lives on products, and
  -- list_price does. But this is a different fact: what THIS order paid,
  -- on the day it was placed. A4 paper cost 5.50 until July 2026 and 6.00
  -- after. If order_items looked the price up on products instead, raising
  -- the price would quietly change every old order, its invoice and last
  -- year's revenue. So the sale price is copied here when the order is made,
  -- and never changes afterwards.
  unit_price numeric(10,2) NOT NULL CHECK (unit_price >= 0),
  PRIMARY KEY (org_id, order_id, product_id),  -- a product appears once per order
  -- Deleting an order deletes its lines; nothing else is lost (no delete anomaly).
  FOREIGN KEY (org_id, order_id) REFERENCES orders (org_id, order_id) ON DELETE CASCADE,
  FOREIGN KEY (org_id, product_id) REFERENCES products (org_id, product_id)
);

-- Indexes for the foreign keys that aren't the start of a primary key, so
-- "this customer's orders" and "lines with this product" stay fast.
CREATE INDEX orders_customer_idx ON orders (org_id, customer_id);
CREATE INDEX order_items_product_idx ON order_items (org_id, product_id);
CREATE INDEX products_category_idx ON products (org_id, category_id);

-- Move the data. New rows get their IDs from the identity columns; the joins
-- on names, emails and order numbers find them again.

INSERT INTO categories (org_id, name)
SELECT DISTINCT org_id, product_category FROM staging.products_2nf;

INSERT INTO customers (org_id, name, email, city)
SELECT DISTINCT ON (org_id, customer_email) org_id, customer_name, customer_email, customer_city
  FROM staging.orders_2nf
 ORDER BY org_id, customer_email, order_date DESC, order_no DESC;  -- most recent order wins

INSERT INTO products (org_id, category_id, name, list_price)
SELECT p.org_id, c.category_id, p.product_name, last_sale.unit_price
  FROM staging.products_2nf AS p
  JOIN categories AS c ON c.org_id = p.org_id AND c.name = p.product_category
  JOIN LATERAL (
        SELECT l.unit_price
          FROM staging.order_lines_2nf AS l
          JOIN staging.orders_2nf AS o ON o.org_id = l.org_id AND o.order_no = l.order_no
         WHERE l.org_id = p.org_id AND l.product_name = p.product_name
         ORDER BY o.order_date DESC, o.order_no DESC
         LIMIT 1
       ) AS last_sale ON true;

INSERT INTO orders (org_id, order_no, customer_id, order_date)
SELECT o.org_id, o.order_no, c.customer_id, o.order_date
  FROM staging.orders_2nf AS o
  JOIN customers AS c ON c.org_id = o.org_id AND c.email = o.customer_email
 ORDER BY o.order_date, o.order_no;

INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price)
SELECT l.org_id, o.order_id, p.product_id, l.quantity, l.unit_price
  FROM staging.order_lines_2nf AS l
  JOIN orders   AS o ON o.org_id = l.org_id AND o.order_no = l.order_no
  JOIN products AS p ON p.org_id = l.org_id AND p.name = l.product_name;
