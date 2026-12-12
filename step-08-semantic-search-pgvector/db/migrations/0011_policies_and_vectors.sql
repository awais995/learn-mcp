-- 0011: search by meaning (book lessons 19.13 to 19.16): pgvector, each
-- company's sales policies split into passages, and a description for every
-- product, each with room for its embedding.
--
-- An embedding is the list of numbers a model makes from a text, so that
-- texts with similar meaning get similar numbers. This step's model,
-- bge-m3 on Workers AI, makes 1,024 of them, so every column is vector(1024).
-- A vector from another model can't go in these columns, and can't be
-- compared with these even if it had the same length: every row also
-- records the model that made it, and a search reads only rows from the
-- model it embedded the question with.
--
-- The scripts that run this file:
--   npm run neon:migrate:all:dev | :step08   (every tenant database: the
--   shared one and each dedicated one, scripts/migrate-all.ts)
-- pgvector belongs to one database, not the whole Neon project, so this file
-- turns it on in each of them.

CREATE EXTENSION IF NOT EXISTS vector;

-- The connector role (stockroom_app) must be able to call pgvector's
-- functions, because the <=> operator is one. Migration 0008 stopped new
-- functions from being callable by everyone, so grant exactly the
-- extension's own functions and nothing else in the schema. (Where the
-- extension's functions belong to another role, as with a trusted extension,
-- Postgres only warns here and everyone may already call them.)
DO $$
DECLARE
  fn regprocedure;
BEGIN
  FOR fn IN
    SELECT p.oid::regprocedure
      FROM pg_depend d
      JOIN pg_extension e ON e.oid = d.refobjid AND e.extname = 'vector'
      JOIN pg_proc p ON p.oid = d.objid
     WHERE d.classid = 'pg_proc'::regclass AND d.deptype = 'e'
  LOOP
    EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO stockroom_app', fn);
  END LOOP;
END
$$;

-- One row per policy document a company has, such as its discount rules.
--   document_id   a short name the company picks, such as 'discounts'. With
--                 org_id it is the key, so two companies can both have a
--                 'discounts' document and never touch each other's.
--   file_name     where the text came from (policies/<company>/discounts.md),
--                 part of every citation, so a person can open it and check.
--   content_sha256 a fingerprint of the whole text as loaded: re-loading the
--                 same text changes nothing, and a changed text is noticed.
CREATE TABLE public.policy_documents (
  org_id         text        NOT NULL CHECK (org_id <> ''),
  document_id    text        NOT NULL CHECK (document_id ~ '^[a-z0-9][a-z0-9-]{0,62}$'),
  title          text        NOT NULL CHECK (length(trim(title)) BETWEEN 1 AND 200),
  file_name      text        NOT NULL CHECK (length(trim(file_name)) BETWEEN 1 AND 200),
  content_sha256 char(64)    NOT NULL CHECK (content_sha256 ~ '^[0-9a-f]{64}$'),
  updated_at     timestamptz NOT NULL DEFAULT now(),
  updated_by     text        NOT NULL CHECK (updated_by <> ''),
  PRIMARY KEY (org_id, document_id)
);

-- One row per passage: one numbered rule of one document.
--   line          the line in the file where the rule starts, counting the
--                 title and blank lines, so "discounts.md, line 5" is the
--                 line you see when you open the file. The citation.
--   embedding     the rule's 1,024 numbers, from embedding_model.
-- The company and the embedding are on the SAME row on purpose. If the
-- vectors lived in their own table, joined to the company afterwards, a
-- vector index would pick its nearest candidates from every company first
-- and the join would then throw most of them away: the search would quietly
-- return fewer, or wrong, passages (lesson 19.13). Here, the company filter
-- and the distance are on one row.
-- Deleting a document deletes its passages (ON DELETE CASCADE), so a
-- document is replaced by deleting it and loading the new version.
CREATE TABLE public.policy_passages (
  org_id          text         NOT NULL,
  document_id     text         NOT NULL,
  line            integer      NOT NULL CHECK (line > 0),
  content         text         NOT NULL CHECK (length(trim(content)) BETWEEN 1 AND 1000),
  content_sha256  char(64)     NOT NULL CHECK (content_sha256 ~ '^[0-9a-f]{64}$'),
  embedding       vector(1024) NOT NULL,
  embedding_model text         NOT NULL CHECK (embedding_model <> ''),
  PRIMARY KEY (org_id, document_id, line),
  FOREIGN KEY (org_id, document_id) REFERENCES public.policy_documents (org_id, document_id) ON DELETE CASCADE
);

-- A search narrows to one company and one model before it compares vectors.
-- No vector index yet: with a few dozen passages an exact search (every row
-- of the company compared) is fast and never misses. Prompt 8 adds an HNSW
-- index and checks with EXPLAIN when it starts to matter.
CREATE INDEX policy_passages_company_model ON public.policy_passages (org_id, embedding_model);

-- Products: a plain description for search by meaning ("something to keep
-- the break room stocked" should find coffee and cups, though neither name
-- says so), and room for its embedding. The embedding and its model are
-- set together or not at all; `npm run embed` fills them in.
ALTER TABLE public.products
  ADD COLUMN description           text CHECK (description IS NULL OR length(trim(description)) BETWEEN 1 AND 500),
  ADD COLUMN description_embedding vector(1024),
  ADD COLUMN description_model     text,
  ADD CONSTRAINT products_embedding_with_model
    CHECK ((description_embedding IS NULL) = (description_model IS NULL));

-- One plain sentence per sample product, for every company that sells it:
-- the demo company and every company copied from it (scripts/copy-demo.ts
-- copies descriptions from now on). Products are matched by name, the
-- demo catalogue's key. A company's own products with other names keep no
-- description until someone writes one.
-- This updates many companies at once, which only the owner can do: on Neon
-- neondb_owner has BYPASSRLS. A role without it would see no rows here
-- (no company is set) and update nothing, so the count below would say 0.
DO $$
DECLARE
  updated integer;
BEGIN
  UPDATE public.products AS p
     SET description = d.description
    FROM (VALUES
      ('A4 Copy Paper (500 sheets)',      'Standard white office paper for everyday printing and photocopying, sold as one ream.'),
      ('A3 Copy Paper (500 sheets)',      'Large white sheets for printing posters, plans and wide spreadsheets, sold as one ream.'),
      ('Sticky Notes (12 pads)',          'Small yellow self-adhesive notes for quick reminders on desks, screens and documents.'),
      ('Lever Arch File',                 'A sturdy ring binder that holds hundreds of punched pages of invoices or records.'),
      ('Box File',                        'A stiff cardboard box with a lid for storing loose papers and archived records on a shelf.'),
      ('Document Wallets (pack of 25)',   'Thin card folders with a flap for carrying and sorting loose papers between desks.'),
      ('Black Toner Cartridge',           'Replacement black toner for laser printers when printouts come out faint or streaky.'),
      ('Colour Ink Set',                  'Cyan, magenta, yellow and black ink cartridges for an inkjet printer that prints in colour.'),
      ('Black Gel Pens (box of 12)',      'Smooth-writing black pens for signing contracts, forms and cheques.'),
      ('Blue Ballpoint Pens (box of 50)', 'Cheap everyday blue pens in bulk for reception desks, counters and staff.'),
      ('Whiteboard Markers (set of 4)',   'Dry-erase markers in four colours for writing on whiteboards in meetings and classrooms.'),
      ('Coffee Beans (1 kg)',             'Roasted coffee beans for the office coffee machine, enough for many cups for staff and visitors.'),
      ('Paper Cups (pack of 100)',        'Disposable cups for hot or cold drinks at a water cooler or coffee machine.'),
      ('Hand Soap (5 L)',                 'A large refill of liquid soap for washroom and kitchen dispensers, to keep hands clean.')
    ) AS d(name, description)
   WHERE p.name = d.name;
  GET DIAGNOSTICS updated = ROW_COUNT;
  RAISE NOTICE '0011: described % product rows', updated;
END
$$;

-- The same row-level security as every other table with org_id (0008):
-- forced, so the owner is subject to it too, and failing closed when no
-- company is set for the transaction.
DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['public.policy_documents', 'public.policy_passages'] LOOP
    EXECUTE format('ALTER TABLE %s ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %s FORCE ROW LEVEL SECURITY', t);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %s AS PERMISSIVE FOR ALL TO PUBLIC
         USING (org_id = current_setting(''app.tenant_id'', true))
         WITH CHECK (org_id = current_setting(''app.tenant_id'', true))',
      t);
  END LOOP;
END
$$;

-- The connector may only read policies for now (search_sales_policy).
-- Writing them (add_policy_document, prompt 6) gets its own grant then, in
-- its own migration. The owner's `npm run embed` loads them meanwhile.
-- products needs nothing new: the connector already reads it, and reads
-- every column of it, the new ones included.
GRANT SELECT ON public.policy_documents, public.policy_passages TO stockroom_app;
REVOKE TRUNCATE ON public.policy_documents, public.policy_passages FROM PUBLIC, stockroom_app, stockroom_read, CURRENT_USER;
