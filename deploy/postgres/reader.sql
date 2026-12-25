-- The account for asking Hail, for people and their AI assistants.
--
-- An administrator of the database runs this once after `hail migrate`, and
-- again after an update of Hail. It can be repeated.
--
--   psql "$HAIL_DATABASE_URL" -v ON_ERROR_STOP=1 -f deploy/postgres/reader.sql
--
-- It makes the role `hail_reader` and the schema `hail_read` with one view
-- for each table that `hail status` reads. The views have the names of the
-- tables and hold only what an answer may contain: codes, commits, times and
-- counts. The role may read the views and nothing else, so no payload, error,
-- patch, prompt, comment, finding or name of a person can be read with it.
--
-- Then give each reader an account of their own, with a password that is used
-- nowhere else:
--
--   CREATE ROLE status_alice LOGIN PASSWORD '...' IN ROLE hail_reader;
--
-- and put its connection string into HAIL_READ_DATABASE_URL.
--
-- A migration that changes a column behind a view is refused by Postgres. Run
-- `DROP SCHEMA hail_read CASCADE`, migrate, and run this file again.

BEGIN;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'hail_reader') THEN
    CREATE ROLE hail_reader NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS;
  END IF;
END
$$;

CREATE SCHEMA IF NOT EXISTS hail_read;

-- A reason code of Hail, or null for any other text.
CREATE OR REPLACE FUNCTION hail_read.code(value text) RETURNS text LANGUAGE sql IMMUTABLE AS
$$ SELECT CASE WHEN length(value) <= 80 AND value ~ '^[a-z][a-z0-9]*(-[a-z0-9]+)*$' THEN value END $$;

-- The reasons in a list of conditions, and nothing else of it.
CREATE OR REPLACE FUNCTION hail_read.reasons(list jsonb) RETURNS jsonb LANGUAGE sql IMMUTABLE AS
$$ SELECT COALESCE(jsonb_agg(jsonb_build_object('reason', COALESCE(hail_read.code(r->>'reason'), ''))), '[]')
     FROM jsonb_array_elements(CASE jsonb_typeof(list) WHEN 'array' THEN list ELSE '[]' END) r $$;

-- The conditions of a finished step: the code of each, never its sentence.
CREATE OR REPLACE FUNCTION hail_read.blockers(list jsonb) RETURNS jsonb LANGUAGE sql IMMUTABLE AS
$$ SELECT COALESCE(jsonb_agg(jsonb_build_object(
            'id', COALESCE(hail_read.code(b->>'id'), ''), 'detail', hail_read.code(b->>'detail'))), '[]')
     FROM jsonb_array_elements(CASE jsonb_typeof(list) WHEN 'array' THEN list ELSE '[]' END) b $$;

-- The state of each pull request at the last poll.
CREATE OR REPLACE FUNCTION hail_read.polled(prs jsonb) RETURNS jsonb LANGUAGE sql IMMUTABLE AS
$$ SELECT COALESCE(jsonb_object_agg(key, jsonb_build_object('state', hail_read.code(value->>'state'))), '{}')
     FROM jsonb_each(CASE jsonb_typeof(prs) WHEN 'object' THEN prs ELSE '{}' END) $$;

CREATE OR REPLACE VIEW hail_read.thread AS
  SELECT thread_key, repo, pr, forge, head_sha, closed_at, updated_at FROM thread;

CREATE OR REPLACE VIEW hail_read.opt_in AS
  SELECT thread_key, shadow, opted_in_at, created_at FROM opt_in;

CREATE OR REPLACE VIEW hail_read.job AS
  SELECT id, kind, thread_key, state, available_at, claimed_at, heartbeat_at, finished_at, created_at,
         COALESCE(hail_read.code(wait_reason), CASE WHEN wait_reason IS NOT NULL THEN '' END) AS wait_reason,
         jsonb_build_object('headSha', substring(payload->>'headSha' FROM '^[0-9a-f]{7,64}$')) AS payload,
         CASE WHEN outcome IS NOT NULL THEN jsonb_build_object(
           'kind', hail_read.code(outcome->>'kind'), 'reason', hail_read.code(outcome->>'reason'),
           'blockers', hail_read.blockers(outcome->'blockers')) END AS outcome
    FROM job;

CREATE OR REPLACE VIEW hail_read.agent_run AS
  SELECT job_id, thread_key, started_at, last_activity_at, finished_at FROM agent_run;

CREATE OR REPLACE VIEW hail_read.thread_wait AS
  SELECT thread_key, COALESCE(hail_read.code(reason), '') AS reason, created_at, expires_at FROM thread_wait;

CREATE OR REPLACE VIEW hail_read.effect AS
  SELECT thread_key, kind, state, head, updated_at,
         jsonb_build_object('shadow', detail->'shadow' = 'true', 'state', hail_read.code(detail->>'state'),
                            'reason', hail_read.code(detail->>'reason')) AS detail
    FROM effect WHERE kind IN ('notice.terminal', 'merge', 'fix-push');

CREATE OR REPLACE VIEW hail_read.shadow_decision AS
  SELECT thread_key, head_sha, outcome, decided_at,
         jsonb_build_object('because', hail_read.reasons(detail->'because'),
                            'onlyIf', hail_read.reasons(detail->'onlyIf')) AS detail
    FROM shadow_decision;

CREATE OR REPLACE VIEW hail_read.hold AS
  SELECT thread_key, placed_at, lifted_at FROM hold;

CREATE OR REPLACE VIEW hail_read.verdict AS
  SELECT thread_key, shadow, seq, head_sha, source, verdict, recorded_at FROM verdict;

CREATE OR REPLACE VIEW hail_read.poll_cursor AS
  SELECT repo_key, updated_at, jsonb_build_object('prs', hail_read.polled(cursor->'prs')) AS cursor
    FROM poll_cursor;

REVOKE ALL ON SCHEMA hail_read FROM PUBLIC;
REVOKE ALL ON ALL TABLES IN SCHEMA hail_read FROM PUBLIC;
GRANT USAGE ON SCHEMA hail_read TO hail_reader;
GRANT SELECT ON ALL TABLES IN SCHEMA hail_read TO hail_reader;

COMMIT;
