-- Step 8, prompt 6: let the server write policies, for add_policy_document.
--
-- 0011 gave the connector role (stockroom_app, the role the Worker uses
-- through Hyperdrive) SELECT only. An admin replacing a document needs to
-- delete the old document and insert the new one with its passages, so
-- this adds exactly those rights and nothing more:
--
--   policy_documents  INSERT, DELETE   (no UPDATE: a new version replaces the row)
--   policy_passages   INSERT           (old passages go with their document,
--                                       through ON DELETE CASCADE, which runs
--                                       as the table owner)
--
-- Row-level security is still forced on both tables (0011), and its WITH
-- CHECK means the connector can only write rows of the company set for the
-- transaction. TRUNCATE stays revoked.

GRANT INSERT, DELETE ON public.policy_documents TO stockroom_app;
GRANT INSERT ON public.policy_passages TO stockroom_app;
