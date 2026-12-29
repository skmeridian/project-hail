-- Which build a pull request comes from. The gate asks it for every pull request of Hail's own account,
-- and the usage ledger for every reservation, also where Hail built nothing.
CREATE INDEX IF NOT EXISTS build_item_pull
  ON build_item (forge, pull_number, repo_id) WHERE pull_number IS NOT NULL;
