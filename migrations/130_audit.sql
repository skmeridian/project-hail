-- Authorization audit trail and command rate-limit records.
-- Re-runnable: every statement is idempotent.

-- One row per authorization decision and per operator change. Append-only:
-- rows are never updated, and are deleted only by the retention prune.
CREATE TABLE IF NOT EXISTS audit (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  at timestamptz NOT NULL DEFAULT now(),
  -- A forge login, an operator name, or 'system'. Never an e-mail address.
  actor text NOT NULL,
  -- The forge's stable account id for a forge actor; logins can be renamed or re-registered.
  actor_id text,
  actor_kind text NOT NULL CHECK (actor_kind IN ('forge', 'operator', 'system')),
  role text,
  action text NOT NULL,
  outcome text NOT NULL CHECK (outcome IN ('allowed', 'denied', 'changed')),
  -- Stable reason code for a denial.
  reason text,
  forge_id text,
  repo text,
  pr integer,
  thread_key text,
  -- For 'changed' rows: the value before and after. Never a secret.
  old_value jsonb,
  new_value jsonb,
  detail jsonb
);

CREATE INDEX IF NOT EXISTS audit_at_idx ON audit (at);
CREATE INDEX IF NOT EXISTS audit_thread_idx ON audit (thread_key, id) WHERE thread_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS audit_actor_idx ON audit (actor, id);

-- Refuses every UPDATE and TRUNCATE, and every DELETE that is not the
-- retention prune (which sets hail.audit_prune locally to its own transaction).
CREATE OR REPLACE FUNCTION audit_append_only() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' AND current_setting('hail.audit_prune', true) = 'on' THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION 'audit is append-only (% refused)', TG_OP
    USING ERRCODE = 'insufficient_privilege';
END;
$$;

DROP TRIGGER IF EXISTS audit_append_only_row ON audit;
CREATE TRIGGER audit_append_only_row
  BEFORE UPDATE OR DELETE ON audit
  FOR EACH ROW EXECUTE FUNCTION audit_append_only();

DROP TRIGGER IF EXISTS audit_append_only_truncate ON audit;
CREATE TRIGGER audit_append_only_truncate
  BEFORE TRUNCATE ON audit
  FOR EACH STATEMENT EXECUTE FUNCTION audit_append_only();

-- One row per authorized command that was counted against the rate limits.
-- The per-account and per-pull-request limits are counts of these rows in a
-- sliding window. spend_id is derived from the comment id, so a redelivered
-- event finds its row and is not counted again.
CREATE TABLE IF NOT EXISTS authz_command_spend (
  spend_id text PRIMARY KEY,
  -- Forge id and stable account id (never the login).
  actor_key text NOT NULL,
  -- Forge id and thread key.
  pr_key text NOT NULL,
  at timestamptz NOT NULL
);

CREATE INDEX IF NOT EXISTS authz_command_spend_actor_idx ON authz_command_spend (actor_key, at);
CREATE INDEX IF NOT EXISTS authz_command_spend_pr_idx ON authz_command_spend (pr_key, at);
CREATE INDEX IF NOT EXISTS authz_command_spend_at_idx ON authz_command_spend (at);
