-- scan_result: a fourth kind of row. 'base-changes' says whether a merge of
-- the base branch that is in the pull request left out a change of the base.
-- Its findings hold merge commits and paths.
--
-- kept: what such a scan knows about each merge commit by itself, for the scan
-- of the next head. It answers nothing alone: a merge that is not in it is
-- compared again. NULL for the other kinds and for older rows.
--
-- Safe while workers of the previous version run: they neither write nor read
-- this kind, and leave the column alone.
ALTER TABLE scan_result ADD COLUMN IF NOT EXISTS kept jsonb;
ALTER TABLE scan_result DROP CONSTRAINT IF EXISTS scan_result_kind_check;
ALTER TABLE scan_result ADD CONSTRAINT scan_result_kind_check
  CHECK (kind IN ('secrets', 'vulnerabilities', 'scripts', 'base-changes'));
