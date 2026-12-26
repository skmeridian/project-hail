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
    await scratch.db.query("TRUNCATE runtime_config, runtime_config_audit, job, effect");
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
    assert.match(
      (await hail(["off", "--by", "bob"])).text,
      /^kill switch off, 0 waiting merge\(s\) due now\n$/,
    );
    assert.equal(await on(), false);
    assert.equal(
      (await hail(["off"])).text,
      "kill switch was already off, 0 waiting merge(s) due now\n",
    );
    assert.deepEqual(await changes(), [
      ["cli:bob", true, null],
      ["cli:alice", null, true],
    ]);
  });

  it("off wakes the merges that waited for it and takes the stop back, and nothing else", async () => {
    const { db } = scratch;
    const job = (kind: string, pr: number, payload: object) =>
      db.query(
        `INSERT INTO job (kind, dedupe_key, thread_key, payload, available_at)
         VALUES ($1, $2, $3, $4::jsonb, '2099-01-01')`,
        [kind, `${kind}:${String(pr)}`, `octo-org/widgets#${String(pr)}`, JSON.stringify(payload)],
      );
    const merge = { headSha: "c1", execute: true };
    await job("run.merge", 1, { ...merge, waitsFor: "kill-switch" });
    await job("run.merge", 2, { ...merge, waitsFor: "merge-freeze" });
    await job("run.merge", 3, merge);
    const notice = (reason: string) => ({ notice: "gate-blocked", reason, headSha: "c1" });
    await job("run.notice", 4, notice("kill-switch"));
    await job("run.notice", 5, notice("checks-red"));
    for (const reason of ["kill-switch", "checks-red"]) {
      const row = [`gate-blocked:${reason}:c1`, JSON.stringify({ kind: "gate-blocked", reason })];
      await db.query(
        `INSERT INTO effect (thread_key, kind, key, head, state, detail) VALUES
           ('octo-org/widgets#1', 'notice', $1, 'c1', 'confirmed', NULL),
           ('octo-org/widgets#' || $3::text, 'notice.terminal', 'c1', 'c1', 'confirmed', $2::jsonb)`,
        [...row, reason === "kill-switch" ? 1 : 2],
      );
      await db.query(
        `INSERT INTO effect (thread_key, kind, key, head, state)
         VALUES ('octo-org/widgets#3', 'notice.mention', $1, 'any-head', 'confirmed')`,
        [`gate-blocked:${reason}:any-head`],
      );
    }
    assert.equal((await hail(["on"])).code, EXIT_OK);
    assert.equal((await hail(["off"])).text, "kill switch off, 1 waiting merge(s) due now\n");
    const due = await db.query<{ thread_key: string }>(
      "SELECT thread_key FROM job WHERE state = 'queued' AND available_at <= now()",
    );
    assert.deepEqual(due.rows, [{ thread_key: "octo-org/widgets#1" }]);
    const dropped = await db.query("SELECT dedupe_key FROM job WHERE state = 'done'");
    assert.deepEqual(dropped.rows, [{ dedupe_key: "run.notice:4" }]);
    const left = await db.query<{ kind: string; thread_key: string }>(
      "SELECT kind, thread_key FROM effect WHERE kind <> 'notice.mention' ORDER BY kind",
    );
    assert.deepEqual(left.rows, [
      { kind: "notice", thread_key: "octo-org/widgets#1" },
      { kind: "notice.terminal", thread_key: "octo-org/widgets#2" },
    ]);
    const told = await db.query("SELECT key FROM effect WHERE kind = 'notice.mention'");
    assert.deepEqual(told.rows, [{ key: "gate-blocked:checks-red:any-head" }]);
  });

  it("on makes the look at Hail's entries in a merge queue due now, and no other job", async () => {
    const { db } = scratch;
    for (const [pr, waitsFor] of [
      [1, "merge-queue"],
      [2, "merge-freeze"],
    ] as const) {
      const payload = JSON.stringify({ headSha: "c1", execute: true, waitsFor });
      await db.query(
        `INSERT INTO job (kind, dedupe_key, thread_key, payload, available_at)
         VALUES ('run.merge', $1, $1, $2::jsonb, '2099-01-01')`,
        [`octo-org/widgets#${String(pr)}`, payload],
      );
    }
    assert.equal((await hail(["on"])).code, EXIT_OK);
    const due = await db.query<{ thread_key: string }>(
      "SELECT thread_key FROM job WHERE state = 'queued' AND available_at <= now()",
    );
    assert.deepEqual(due.rows, [{ thread_key: "octo-org/widgets#1" }]);
  });

  it("two operators at once leave one change and one audit row", async () => {
    await Promise.all([hail(["on"]), hail(["on"]), hail(["on"])]);
    assert.equal((await changes()).length, 1);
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
