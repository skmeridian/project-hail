-- The delivery log and the job queue.
--
-- delivery: one row per received webhook delivery (or synthesised poll event).
-- A delivery is identified by the forge instance it came from and that
-- forge's delivery id; the unique pair is what makes a redelivery a no-op and
-- keeps two forges from colliding. forge_id '' is the default forge.
CREATE TABLE delivery (
  id            bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  forge_id      text        NOT NULL DEFAULT '',
  delivery_guid text        NOT NULL,
  event         text        NOT NULL,
  action        text,
  repo          text,
  payload       jsonb       NOT NULL DEFAULT '{}'::jsonb,
  received_at   timestamptz NOT NULL DEFAULT now(),
  UNIQUE (forge_id, delivery_guid)
);

-- Retention sweeps delete old deliveries in batches by age.
CREATE INDEX delivery_received_at ON delivery (received_at);

-- job: the durable queue. A retry is a queued row with a later available_at.
--
-- thread_key is the concurrency key and is written at insert; nothing derives
-- it from dedupe_key. attempts counts the retry budget spent and can be
-- refunded, so it is not a fence. lease_token is: a fresh unguessable value
-- per claim that every write by the holder must present; it is cleared when a
-- lease is taken away (reaped, superseded) and kept when the holder gives the
-- lease up, which also lets a claim or a release interrupted by a connection
-- loss be recognised instead of repeated. requeues counts how often the job
-- went back to the queue with its attempt refunded, so "not now" cannot
-- repeat for ever.
--
-- kind is deliberately not constrained here: a new kind ships with the code
-- that handles it, and a worker only claims the kinds it knows.
CREATE TABLE job (
  id               bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  kind             text        NOT NULL,
  dedupe_key       text        NOT NULL,
  thread_key       text        NOT NULL CHECK (thread_key <> ''),
  payload          jsonb       NOT NULL DEFAULT '{}'::jsonb,
  state            text        NOT NULL DEFAULT 'queued'
                               CHECK (state IN ('queued', 'claimed', 'done', 'failed')),
  attempts         integer     NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  requeues         integer     NOT NULL DEFAULT 0 CHECK (requeues >= 0),
  available_at     timestamptz NOT NULL DEFAULT now(),
  claimed_by       text,
  lease_token      text,
  claimed_at       timestamptz,
  heartbeat_at     timestamptz,
  last_activity_at timestamptz,
  finished_at      timestamptz,
  error            text,
  outcome          jsonb,
  delivery_id      text,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now()
);

-- At most one queued row per dedupe key. A claimed job may have one queued twin.
CREATE UNIQUE INDEX job_queued_dedupe_key ON job (dedupe_key) WHERE state = 'queued';

-- At most one claimed row per thread. This index, not caller discipline, is
-- the authority: a claimer that loses a race gets a unique violation.
CREATE UNIQUE INDEX job_claimed_thread_key ON job (thread_key) WHERE state = 'claimed';

-- The claim scan: queued rows in first-in, first-out order.
CREATE INDEX job_queued_fifo ON job (id) WHERE state = 'queued';

-- Listing and superseding the jobs of one thread.
CREATE INDEX job_thread_state ON job (thread_key, state);

-- Finding the row a claim call produced, when its answer was lost.
CREATE INDEX job_lease_token ON job (lease_token) WHERE state = 'claimed';

-- Retention sweeps delete finished jobs in batches by age.
CREATE INDEX job_finished_at ON job (finished_at) WHERE state IN ('done', 'failed');
