// Integration smoke test: proves the `test:db` wiring reaches a real Postgres
// of a supported version. Run with `pnpm test:db` (needs HAIL_TEST_DATABASE_URL).
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import pg from "pg";

const MINIMUM_SERVER_VERSION = 170000; // Postgres 17

describe("test database", () => {
  it("is reachable and runs a supported Postgres version", async () => {
    const connectionString = process.env["HAIL_TEST_DATABASE_URL"];
    assert.ok(connectionString, "HAIL_TEST_DATABASE_URL must be set (scripts/test-db.mjs checks)");

    const client = new pg.Client({ connectionString });
    await client.connect();
    try {
      const result = await client.query<{ version: number }>(
        "SELECT current_setting('server_version_num')::int AS version",
      );
      const version = result.rows[0]?.version;
      assert.ok(version !== undefined, "server did not report a version");
      assert.ok(
        version >= MINIMUM_SERVER_VERSION,
        `Postgres 17 or newer is required, found server_version_num=${String(version)}`,
      );
    } finally {
      await client.end();
    }
  });
});
