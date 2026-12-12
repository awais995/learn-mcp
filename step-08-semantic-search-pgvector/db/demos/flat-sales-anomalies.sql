-- The three anomalies of the flat spreadsheet (staging.flat_sales).
-- Run with: npm run neon:demo -- db/demos/flat-sales-anomalies.sql
-- (or paste it into the Neon SQL Editor on your dev branch).
-- Every change is inside BEGIN ... ROLLBACK, so the table is the same afterwards.

-- 1a. UPDATE ANOMALY, already in the data: one customer, two cities.
-- The city is stored on every order line, so a move means updating many
-- rows, and the sheet's owner updated only some of them.
SELECT customer_name, customer_email,
       string_agg(DISTINCT customer_city, ' and ') AS cities,
       count(*) AS rows_for_this_customer
  FROM staging.flat_sales
 GROUP BY customer_name, customer_email
HAVING count(DISTINCT customer_city) > 1;

-- 1b. Which rows say what.
SELECT customer_city, count(*) AS rows, min(order_date) AS first_order, max(order_date) AS last_order
  FROM staging.flat_sales
 WHERE customer_email = 'orders@harborcafe.example'
 GROUP BY customer_city;

-- 1c. Make it happen again: Green Leaf Grocers moves to Hyderabad, and we
-- update the city on one order only (SO-1006, their first), as a busy
-- person would.
BEGIN;
UPDATE staging.flat_sales SET customer_city = 'Hyderabad'
 WHERE order_no = 'SO-1006';
SELECT customer_city, count(*) AS rows
  FROM staging.flat_sales
 WHERE customer_email = 'accounts@greenleaf.example'
 GROUP BY customer_city;
ROLLBACK;

-- 2. INSERT ANOMALY: a new customer, Lotus Bakery, signs up but hasn't
-- ordered yet. Every row is an order line, so there is nowhere to put them
-- without inventing an order. Postgres refuses (order_no is NOT NULL).
BEGIN;
INSERT INTO staging.flat_sales (org_id, row_no, customer_name, customer_email, customer_city)
VALUES ('org_demo', 1000, 'Lotus Bakery', 'hello@lotusbakery.example', 'Karachi');
ROLLBACK;

-- 3. DELETE ANOMALY: Riverside Clinic cancels its only order. Deleting the
-- order lines also deletes everything we knew about the customer, and about
-- Hand Soap (5 L), the product only they bought.
BEGIN;
SELECT count(*) AS riverside_rows_before FROM staging.flat_sales
 WHERE customer_email = 'supplies@riversideclinic.example';
DELETE FROM staging.flat_sales WHERE order_no = (
  SELECT DISTINCT order_no FROM staging.flat_sales
   WHERE customer_email = 'supplies@riversideclinic.example');
SELECT
  (SELECT count(*) FROM staging.flat_sales WHERE customer_email = 'supplies@riversideclinic.example') AS riverside_rows_after,
  (SELECT count(*) FROM staging.flat_sales WHERE product_name = 'Hand Soap (5 L)') AS hand_soap_rows_after;
ROLLBACK;
