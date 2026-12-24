-- Authorization keys on the forge's stable account id, and command rate
-- limits become sliding-window counts of spend records.
-- Re-runnable: every statement is idempotent.

-- The forge's stable account id for a forge actor, next to the login. Logins
-- can be renamed or registered again by someone else; the id cannot.
ALTER TABLE audit ADD COLUMN IF NOT EXISTS actor_id text;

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

-- The fixed-window counters from 130 were keyed on logins and never had a
-- caller. Nothing reads them, so dropping the table is safe for workers of
-- the previous version.
DROP TABLE IF EXISTS authz_counter;
