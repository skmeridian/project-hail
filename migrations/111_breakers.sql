-- Breakers: durable pauses of agent work for a scope (a runner, a repository,
-- a thread or everything). One open breaker per scope. Stored here so every
-- worker on every host sees the same pauses.
--
-- Re-runnable: every statement is IF NOT EXISTS.

CREATE TABLE IF NOT EXISTS breaker (
  scope         text NOT NULL CHECK (scope IN ('run', 'thread', 'repo', 'runner', 'global')),
  -- Runner id, repository slug or thread key; the empty string for 'global'.
  scope_id      text NOT NULL DEFAULT '',
  reason        text NOT NULL,
  opened_at     timestamptz NOT NULL,
  -- When the pause ends on its own. NULL: it does not.
  until         timestamptz,
  -- When the next resume probe is due. NULL: no probing.
  next_probe_at timestamptz,
  detail        jsonb NOT NULL DEFAULT '{}'::jsonb,
  PRIMARY KEY (scope, scope_id)
);

CREATE INDEX IF NOT EXISTS breaker_probe_idx ON breaker (next_probe_at) WHERE next_probe_at IS NOT NULL;

-- Who opened, replaced or closed a breaker, and when. Append-only.
CREATE TABLE IF NOT EXISTS breaker_audit (
  id       bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  scope    text NOT NULL,
  scope_id text NOT NULL,
  action   text NOT NULL CHECK (action IN ('opened', 'replaced', 'closed')),
  reason   text NOT NULL,
  actor    text NOT NULL,
  at       timestamptz NOT NULL
);

CREATE INDEX IF NOT EXISTS breaker_audit_scope_idx ON breaker_audit (scope, scope_id, at);
