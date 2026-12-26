# test

- `**/*.test.ts`: unit tests. No database, no network, no real processes. Run with `pnpm test`. A test may take 2 minutes; a file whose process has not ended after 3 is ended as a failure that says what it left open (`scripts/test-deadline.mjs`).
- `**/*.dbtest.ts`: integration tests against a real Postgres. Run with `pnpm test:db`; they are skipped with a message when `HAIL_TEST_DATABASE_URL` is unset.
- `scale/*.scale.ts`: a small load test of the queue on a real Postgres, run by hand (see [its README](scale/README.md)).
- `fakes/`: in-memory fakes for every IO interface.
- `core/suites/*.suite.ts`: behavioural suites of the Postgres stores, run from their `*.dbtest.ts`; the state stores (`stateStores.fake.test.ts`) run them against their fakes too. The job store also runs the shared contract suite `core/jobStoreConformance.ts`, which the in-memory fake runs too.
- `util/growth.ts`: `assertLinear` asserts that a function takes time in proportion to the length of its text. Use it for everything that reads text from a pull request, an agent, a check or a code host.
- `core/support/testDb.ts`: gives an integration test file its own migrated schema, dropped afterwards.

Tests use the built-in `node:test` runner and `node:assert/strict`. The directory tree mirrors `src/`.

All fixtures are invented. Never paste real payloads, names, logins, addresses or tokens into a test.
