-- Usage ledger: one row per agent run. A row is written as a reservation
-- before the run starts and settled with the real figures when it ends, so a
-- run that dies still counts against its budgets.
--
-- Re-runnable: every statement is IF NOT EXISTS.

CREATE TABLE IF NOT EXISTS usage_ledger (
  run_id              text PRIMARY KEY,
  thread_key          text NOT NULL,
  repo                text NOT NULL,
  role                text NOT NULL,
  runner              text NOT NULL,
  model               text,
  round               integer,
  head_sha            text,
  state               text NOT NULL CHECK (state IN ('reserved', 'settled', 'expired')),
  input_tokens        bigint NOT NULL DEFAULT 0 CHECK (input_tokens >= 0),
  output_tokens       bigint NOT NULL DEFAULT 0 CHECK (output_tokens >= 0),
  cached_input_tokens bigint CHECK (cached_input_tokens >= 0),
  -- NULL means the runner reported no cost. A cost is never invented.
  cost_usd            numeric(16, 6) CHECK (cost_usd >= 0),
  duration_ms         bigint NOT NULL DEFAULT 0 CHECK (duration_ms >= 0),
  -- True while the figures are an estimate (always for a reservation).
  estimated           boolean NOT NULL,
  started_at          timestamptz NOT NULL,
  -- After this time an unsettled reservation stops holding budget.
  expires_at          timestamptz NOT NULL,
  settled_at          timestamptz
);

-- Budget checks sum by thread, by repository and by runner inside a time window.
CREATE INDEX IF NOT EXISTS usage_ledger_thread_idx ON usage_ledger (thread_key, started_at);
CREATE INDEX IF NOT EXISTS usage_ledger_repo_idx ON usage_ledger (repo, started_at);
CREATE INDEX IF NOT EXISTS usage_ledger_runner_idx ON usage_ledger (runner, started_at);
CREATE INDEX IF NOT EXISTS usage_ledger_started_idx ON usage_ledger (started_at);
-- Finding reservations whose run died.
CREATE INDEX IF NOT EXISTS usage_ledger_reserved_idx ON usage_ledger (expires_at) WHERE state = 'reserved';
