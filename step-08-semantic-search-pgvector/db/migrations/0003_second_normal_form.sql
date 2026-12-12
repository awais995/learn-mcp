-- 0003: second normal form (2NF).
--
-- The rule: be in 1NF, and every non-key column depends on the WHOLE key,
-- not on part of it. (Only a table with a composite key can break it.)
--
-- staging.sales_lines_1nf has the key (org_id, order_no, product_name).
-- Within one company, what does each other column depend on?
--   * order_date, customer_name, customer_email, customer_city: on order_no
--     alone. Every line of an order repeats them. Part of the key: breaks 2NF.
--   * product_category: on product_name alone. Part of the key: breaks 2NF.
--   * unit_price and quantity: on the order AND the product together (what
--     this order paid for this product, and how many). They stay on the line.
--
-- The fix: a table for each part of the key, and the line keeps only what
-- needs both.
--   staging.orders_2nf       one row per order    key (org_id, order_no)
--   staging.products_2nf     one row per product  key (org_id, product_name)
--   staging.order_lines_2nf  one row per line     key (org_id, order_no, product_name)
--
-- Moving the data forces a decision the spreadsheet never had to make: a
-- product's category must now be ONE value. "Ink & Toner" was also typed
-- "Ink and Toner", so we pick the spelling used most and say so here.

CREATE TABLE staging.orders_2nf (
  org_id         text NOT NULL,
  order_no       text NOT NULL,
  order_date     date NOT NULL,
  customer_name  text NOT NULL,
  customer_email text NOT NULL,
  customer_city  text NOT NULL,
  PRIMARY KEY (org_id, order_no)
);

CREATE TABLE staging.products_2nf (
  org_id           text NOT NULL,
  product_name     text NOT NULL,
  product_category text NOT NULL,
  PRIMARY KEY (org_id, product_name)
);

CREATE TABLE staging.order_lines_2nf (
  org_id       text          NOT NULL,
  order_no     text          NOT NULL,
  product_name text          NOT NULL,
  unit_price   numeric(10,2) NOT NULL CHECK (unit_price >= 0),
  quantity     integer       NOT NULL CHECK (quantity > 0),
  PRIMARY KEY (org_id, order_no, product_name),
  FOREIGN KEY (org_id, order_no) REFERENCES staging.orders_2nf (org_id, order_no),
  FOREIGN KEY (org_id, product_name) REFERENCES staging.products_2nf (org_id, product_name)
);

-- Every line of an order carries the same date and customer, so DISTINCT
-- leaves one row per order. If two lines disagreed, the primary key would
-- stop the migration instead of keeping one of them silently.
INSERT INTO staging.orders_2nf
SELECT DISTINCT org_id, order_no, order_date, customer_name, customer_email, customer_city
  FROM staging.sales_lines_1nf;

-- The category decision: "Ink and Toner" becomes "Ink & Toner".
INSERT INTO staging.products_2nf
SELECT DISTINCT org_id, product_name,
       CASE product_category WHEN 'Ink and Toner' THEN 'Ink & Toner' ELSE product_category END
  FROM staging.sales_lines_1nf;

INSERT INTO staging.order_lines_2nf
SELECT org_id, order_no, product_name, unit_price, quantity
  FROM staging.sales_lines_1nf;
