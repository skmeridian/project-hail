import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it } from "node:test";

import { EXIT_FAILURE, EXIT_OK, EXIT_USAGE, runCli } from "../../src/cli/run.js";
import { connectDb } from "../../src/core/db.js";
import { RUNTIME_KEY_KILL_SWITCH, killSwitchOn } from "../../src/core/killSwitch.js";
import { PgRuntimeConfigStore } from "../../src/core/runtimeConfig.js";
import { openTestDb, testDatabaseUrl } from "../core/support/testDb.js";
import type { TestDb } from "../core/support/testDb.js";
import { testContext } from "./support.js";

describe("hail kill-switch against Postgres", () => {
  let scratch: TestDb;
  before(async () => {
    scratch = await openTestDb();
  });
  after(async () => {
    await scratch.close();
  });
  beforeEach(async () => {
    await scratch.db.query("TRUNCATE runtime_config, runtime_config_audit");
  });

  const hail = async (argv: string[], user: Record<string, string> = { USER: "alice" }) => {
    const { context, out, err } = testContext({
      env: { HAIL_DATABASE_URL: testDatabaseUrl(), ...user },
      connectDb,
    });
    const code = await runCli(["kill-switch", ...argv, "--schema", scratch.schema], context);
    return { code, text: out() + err() };
  };
  const changes = async () =>
    (await new PgRuntimeConfigStore(scratch.db).audit(RUNTIME_KEY_KILL_SWITCH)).map(
      ({ actor, oldValue, newValue }) => [actor, oldValue, newValue],
    );
  const on = () => killSwitchOn(new PgRuntimeConfigStore(scratch.db));

  it("stops merging and allows it again, with one audit row per change", async () => {
    assert.deepEqual(await hail(["status"]), { code: EXIT_OK, text: "kill switch off\n" });
    assert.equal((await hail(["on"])).text, "kill switch on: nothing is merged\n");
    assert.equal(await on(), true);
    assert.match((await hail(["status"])).text, /^kill switch on: .*, last changed \d{4}-/);
    assert.deepEqual(await hail(["on"]), { code: EXIT_OK, text: "kill switch was already on\n" });
    assert.match((await hail(["off", "--by", "bob"])).text, /^kill switch off\n.*ask for a retry/);
    assert.equal(await on(), false);
    assert.equal((await hail(["off"])).text, "kill switch was already off\n");
    assert.deepEqual(await changes(), [
      ["cli:bob", true, null],
      ["cli:alice", null, true],
    ]);
  });

  it("treats a value it does not know as on, and `off` removes it", async () => {
    await new PgRuntimeConfigStore(scratch.db).set(RUNTIME_KEY_KILL_SWITCH, "no", "test");
    assert.match((await hail(["status"])).text, /^kill switch on/);
    assert.equal((await hail(["off"])).code, EXIT_OK);
    assert.equal(await on(), false);
  });

  it("changes nothing when nobody is named, and never reports off without reading it", async () => {
    const nobody = await hail(["on"], {});
    assert.equal(nobody.code, EXIT_USAGE);
    assert.match(nobody.text, /--by/);
    assert.deepEqual(await changes(), []);
    const { context, out, err } = testContext({
      env: { HAIL_DATABASE_URL: testDatabaseUrl() },
      connectDb,
    });
    const argv = ["kill-switch", "status", "--schema", `${scratch.schema}_missing`];
    assert.equal(await runCli(argv, context), EXIT_FAILURE);
    assert.equal(out(), "");
    assert.match(err(), /kill-switch status failed/);
  });
});
