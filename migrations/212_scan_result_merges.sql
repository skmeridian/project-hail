-- scan_result: a fourth kind of row. 'base-changes' says whether a merge of
-- the base branch that is in the pull request left out a change of the base.
-- Its findings hold merge commits, paths and, for a lost change, how much of
-- it was found. The lines that were not found are bounded text.
--
-- kept: what such a scan knows about each merge commit by itself, for the scan
-- of the next head. It answers nothing alone: a merge that is not in it is
-- compared again. NULL for the other kinds and for older rows.
--
-- outcome NULL is not an answer. It only remembers `kept` when a run ran out
-- of time, so the next one can go on. find ignores that row.
--
-- Needs 161_scan_result_scripts. That file replaces scan_result_kind_check, so
-- this one has to run after it: applied later, 161 would drop 'base-changes'.
-- In numeric order 161 is already applied, so this check cannot fail. Applied
-- late, this file waits until the constraint names 'scripts'.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
      FROM pg_constraint
     WHERE conrelid = 'scan_result'::regclass
       AND conname = 'scan_result_kind_check'
       AND pg_get_constraintdef(oid) LIKE '%scripts%'
  ) THEN
    RAISE EXCEPTION '212_scan_result_merges needs 161_scan_result_scripts';
  END IF;
END
$$;

-- Safe while workers of the previous version run: they neither write nor read
-- this kind, and leave the column alone. A NULL outcome is not a result they
-- read: their queries ask for a head, and this row names none of theirs.
ALTER TABLE scan_result ADD COLUMN IF NOT EXISTS kept jsonb;
ALTER TABLE scan_result ALTER COLUMN outcome DROP NOT NULL;
ALTER TABLE scan_result DROP CONSTRAINT IF EXISTS scan_result_kind_check;
ALTER TABLE scan_result ADD CONSTRAINT scan_result_kind_check
  CHECK (kind IN ('secrets', 'vulnerabilities', 'scripts', 'base-changes'));
