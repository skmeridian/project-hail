# webhook

**Responsibility:** stateless webhook ingest: verify the signature over the raw request bytes, normalise the event, and enqueue jobs. It does no other work, so it can run as a small HTTP server or be wrapped as a serverless function.

**Allowed dependencies:** `src/core`, `src/forge`, `src/util`.

**Rules:**

- The HMAC is verified over the raw bytes before any parsing; a request that fails verification is rejected without being parsed.
- Never runs agents and never holds state outside Postgres.

Status: not implemented yet.
