ALTER TABLE build_item
  ADD COLUMN IF NOT EXISTS plan_number integer NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS plan_digest text,
  ADD COLUMN IF NOT EXISTS plan_base text,
  ADD COLUMN IF NOT EXISTS ruling jsonb,
  ADD COLUMN IF NOT EXISTS accepted_comment_id text,
  ADD COLUMN IF NOT EXISTS accepted_text_digest text,
  ADD COLUMN IF NOT EXISTS parts jsonb NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS unread_wait_at timestamptz;

ALTER TABLE build_item DROP CONSTRAINT IF EXISTS build_item_state;
ALTER TABLE build_item ADD CONSTRAINT build_item_state CHECK (
  state IN ('waiting', 'planning', 'ready', 'split', 'question', 'building', 'opening', 'open', 'stopped', 'done')
);
ALTER TABLE build_item ADD CONSTRAINT build_item_plan_number CHECK (plan_number > 0);
ALTER TABLE build_item ADD CONSTRAINT build_item_plan_digest CHECK (plan_digest IS NULL OR plan_digest ~ '^[a-f0-9]{64}$');
ALTER TABLE build_item ADD CONSTRAINT build_item_plan_base CHECK (plan_base IS NULL OR length(plan_base) >= 40);
ALTER TABLE build_item ADD CONSTRAINT build_item_accepted_answer CHECK (
  (accepted_comment_id IS NULL AND accepted_text_digest IS NULL)
  OR (accepted_comment_id ~ '^[1-9][0-9]{0,19}$' AND accepted_text_digest ~ '^[a-f0-9]{64}$')
);
ALTER TABLE build_item ADD CONSTRAINT build_item_parts_json CHECK (jsonb_typeof(parts) = 'array');

CREATE UNIQUE INDEX IF NOT EXISTS build_item_planning_slot
  ON build_item (forge, repo_id) WHERE state = 'planning';

DROP INDEX IF EXISTS build_item_finished;
CREATE INDEX build_item_finished ON build_item (updated_at)
  WHERE state IN ('done', 'stopped');
