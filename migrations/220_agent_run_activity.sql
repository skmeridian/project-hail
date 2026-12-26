-- What an agent is doing now, and why its run ended: enough to tell a hung run
-- from a busy one without its log. Names, times and codes only, never a
-- command, an argument or anything else the agent wrote.
ALTER TABLE agent_run
  -- The tool call that has been open longest, and since when. Both null: none is.
  ADD COLUMN IF NOT EXISTS tool          text,
  ADD COLUMN IF NOT EXISTS tool_since    timestamptz,
  -- How long the run may be silent before the host ends it.
  ADD COLUMN IF NOT EXISTS idle_limit_ms bigint,
  -- exited, silent, silent-after-answer, time-limit, loop, stopped or not-started.
  ADD COLUMN IF NOT EXISTS ended         text;
