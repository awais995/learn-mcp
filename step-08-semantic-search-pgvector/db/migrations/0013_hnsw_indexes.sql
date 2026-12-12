-- Step 8, prompt 8: HNSW indexes for search by meaning.
--
-- Without an index, a search compares the question with every passage of
-- the company (an exact scan). That is a few milliseconds for a few
-- thousand passages, and grows in a straight line. An HNSW index finds the
-- nearest vectors by walking a graph instead, so its time barely grows, but
-- it is approximate and it costs about as much storage again as the vectors
-- themselves. The planner chooses: while a company has few passages, the
-- (org_id, embedding_model) index plus an exact sort is cheaper, and HNSW
-- is only used once that stops being true.
--
-- The trap for a multi-company table: HNSW finds the 40 nearest vectors of
-- ANY company (hnsw.ef_search), then the WHERE org_id filter throws away
-- the other companies' rows, and a company can get one result instead of
-- three, or none, so the tool would abstain wrongly. pgvector 0.8 fixes
-- this with iterative index scans: the search code sets
-- hnsw.iterative_scan = strict_order, and the index keeps walking until
-- three of THIS company's passages are found. So this migration requires
-- pgvector 0.8 or later.

ALTER EXTENSION vector UPDATE;

DO $$
DECLARE
  v text := (SELECT extversion FROM pg_extension WHERE extname = 'vector');
BEGIN
  IF string_to_array(v, '.')::int[] < ARRAY[0, 8] THEN
    RAISE EXCEPTION 'pgvector % is installed; step 8 needs 0.8 or later for filtered HNSW search (iterative index scans).', v;
  END IF;
  RAISE NOTICE 'pgvector %', v;
END
$$;

-- An update can add functions; let the connector call them too (see 0011).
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

-- vector_cosine_ops: the index is built for <=>, the operator the search
-- uses. Default build settings (m = 16, ef_construction = 64).
CREATE INDEX policy_passages_embedding_hnsw ON public.policy_passages USING hnsw (embedding vector_cosine_ops);
CREATE INDEX products_description_embedding_hnsw ON public.products USING hnsw (description_embedding vector_cosine_ops);
