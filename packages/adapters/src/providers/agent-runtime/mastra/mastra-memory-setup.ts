import pg from "pg";
import { SCHEMA, stores } from "./mastra-runtime.js";

// hand-rolled: HR-41 UNAPPROVED (awaiting owner approval)
/** The app run in the id of what Mastra keeps for it (see `idGenerator`). */
const RUN_OF_ID = "([^:]+):[0-9a-f-]{36}$";

/**
 * Mastra's tables are reached only through row policies: a table is kept under a Space by its
 * resource, by its thread, or by the app run in its run id (Mastra's run ids are the app run's id
 * and a random UUID, see `idGenerator`; the claims it writes carry one with a prefix). A table
 * with none of these, such as one a Mastra upgrade adds, stops the migrate instead of being left
 * open or closed to the app.
 */
const ACCESS = `
DO $access$
DECLARE
  t text;
  key text;
  rule text;
  space text := '''space:'' || NULLIF(current_setting(''app.space_id'', true), '''') || '':''';
BEGIN
  GRANT USAGE ON SCHEMA ${SCHEMA} TO rakazo_app;
  FOR t IN SELECT tablename FROM pg_tables WHERE schemaname = '${SCHEMA}' LOOP
    SELECT column_name INTO key FROM information_schema.columns
      WHERE table_schema = '${SCHEMA}' AND table_name = t
      ORDER BY array_position(ARRAY['resourceId', 'run_id', 'runId', 'thread_id'], column_name::text)
      LIMIT 1;
    rule := CASE
      WHEN t = 'mastra_resources' THEN 'starts_with(id, ' || space || ')'
      WHEN key = 'resourceId' THEN 'starts_with("resourceId", ' || space || ')'
      WHEN key IN ('run_id', 'runId') THEN format(
        'EXISTS (SELECT 1 FROM public.runs r WHERE r.id = substring(%I.%I FROM ''${RUN_OF_ID}''))',
        t, key)
      WHEN key = 'thread_id' THEN format(
        'EXISTS (SELECT 1 FROM ${SCHEMA}.mastra_threads h WHERE h.id = %I.thread_id)', t)
    END;
    IF rule IS NULL THEN
      RAISE EXCEPTION 'Mastra table ${SCHEMA}.% has no resource, run or thread to keep it under a Space', t;
    END IF;
    EXECUTE format('ALTER TABLE ${SCHEMA}.%2$I ENABLE ROW LEVEL SECURITY;
      DROP POLICY IF EXISTS %1$I ON ${SCHEMA}.%2$I;
      DROP POLICY IF EXISTS %3$I ON ${SCHEMA}.%2$I;
      CREATE POLICY %1$I ON ${SCHEMA}.%2$I USING (%4$s);
      CREATE POLICY %3$I ON ${SCHEMA}.%2$I USING ((SELECT app_rls_bypass()));
      GRANT SELECT, INSERT, UPDATE, DELETE ON ${SCHEMA}.%2$I TO rakazo_app', t || '_tenant', t, t || '_system', rule);
  END LOOP;
END $access$;
`;

// hand-rolled: HR-121 UNAPPROVED (awaiting owner approval)
/**
 * Mastra forgets what the app deletes, in the same transaction, the database's own cascades
 * included. A deleted message takes what its run stored with it; a chat left with no messages (a
 * cleared one) or deleted takes all its threads and every run's paused state, claims and fences;
 * a deleted run takes its own. A chat's deletion cascades as the owner, so the row policies,
 * which hide a deleted run's records, do not stop it.
 */
const FORGET = `
DROP TRIGGER IF EXISTS mastra_forget_thread ON public.threads;
DROP FUNCTION IF EXISTS ${SCHEMA}.forget_thread();
CREATE OR REPLACE FUNCTION ${SCHEMA}.forget() RETURNS trigger LANGUAGE plpgsql AS $f$
DECLARE
  chats text[];
  emptied text[] := '{}';
  runs text[] := '{}';
  t text;
  key text;
BEGIN
  IF TG_TABLE_NAME = 'threads' THEN
    chats := ARRAY(SELECT id FROM gone);
    emptied := chats;
  ELSE
    chats := ARRAY(SELECT DISTINCT "threadId" FROM gone);
  END IF;
  IF TG_TABLE_NAME = 'runs' THEN
    runs := ARRAY(SELECT id FROM gone);
  ELSIF TG_TABLE_NAME = 'messages' THEN
    emptied := ARRAY(SELECT c FROM unnest(chats) c
      WHERE NOT EXISTS (SELECT 1 FROM public.messages m WHERE m."threadId" = c));
    runs := ARRAY(SELECT "runId" FROM gone WHERE "runId" IS NOT NULL
      UNION SELECT id FROM public.runs WHERE "threadId" = ANY(emptied));
  END IF;
  WITH dropped AS (
    DELETE FROM ${SCHEMA}.mastra_threads WHERE split_part(id, ':', 1) = ANY(emptied) RETURNING id
  ) DELETE FROM ${SCHEMA}.mastra_messages WHERE thread_id IN (SELECT id FROM dropped);
  IF cardinality(runs) = 0 THEN RETURN NULL; END IF;
  DELETE FROM ${SCHEMA}.mastra_messages WHERE substring(id FROM '${RUN_OF_ID}') = ANY(runs)
    AND thread_id IN (SELECT id FROM ${SCHEMA}.mastra_threads WHERE split_part(id, ':', 1) = ANY(chats));
  FOR t, key IN SELECT table_name, column_name FROM information_schema.columns
    WHERE table_schema = '${SCHEMA}' AND column_name IN ('run_id', 'runId') LOOP
    EXECUTE format('DELETE FROM ${SCHEMA}.%I WHERE substring(%I FROM %L) = ANY($1)', t, key, '${RUN_OF_ID}')
      USING runs;
  END LOOP;
  RETURN NULL;
END $f$;
CREATE OR REPLACE TRIGGER mastra_forget AFTER DELETE ON public.threads
  REFERENCING OLD TABLE AS gone FOR EACH STATEMENT EXECUTE FUNCTION ${SCHEMA}.forget();
CREATE OR REPLACE TRIGGER mastra_forget AFTER DELETE ON public.messages
  REFERENCING OLD TABLE AS gone FOR EACH STATEMENT EXECUTE FUNCTION ${SCHEMA}.forget();
CREATE OR REPLACE TRIGGER mastra_forget AFTER DELETE ON public.runs
  REFERENCING OLD TABLE AS gone FOR EACH STATEMENT EXECUTE FUNCTION ${SCHEMA}.forget();
`;

/**
 * Creates Mastra's schema, memory and paused-run tables (`PgDB.createTable` creates the schema)
 * and gives the app role access to each under its row policy. `pnpm db:migrate` runs it as the
 * owner after the migrations, every time, so it covers whatever tables the installed Mastra keeps.
 */
export async function migrateAgentMemory(migrationUrl: string): Promise<void> {
  const pool = new pg.Pool({ connectionString: migrationUrl, max: 1 });
  try {
    for (const store of Object.values(stores(pool))) await store.init();
    await pool.query(ACCESS);
    // hand-rolled: HR-121 UNAPPROVED (awaiting owner approval)
    await pool.query(FORGET);
  } finally {
    await pool.end();
  }
}
