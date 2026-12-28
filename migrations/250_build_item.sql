-- What Hail remembers about an issue it may build. One row per issue.
-- A change is a compare-and-set on `state` and `revision`, so an order
-- change and a state change cannot both land from the same read.
-- Nothing in the pipeline reads or writes this table yet. A renamed
-- repository is not moved. No shadow column: this block is not split by
-- mode. `opening` keeps the branch and the marker written before the pull
-- request exists, so it is never deleted.
-- This file was edited before any release. A database that already applied
-- the first draft has to be created again: an applied file is never changed
-- once a release has shipped it.
CREATE TABLE IF NOT EXISTS build_item (
  forge text NOT NULL,
  repo text NOT NULL,
  issue integer NOT NULL,
  state text NOT NULL,
  reason text,
  opted_by text,
  opted_at timestamptz,
  text_hash text,
  plan jsonb,
  pull_number integer,
  branch text,
  marker text,
  attempts integer NOT NULL DEFAULT 0,
  parent_issue integer,
  part integer,
  waits_for integer,
  order_kind text,
  order_position integer,
  ordered_by text,
  ordered_at timestamptz,
  held text,
  failure text,
  failure_run integer NOT NULL DEFAULT 0,
  completion text,
  pull_state text,
  result jsonb,
  result_at timestamptz,
  place_wait_at timestamptz,
  revision integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (forge, repo, issue),
  CONSTRAINT build_item_state CHECK (
    state IN ('waiting', 'planning', 'question', 'building', 'opening', 'open', 'stopped', 'done')
  ),
  CONSTRAINT build_item_opening CHECK (
    state <> 'opening' OR (branch IS NOT NULL AND marker IS NOT NULL AND branch <> '' AND marker <> '')
  ),
  CONSTRAINT build_item_attempts CHECK (attempts >= 0 AND attempts <= 1000),
  CONSTRAINT build_item_pull CHECK (pull_number IS NULL OR pull_number > 0),
  CONSTRAINT build_item_issue CHECK (issue > 0),
  CONSTRAINT build_item_part CHECK (
    (parent_issue IS NULL AND part IS NULL)
    OR (parent_issue > 0 AND part > 0 AND parent_issue <> issue)
  ),
  CONSTRAINT build_item_waits CHECK (waits_for IS NULL OR (waits_for > 0 AND waits_for <> issue)),
  CONSTRAINT build_item_order CHECK (
    (
      order_kind IS NULL AND order_position IS NULL AND ordered_by IS NULL AND ordered_at IS NULL
    )
    OR (
      order_kind IN ('next', 'position', 'not-now')
      AND ordered_by IS NOT NULL AND ordered_by <> ''
      AND ordered_at IS NOT NULL
      AND (
        (order_kind = 'position' AND order_position > 0)
        OR (order_kind <> 'position' AND order_position IS NULL)
      )
    )
  ),
  CONSTRAINT build_item_held CHECK (held IS NULL OR held ~ '^[a-z][a-z0-9-]{0,39}$'),
  CONSTRAINT build_item_failure CHECK (
    (failure IS NULL AND failure_run = 0)
    OR (failure ~ '^[a-z][a-z0-9-]{0,39}$' AND failure_run >= 1 AND failure_run <= 1000)
  ),
  CONSTRAINT build_item_completion CHECK (completion IS NULL OR completion IN ('full', 'partial')),
  CONSTRAINT build_item_pull_state CHECK (
    pull_state IS NULL OR pull_state IN ('open', 'closed', 'merged')
  ),
  CONSTRAINT build_item_result CHECK (
    (result IS NULL AND result_at IS NULL)
    OR (result IS NOT NULL AND result_at IS NOT NULL AND jsonb_typeof(result) = 'object')
  ),
  CONSTRAINT build_item_revision CHECK (revision >= 0)
);

CREATE INDEX IF NOT EXISTS build_item_finished
  ON build_item (updated_at)
  WHERE state IN ('done', 'stopped');

CREATE INDEX IF NOT EXISTS build_item_parts
  ON build_item (forge, repo, parent_issue, part)
  WHERE parent_issue IS NOT NULL;

CREATE INDEX IF NOT EXISTS build_item_open_pull
  ON build_item (forge, repo, issue)
  WHERE state IN ('opening', 'open');
