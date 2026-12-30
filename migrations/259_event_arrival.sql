-- Latest operational judgement of whether webhook deliveries are arriving.
CREATE TABLE IF NOT EXISTS event_arrival (
  forge_id       text PRIMARY KEY,
  looked_at      timestamptz NOT NULL,
  state          text NOT NULL CHECK (state IN ('ok', 'failing', 'lost', 'quiet', 'unread')),
  failed         integer NOT NULL CHECK (failed >= 0),
  lost           integer NOT NULL CHECK (lost >= 0),
  newest_good_at timestamptz
);
