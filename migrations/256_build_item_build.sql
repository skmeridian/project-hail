-- What Hail remembers about building an issue: how often a run began or was
-- lost, how often the plan was made again, whose turn it was, the commit the
-- build began on, and what a saved build came to. A repository has one issue
-- in planning or building at a time.
ALTER TABLE build_item
  ADD COLUMN IF NOT EXISTS turns_begun integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS runs_lost integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS replans integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS build_turn jsonb,
  ADD COLUMN IF NOT EXISTS build_base text,
  ADD COLUMN IF NOT EXISTS result_facts jsonb;

ALTER TABLE build_item
  ADD CONSTRAINT build_item_turns_begun CHECK (turns_begun BETWEEN 0 AND 1000),
  ADD CONSTRAINT build_item_runs_lost CHECK (runs_lost BETWEEN 0 AND 1000),
  ADD CONSTRAINT build_item_replans CHECK (replans BETWEEN 0 AND 1000),
  ADD CONSTRAINT build_item_build_turn CHECK (
    build_turn IS NULL OR (
      jsonb_typeof(build_turn) = 'object'
      AND build_turn ?& ARRAY['of', 'at']
      AND jsonb_typeof(build_turn -> 'of') = 'string'
      AND length(build_turn ->> 'of') > 0
      AND jsonb_typeof(build_turn -> 'at') = 'string'
    )
  ),
  ADD CONSTRAINT build_item_build_base CHECK (build_base IS NULL OR length(build_base) >= 40),
  ADD CONSTRAINT build_item_result_facts CHECK (
    result_facts IS NULL OR (jsonb_typeof(result_facts) = 'object' AND octet_length(result_facts::text) <= 65536)
  );

DROP INDEX IF EXISTS build_item_planning_slot;
CREATE UNIQUE INDEX build_item_planning_slot
  ON build_item (forge, repo_id) WHERE state IN ('planning', 'building');
