-- scan_result: a fourth kind of row. 'base-changes' says whether a merge of
-- the base branch that is in the pull request left out a change of the base.
-- Its findings hold merge commits and paths.
--
-- Safe while workers of the previous version run: they neither write nor read
-- this kind.
ALTER TABLE scan_result DROP CONSTRAINT IF EXISTS scan_result_kind_check;
ALTER TABLE scan_result ADD CONSTRAINT scan_result_kind_check
  CHECK (kind IN ('secrets', 'vulnerabilities', 'scripts', 'base-changes'));
