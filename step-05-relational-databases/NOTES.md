# Step 05 notes: relational databases and normal forms

Live MCP URL: https://learn-mcp-step-05.awais-mcp.workers.dev/mcp

## The starting point: a flat spreadsheet

`staging.flat_sales` (migration `0001`) is a year of the demo company's sales,
exactly as the spreadsheet arrived: 279 rows, one per order line, with the
customer's name, email and city and the product's name, category and price
typed again on every row. Every column except the date is text.

Run `npm run neon:demo -- db/demos/flat-sales-anomalies.sql` to see its three
anomalies:

- **Update anomaly.** Harbor Café shows two cities, Karachi and Lahore. They
  moved in June, and only some of their rows were updated.
- **Insert anomaly.** A new customer can't be recorded until they order,
  because every row is an order line.
- **Delete anomaly.** Deleting Riverside Clinic's only order also deletes the
  customer, and Hand Soap (5 L), the only product they bought.

## First normal form (migration `0002`)

**The rule.** One value of one type in every cell, no repeating groups, and a
key that identifies each row.

**What broke it.**
- `product_name`, `product_category`, `unit_price` and `quantity`: four rows
  hold two values each, separated by `;` (for example `Blue Ballpoint Pens; Coffee Beans`).
- `unit_price` and `quantity` are stored as text, not numbers.
- The only key is `row_no`, the row's position in the sheet.

**The fix.** `staging.sales_lines_1nf` has one row per product per order, real
types (`numeric(10,2)`, `integer`) and the key `(org_id, order_no, product_name)`.
The four double rows become eight, so 279 rows become 283.

## Second normal form (migration `0003`)

**The rule.** Be in 1NF, and every non-key column depends on the whole key,
not on part of it.

**What broke it.** With the key `(org_id, order_no, product_name)`:
- `order_date`, `customer_name`, `customer_email` and `customer_city` depend
  on `order_no` alone.
- `product_category` depends on `product_name` alone.
- `unit_price` and `quantity` depend on both (what this order paid for this
  product), so they stay on the line.

**The fix.** There is one table for each part of the key:
`staging.orders_2nf` (key `order_no`), `staging.products_2nf` (key `product_name`)
and `staging.order_lines_2nf` (key `order_no, product_name`), with foreign
keys between them.

**A decision it forced.** A product can only have one category now. "Ink & Toner"
was also typed "Ink and Toner", so the migration keeps "Ink & Toner".

## Third normal form (migration `0004`)

**The rule.** Be in 2NF, and no non-key column depends on another non-key
column.

**What broke it.**
- In `staging.orders_2nf`, `customer_name` and `customer_city` depend on
  `customer_email`, which isn't the key. The chain order → customer → city is
  why the city was stored once per order instead of once per customer, and
  how Harbor Café ended up with two.
- In `staging.products_2nf`, the category name is repeated on every product
  in it. It's a fact of its own, so it gets its own table, and a rename
  happens in one row.

**The fix.** These are the tables the server uses: `categories`, `customers`,
`products`, `orders` and `order_items`.

**Decisions it forced.**
- A customer has one city: the one on their latest order. Harbor Café is in Lahore.
- A product's `list_price` is the price it last sold at.

**The copy we keep on purpose: `order_items.unit_price`.** The catalogue price
lives on `products.list_price`. But what an order paid is a different fact.
A4 paper sold at 5.50 until July 2026 and at 6.00 after. If old orders looked
the price up on `products`, a price rise would rewrite every old invoice and
last year's revenue. So the price is copied onto the order line when the order
is placed, and never changes after that.

**The company in every key (book lesson 19.7).** Every table has `org_id`.
Every primary key starts with it, for example `orders (org_id, order_id)`.
Every foreign key includes it, for example
`orders (org_id, customer_id) → customers (org_id, customer_id)`.
So Postgres itself refuses an order of one company that points at another
company's customer. `test/normalized.test.ts` proves it, with error 23503.

**Constraints.**
- `NOT NULL` on every column.
- `CHECK`: quantity above 0, prices of 0 or more, no blank names, an email
  that looks like one.
- `UNIQUE`: one category name, customer email, product name and order number
  per company.

**The anomalies are gone.**
- **Update:** a city is stored once, on `customers`.
- **Insert:** a customer or product can exist with no orders.
- **Delete:** deleting an order removes only the order and its lines, through
  `ON DELETE CASCADE`.

## ER diagram

```mermaid
erDiagram
    categories ||--o{ products : "groups"
    customers  ||--o{ orders : "places"
    orders     ||--|{ order_items : "contains"
    products   ||--o{ order_items : "sold as"

    categories {
        text org_id PK
        integer category_id PK
        text name "UNIQUE per org"
    }
    customers {
        text org_id PK
        integer customer_id PK
        text name
        text email "UNIQUE per org"
        text city
    }
    products {
        text org_id PK, FK
        integer product_id PK
        integer category_id FK
        text name "UNIQUE per org"
        numeric list_price "CHECK >= 0"
    }
    orders {
        text org_id PK, FK
        integer order_id PK
        text order_no "UNIQUE per org"
        integer customer_id FK
        date order_date
    }
    order_items {
        text org_id PK, FK
        integer order_id PK, FK
        integer product_id PK, FK
        integer quantity "CHECK > 0"
        numeric unit_price "copy on purpose"
    }
```

## Deploying: the read-only role

The live Worker connects as `stockroom_reader`, a login role that belongs to
`stockroom_read` (migration `0005`), which may only `SELECT` from the five
sales tables and `staging.flat_sales`. Make it once per branch in the Neon
SQL Editor, on the `step-05` branch, as `neondb_owner`:

```sql
CREATE ROLE stockroom_reader WITH LOGIN PASSWORD '<a long random password>' IN ROLE stockroom_read;
```

Create it with SQL, not on the console's Roles page: roles made there join
`neon_superuser` and could change data. Generate the password with
`node -e "console.log(require('crypto').randomBytes(24).toString('base64url'))"`.

## The demo company and your own

The sample data belongs to the demo company `org_demo`. To copy it into
your own company:

1. Sign up on the step 5 server (`npm run dev`, then open the sign-in page).
2. Find your company's ID in the step 5 auth database. Use `--local` for
   `npm run dev`, or `--remote` once you've deployed:

   ```
   npx wrangler d1 execute learn-mcp-step-05-auth --local --command "SELECT o.id, o.name FROM organization o JOIN member m ON m.organizationId = o.id JOIN user u ON u.id = m.userId WHERE u.email = 'you@example.com'"
   ```

3. Copy the demo sales into it with `npm run neon:seed:dev -- <that id>`
   (or `neon:seed:step05` for the step-05 branch). Running it twice adds
   nothing the second time.

## Testing in Claude and ChatGPT

Deployed on 2026-12-09 and connected in claude.ai (connector `stockroom_step_5`)
and in ChatGPT (Plugins). My company was seeded on the step-05 branch with
`npm run neon:seed:step05`. I asked both apps the same five prompts:

1. Explain how Stockroom's sales data is organized: what each table holds, how
   the tables link, and why it's split up this way. (`describe_schema`)
2. What was our revenue each month, and which month was best?
   (`answer_business_question`, `monthly_revenue`)
3. Who are our top 5 customers by revenue, and how many orders did each place?
   (`top_customers`)
4. Which customers haven't ordered in the last 90 days? (`inactive_customers`)
5. Why did the old spreadsheet give Harbor Café two different cities, and how
   does the new design stop that happening? (`compare_designs`, `customer_cities`)

Screenshots: `claude.png` and `chatgpt.png` show the first answer, and
`claude2.png` to `claude8.png` and `chatgpt2.png` to `chatgpt14.png` show the rest.

What the test found:

- **A tool bug, now fixed.** ChatGPT reported monthly revenue only from Dec 2025
  to Sep 2026, because `answer_business_question` defaults to 10 rows and
  nothing told the model that 2 of the 12 months were missing. The tool now
  fetches one extra row, returns `truncated: true` and says so in its text, and
  its description tells the model to ask again with a higher limit. A test
  covers it (`says when the limit cut the answer off`); redeployed the same day.
- **ChatGPT added made-up examples.** In the schema answer it invented the
  categories "Electronics, Clothing, Food" and a `customer_id` of 105. Neither
  is in the data.
- **Two answers for "days inactive".** Riverside Clinic's last order was
  17 March 2026. The tool measures inactivity from the company's latest order,
  so ChatGPT said 254 days. Claude counted from today and said 267.

## Practice

Practice: 1C , 2A, 3D, 4B, 5A, 6C, 7B,8D, 9A,10C.

## Reflection

1. What I learned

Before this step, I would have stored all sales information in one large table, including customer names, cities, and order details. Now I understand that 3NF helps us organize data into separate related tables and avoid duplication.

A customer's city belongs in the `customers` table because the city describes the customer, not an individual order. If we store it in `orders`, the same city gets repeated in multiple orders, which can create inconsistent data.

The Worker connects as `stockroom_reader` instead of the database owner because it only needs permission to read sales data. This follows the principle of least privilege and protects the database from accidental changes or deletion.

2. What was hard, and how I got past it

One challenge was that Claude showed sales data for November 2026, but ChatGPT stopped at September. I discovered that the problem was not ChatGPT's ability to handle the data. Our tool was sending only 10 months without telling the model that some records were missing.

We improved the tool by adding a `truncated` indicator and instructions telling the model to ask again when data is incomplete. We also added a test to check this behavior. This taught me that tools must clearly communicate their limitations to AI models.

3. What I'll learn next on my own

I want to understand Row-Level Security (RLS) more deeply. I'll read the Learn materials in Step 6, especially book chapter 19, and the official PostgreSQL documentation page called "Row Security Policies".

One question I want to understand is: How does PostgreSQL know which company is requesting the data and make sure it can only access its own records?
