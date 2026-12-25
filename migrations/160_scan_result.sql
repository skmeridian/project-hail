-- scan_result: the newest conclusive outcome of each security scan of a pull
-- request, so a gate that is asked again at the same commit does not scan
-- again. One row per pull request and kind of scan; a newer scan replaces it.
--
-- A row counts only for the exact head, base and scanner configuration it
-- names. A scan that failed is never stored. findings holds rule ids, paths
-- and line numbers (or package names and advisory ids), never matched text.
--
-- There is no shadow column: the row says what a commit contains, which does
-- not depend on whether Hail's writes are sent.
CREATE TABLE IF NOT EXISTS scan_result (
  -- The immutable id of the repository, as in repo_ownership.
  repo_id       text        NOT NULL CHECK (repo_id <> ''),
  pr            integer     NOT NULL CHECK (pr > 0),
  kind          text        NOT NULL CHECK (kind IN ('secrets', 'vulnerabilities')),
  head_sha      text        NOT NULL CHECK (head_sha <> ''),
  base_sha      text        NOT NULL CHECK (base_sha <> ''),
  config_hash   text        NOT NULL CHECK (config_hash <> ''),
  outcome       text        NOT NULL CHECK (outcome IN ('clean', 'blocked')),
  findings      jsonb       NOT NULL,
  -- When the scan started, by the database's clock. Ages are measured from here.
  scanned_at    timestamptz NOT NULL,
  PRIMARY KEY (repo_id, pr, kind)
);

-- Retention deletes the rows of pull requests nobody has scanned for a while.
CREATE INDEX IF NOT EXISTS scan_result_scanned_at ON scan_result (scanned_at);
