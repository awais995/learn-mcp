-- 0002: first normal form (1NF).
--
-- The rule: every cell holds one value of one type, there are no repeating
-- groups, and a key identifies each row.
--
-- What breaks it in staging.flat_sales:
--   * product_name, product_category, unit_price and quantity: four rows hold
--     two values each, split by ";" ("Pens; Coffee", "7.25; 18.00", "1; 3").
--     You can't total a quantity of "1; 3" or join on a name of "Pens; Coffee".
--   * unit_price and quantity are text, so "7.25" is a string, not a number.
--   * The only key is row_no, the row's position in the sheet. It says nothing
--     about what the row is: one product in one order.
--
-- The fix: one row per product per order, real types, and a key that says
-- what a row is: (org_id, order_no, product_name). The four double rows
-- become eight single ones, so 279 rows become 283.

CREATE TABLE staging.sales_lines_1nf (
  org_id           text          NOT NULL,
  order_no         text          NOT NULL,
  order_date       date          NOT NULL,
  customer_name    text          NOT NULL,
  customer_email   text          NOT NULL,
  customer_city    text          NOT NULL,
  product_name     text          NOT NULL,
  product_category text          NOT NULL,
  unit_price       numeric(10,2) NOT NULL CHECK (unit_price >= 0),
  quantity         integer       NOT NULL CHECK (quantity > 0),
  source_row_no    integer       NOT NULL,  -- which spreadsheet row it came from
  PRIMARY KEY (org_id, order_no, product_name)
);

-- unnest() with several arrays walks them side by side: the first product
-- with the first category, price and quantity, then the second, and so on.
-- If a cell had fewer parts than its neighbours, unnest would fill in NULL
-- and NOT NULL above would stop the migration, rather than load a guess.
INSERT INTO staging.sales_lines_1nf
  (org_id, order_no, order_date, customer_name, customer_email, customer_city,
   product_name, product_category, unit_price, quantity, source_row_no)
SELECT f.org_id, f.order_no, f.order_date, f.customer_name, f.customer_email, f.customer_city,
       trim(part.product_name), trim(part.product_category),
       trim(part.unit_price)::numeric(10,2), trim(part.quantity)::integer,
       f.row_no
  FROM staging.flat_sales AS f
 CROSS JOIN LATERAL unnest(
       string_to_array(f.product_name, ';'),
       string_to_array(f.product_category, ';'),
       string_to_array(f.unit_price, ';'),
       string_to_array(f.quantity, ';')
     ) AS part(product_name, product_category, unit_price, quantity);
