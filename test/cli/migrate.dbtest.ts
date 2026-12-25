import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";

import { EXIT_OK, runCli } from "../../src/cli/run.js";
import { connectDb } from "../../src/core/db.js";
import { readMigrations } from "../../src/core/migrate.js";
import { FakeConfigFiles } from "../fakes/configFiles.js";
import { openTestDb, testDatabaseUrl } from "../core/support/testDb.js";
import type { TestDb } from "../core/support/testDb.js";

describe("hail migrate against Postgres", () => {
  let scratch: TestDb;
  before(async () => {
    scratch = await openTestDb({ migrate: false });
  });
  after(async () => {
    await scratch.close();
  });

  it("creates the schema from nothing and is a no-op when run again", async () => {
    const run = async (): Promise<{ code: number; out: string }> => {
      let out = "";
      const code = await runCli(["migrate", "--schema", scratch.schema], {
        stdout: (text) => {
          out += text;
        },
        stderr: (text) => {
          out += text;
        },
        env: { HAIL_DATABASE_URL: testDatabaseUrl() },
        files: new FakeConfigFiles(),
        connectDb,
        readMigrations: () => readMigrations(),
        version: "0.0.0",
      });
      return { code, out };
    };
    const first = await run();
    assert.equal(first.code, EXIT_OK, first.out);
    assert.match(first.out, /applied 001_queue\.sql\n/);
    const jobs = await scratch.db.query("SELECT count(*)::int AS n FROM job");
    assert.deepEqual(jobs.rows, [{ n: 0 }]);

    const second = await run();
    assert.equal(second.code, EXIT_OK, second.out);
    assert.match(second.out, /^migrations: 0 applied, \d+ already in place\n$/);
  });
});
