import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";

import { composeGateStep } from "../../../src/cli/compose/gateStep.js";
import { runCli } from "../../../src/cli/run.js";
import { connectDb } from "../../../src/core/db.js";
import { PgRuntimeConfigStore } from "../../../src/core/runtimeConfig.js";
import type { ForgeRegistry } from "../../../src/forge/types.js";
import { parseConfig } from "../../../src/config/parse.js";
import { minimal } from "../../config/fixtures.js";
import { openTestDb, testDatabaseUrl } from "../../core/support/testDb.js";
import type { TestDb } from "../../core/support/testDb.js";
import { FakeClock } from "../../fakes/clock.js";
import { MemoryLogger } from "../../fakes/logger.js";
import { MemoryMergeLine } from "../../fakes/memoryMergeLine.js";
import { testContext } from "../support.js";

const skip = process.env["HAIL_TEST_DATABASE_URL"] === undefined;

describe("the operator's stop, as the worker's merge step reads it", { skip }, () => {
  let scratch: TestDb;
  before(async () => {
    scratch = await openTestDb();
  });
  after(async () => {
    await scratch.close();
  });
  const unasked = () => Promise.reject(new Error("no test here asks for a scan"));
  const factsOver = (db: TestDb["db"]) =>
    composeGateStep({
      scans: { scans: unasked, runScans: unasked },
      ...{ config: parseConfig(minimal()), db, clock: new FakeClock() },
      forges: {} as unknown as ForgeRegistry,
      log: new MemoryLogger(),
      runtimeConfig: new PgRuntimeConfigStore(db),
      registry: { spans: () => [] },
      reviewerTemplate: "PROMPT",
      effects: { get: unasked },
      mergeLine: new MemoryMergeLine(new FakeClock()),
    }).facts;

  it("follows `hail kill-switch` at once, in both directions", async () => {
    const facts = factsOver(scratch.db);
    const change = async (word: string): Promise<void> => {
      const { context } = testContext({
        env: { HAIL_DATABASE_URL: testDatabaseUrl() },
        connectDb,
      });
      const argv = ["kill-switch", word, "--by", "operator", "--schema", scratch.schema];
      assert.equal(await runCli(argv, context), 0);
    };
    assert.equal(await facts.killSwitch(), false, "never set");
    await change("on");
    assert.equal(await facts.killSwitch(), true);
    await change("off");
    assert.equal(await facts.killSwitch(), false);
  });

  it("rejects when the database cannot be read, so the merge is refused and not allowed", async () => {
    const gone = connectDb({ connectionString: testDatabaseUrl(), schema: scratch.schema });
    await gone.close();
    await assert.rejects(factsOver(gone).killSwitch());
  });
});
