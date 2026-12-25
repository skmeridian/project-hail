-- merge_line: pull requests that are ready to merge, or to be brought up to
-- date for merging, with the files each changes. Pull requests of one
-- repository and base branch that change the same files take turns, oldest
-- `ready_since` first.
--
-- `paths` is null when the file list could not be read or is incomplete;
-- such a pull request is treated as overlapping with every other one.
-- `repo_key` is the thread key without its number, as in 015_fair_claims.
CREATE TABLE IF NOT EXISTS merge_line (
  thread_key  text        NOT NULL CHECK (thread_key <> ''),
  shadow      boolean     NOT NULL,
  repo_key    text        NOT NULL
    GENERATED ALWAYS AS (regexp_replace(thread_key, '#[0-9]+', '')) STORED,
  base        text        NOT NULL CHECK (base <> ''),
  paths       text[],
  ready_since timestamptz NOT NULL,
  PRIMARY KEY (thread_key, shadow)
);

CREATE INDEX IF NOT EXISTS merge_line_order ON merge_line (repo_key, base, shadow, ready_since);
