-- The effort a run was given, stored with its model. Null: nobody named one,
-- including every row written before this column. An old row shows nothing.
ALTER TABLE agent_run ADD COLUMN IF NOT EXISTS effort text;
