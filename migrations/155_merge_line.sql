-- The merge line: which pull requests are ready to merge, or to be brought up
-- to date, and since when. Each is one row of `effect` (kind `merge-line`);
-- this index finds those of one repository. The key without its number is
-- built as in 015_fair_claims.
CREATE INDEX IF NOT EXISTS effect_merge_line
  ON effect (regexp_replace(thread_key, '#[0-9]+', '')) WHERE kind = 'merge-line';
