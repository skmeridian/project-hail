-- The place in the merge line that a person gave a pull request on the website.
-- It is part of the thread, so it survives a rename of the repository.

ALTER TABLE thread
  ADD COLUMN IF NOT EXISTS order_kind text,
  ADD COLUMN IF NOT EXISTS order_position integer,
  ADD COLUMN IF NOT EXISTS ordered_by text,
  ADD COLUMN IF NOT EXISTS ordered_at timestamptz;

ALTER TABLE thread DROP CONSTRAINT IF EXISTS thread_order;
ALTER TABLE thread ADD CONSTRAINT thread_order CHECK (
  (order_kind IS NULL AND order_position IS NULL AND ordered_by IS NULL AND ordered_at IS NULL)
  OR (
    order_kind IN ('next', 'position', 'not-now')
    AND ordered_by IS NOT NULL AND ordered_by <> '' AND ordered_at IS NOT NULL
    AND ((order_kind = 'position') = (order_position IS NOT NULL))
    AND (order_position IS NULL OR order_position > 0)
  )
);
