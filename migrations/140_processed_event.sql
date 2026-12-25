-- Object versions that ingest has already turned into jobs: one row per
-- comment or review as it stood after one edit. Webhook ingest and polling
-- ingest both consult it, so the same comment delivered both ways (with two
-- different delivery ids) is enqueued once.
--
-- Written only after the job was enqueued. Pruned by age by the janitor
-- (retention rule `processed_event`).
--
-- Re-runnable: every statement is IF NOT EXISTS. Additive only, so workers
-- of the previous version are unaffected.

CREATE TABLE IF NOT EXISTS processed_event (
  -- The forge instance (configuration id) and the repository slug on it.
  forge_id          text NOT NULL,
  repo              text NOT NULL,
  -- The object with its type: 'comment:<id>' or 'review:<id>'.
  object_id         text NOT NULL,
  -- The object's last-modified time as the forge states it, normalised.
  edit_version      text NOT NULL,
  -- The delivery that was ingested first, for diagnosis.
  first_delivery_id text NOT NULL,
  recorded_at       timestamptz NOT NULL,
  PRIMARY KEY (forge_id, repo, object_id, edit_version)
);

CREATE INDEX IF NOT EXISTS processed_event_recorded_at_idx ON processed_event (recorded_at);
