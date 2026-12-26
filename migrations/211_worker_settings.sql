-- The settings each worker process runs with, so that a starting one can name
-- every other worker of its instance that has different ones.
--
-- Hashes by setting, and by repository and setting; never a value. Null for a
-- worker of a version before this column. They go with the row.

ALTER TABLE worker_presence ADD COLUMN IF NOT EXISTS settings jsonb;

-- Before this column the hashes of the worker started last stood here, one for each instance.
DELETE FROM runtime_config WHERE starts_with(key, 'worker.shared_settings:');
