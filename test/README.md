# test

- `**/*.test.ts`: unit tests. No database, no network, no real processes. Run with `pnpm test`.
- `**/*.dbtest.ts`: integration tests against a real Postgres. Run with `pnpm test:db`; they are skipped with a message when `HAIL_TEST_DATABASE_URL` is unset.
- `fakes/`: in-memory fakes for every IO interface.

Tests use the built-in `node:test` runner and `node:assert/strict`. The directory tree mirrors `src/`.

All fixtures are invented. Never paste real payloads, names, logins, addresses or tokens into a test.
