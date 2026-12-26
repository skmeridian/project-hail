-- scan_result: a third kind of scan. 'scripts' says whether the pull request
-- changes a file that the CI definitions of the base branch call. Its findings
-- hold the paths of these files.
--
-- Safe while workers of the previous version run: they neither write nor read
-- this kind.
ALTER TABLE scan_result DROP CONSTRAINT IF EXISTS scan_result_kind_check;
ALTER TABLE scan_result ADD CONSTRAINT scan_result_kind_check
  CHECK (kind IN ('secrets', 'vulnerabilities', 'scripts'));
