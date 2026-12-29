-- How many answers of the planner could not be used in this round. The next
-- question is another one, so a stored bad answer is never read back for it.
-- And whose turn the newest question used, kept from before the agent starts:
-- after a crash the next question goes to another agent.
ALTER TABLE build_item
  ADD COLUMN IF NOT EXISTS bad_answers integer NOT NULL DEFAULT 0 CHECK (bad_answers >= 0),
  ADD COLUMN IF NOT EXISTS plan_turn text CHECK (plan_turn <> ''),
  ADD COLUMN IF NOT EXISTS plan_turn_at timestamptz;
ALTER TABLE build_item ADD CONSTRAINT build_item_plan_turn
  CHECK ((plan_turn IS NULL) = (plan_turn_at IS NULL));
