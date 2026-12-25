-- Id of the call that last moved a thread's cycle, so a cycle write whose
-- answer was lost can tell its own write from another caller's when it is
-- replayed.
ALTER TABLE thread ADD COLUMN IF NOT EXISTS cycle_op text;
