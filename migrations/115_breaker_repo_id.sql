-- A pause of a repository follows the repository, not its name.
--
-- repo_name: which repository, by the code host's immutable id, has a name
-- now. At most one per forge; one that lost its name keeps its last one with
-- held = false until it is seen again.
CREATE TABLE IF NOT EXISTS repo_name (
  forge   text    NOT NULL,
  repo_id text    NOT NULL CHECK (repo_id <> ''),
  repo    text    NOT NULL CHECK (repo <> ''),
  held    boolean NOT NULL,
  PRIMARY KEY (forge, repo_id)
);
CREATE UNIQUE INDEX IF NOT EXISTS repo_name_holder ON repo_name (forge, repo) WHERE held;

INSERT INTO repo_name (forge, repo_id, repo, held)
SELECT forge, repo_id, repo,
       row_number() OVER (PARTITION BY forge, repo ORDER BY updated_at DESC, repo_id) = 1
FROM (SELECT DISTINCT ON (forge, repo_id) forge, repo_id, repo, updated_at
      FROM thread WHERE repo_id IS NOT NULL
      ORDER BY forge, repo_id, updated_at DESC) latest
ON CONFLICT DO NOTHING;

-- Null for every scope but 'repo', and for a repository whose id is not known:
-- such a pause applies by name, as rows from before this migration do. They
-- get their id when the repository that has the name is renamed.
ALTER TABLE breaker ADD COLUMN IF NOT EXISTS forge text;
ALTER TABLE breaker ADD COLUMN IF NOT EXISTS repo_id text;
CREATE INDEX IF NOT EXISTS breaker_repo_idx ON breaker (forge, repo_id) WHERE repo_id IS NOT NULL;
