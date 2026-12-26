import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it } from "node:test";

import { EXIT_FAILURE, EXIT_OK } from "../../src/cli/commands.js";
import { systemClock } from "../../src/cli/compose/runtime.js";
import { runCli } from "../../src/cli/run.js";
import { connectDb } from "../../src/core/db.js";
import { readMigrations } from "../../src/core/migrate.js";
import { openTestDb, testDatabaseUrl } from "../core/support/testDb.js";
import type { TestDb } from "../core/support/testDb.js";
import { FakeConfigFiles } from "../fakes/configFiles.js";
import { memoryFetch, testContext } from "./support.js";

// `hail tick` as a command, on the real queue and the real tables.

const config = (polling: boolean, reconcile: boolean, more = ""): string => `
version: 1
secrets:
  bot: env:HAIL_BOT_CREDENTIAL
  hook: env:HAIL_HOOK_VALUE
forges:
  main:
    kind: github
    auth: { type: token, token: "\${secret:bot}" }
    bot_id: "4000"
    webhook: { secret: "\${secret:hook}" }
    polling: { enabled: ${String(polling)} }
default_forge: main
agents:
  helper: { type: cli, adapter: example-cli, auth: { mode: subscription } }
defaults:
  trust: { maintainers: [{ id: "101", login: alice }] }
  roles: { review: { agents: [helper] }, fix: { agents: [helper] } }
repos:
  octo-org/widgets: { mode: shadow }
reconcile: { enabled: ${String(reconcile)} }
cleanup: { batch_size: 10 }
retention: { deliveries: 7d }
${more}`;

describe("hail tick against Postgres", () => {
  let scratch: TestDb;
  before(async () => {
    scratch = await openTestDb();
  });
  after(async () => {
    await scratch.close();
  });
  beforeEach(async () => {
    await scratch.db.query("TRUNCATE job, delivery, thread, effect CASCADE");
  });

  const tick = async (polling = false, reconcile = false, more = "") => {
    const { fetch, seen } = memoryFetch();
    const { context, out, err } = testContext({
      env: {
        HAIL_BOT_CREDENTIAL: "invented-bot-credential-value",
        HAIL_HOOK_VALUE: "invented-hook-value",
        HAIL_DATABASE_URL: testDatabaseUrl(),
      },
      files: new FakeConfigFiles({ "hail.yaml": config(polling, reconcile, more) }),
      clock: systemClock,
      connectDb,
      readMigrations: () => readMigrations(),
      fetch,
    });
    const args = ["tick", "--config", "hail.yaml", "--schema", scratch.schema];
    const code = await runCli(args, context);
    const lines = (out() + err()).split("\n").filter((line) => line.startsWith("{"));
    const events = lines.map((line) => JSON.parse(line) as Record<string, unknown>);
    const done = events.filter(({ event }) => event === "tick.done");
    const rows = events
      .filter(({ event }) => event === "retention.table")
      .reduce((sum, line) => sum + Number(line["rows"]), 0);
    return { code, seen, events, tasks: done.map(({ task }) => task), rows };
  };
  const oldDeliveries = (count: number) =>
    scratch.db.query(
      `INSERT INTO delivery (delivery_guid, event, received_at)
       SELECT 'old-' || n, 'push', now() - interval '8 days' FROM generate_series(1, $1::int) AS n`,
      [count],
    );
  const count = async (table: string): Promise<number> =>
    Number((await scratch.db.query(`SELECT count(*) AS n FROM ${table}`)).rows[0]?.["n"]);

  it("applies the configured retention, spares an open pull request and queues a stale job again", async () => {
    await oldDeliveries(25);
    await scratch.db.query(
      "INSERT INTO delivery (delivery_guid, event, received_at) VALUES ('new', 'push', now() - interval '6 days')",
    );
    await scratch.db.query(
      `INSERT INTO thread (thread_key, repo, pr, closed_at)
       VALUES ('octo-org/widgets#1', 'octo-org/widgets', 1, NULL),
              ('octo-org/widgets#2', 'octo-org/widgets', 2, now() - interval '2 years')`,
    );
    await scratch.db.query(
      `INSERT INTO effect (thread_key, kind, key, state, created_at)
       SELECT thread_key, 'merge', 'k', 'confirmed', now() - interval '2 years' FROM thread`,
    );
    await scratch.db.query(
      `INSERT INTO job (kind, dedupe_key, thread_key, state, claimed_by, lease_token, claimed_at, heartbeat_at)
       VALUES ('comment', 'd', 'octo-org/widgets#1', 'claimed', 'gone', 't',
               now() - interval '1 day', now() - interval '1 day')`,
    );

    const first = await tick();

    assert.equal(first.code, EXIT_OK);
    assert.deepEqual(first.tasks, ["queue.reap", "threads.unseen", "holds.remind", "retention"]);
    assert.deepEqual(
      first.seen,
      [],
      "nothing has been silent for long, so the code host is not asked",
    );
    assert.equal(first.rows, 26);
    assert.equal(await count("delivery"), 1);
    const effects = await scratch.db.query("SELECT thread_key FROM effect");
    assert.deepEqual(effects.rows, [{ thread_key: "octo-org/widgets#1" }]);
    const job = await scratch.db.query("SELECT state FROM job");
    assert.deepEqual(job.rows, [{ state: "queued" }]);

    const second = await tick();
    assert.deepEqual([second.code, second.rows], [EXIT_OK, 0], "a second tick finds nothing");
  });

  it("three ticks at once delete each row once", async () => {
    await oldDeliveries(60);
    const ticks = await Promise.all([tick(), tick(), tick()]);
    assert.deepEqual(
      ticks.map(({ code }) => code),
      [EXIT_OK, EXIT_OK, EXIT_OK],
    );
    // One that found every row held by the others is done; what is left over is the next tick's.
    const last = await tick();
    assert.equal(
      [...ticks, last].reduce((sum, { rows }) => sum + rows, 0),
      60,
    );
    assert.equal(await count("delivery"), 0);
  });

  it("fails when a table cannot be cleaned, after the other tables and tasks had their turn", async () => {
    await oldDeliveries(5);
    await scratch.db.query("ALTER TABLE scan_result RENAME COLUMN scanned_at TO scanned");
    try {
      const { code, tasks, events } = await tick();
      assert.equal(code, EXIT_FAILURE);
      assert.deepEqual(tasks, ["queue.reap", "threads.unseen", "holds.remind"]);
      const failed = events.find(({ event }) => event === "tick.failed");
      assert.match(String(failed?.["error"]), /retention failed for scan_result \(42703\)/u);
      assert.equal(await count("delivery"), 0);
    } finally {
      await scratch.db.query("ALTER TABLE scan_result RENAME COLUMN scanned TO scanned_at");
    }
  });

  it("queues one look for lost work per repository, however many ticks run", async () => {
    const [first] = await Promise.all([tick(false, true), tick(false, true), tick(false, true)]);
    assert.deepEqual(first.tasks, [
      ...["queue.reap", "threads.unseen", "reconcile.enqueue", "holds.remind", "retention"],
    ]);
    const jobs = await scratch.db.query("SELECT kind, thread_key, state FROM job");
    assert.deepEqual(jobs.rows, [
      { kind: "reconcile.repo", thread_key: "octo-org/widgets", state: "queued" },
    ]);
  });

  it("sends its metrics once before it ends, and a receiver that refuses does not fail it", async () => {
    await scratch.db.query(
      `INSERT INTO job (kind, dedupe_key, thread_key, state)
       VALUES ('comment', 'd', 'octo-org/widgets#1', 'queued')`,
    );
    const { code, seen, events } = await tick(
      false,
      false,
      "observability: { metrics: { exporter: otlp, endpoint: 'https://collector.example.test' } }\n",
    );
    assert.equal(code, EXIT_OK);
    const [push, ...others] = seen;
    assert.deepEqual(others, []);
    assert.equal(push?.url, "https://collector.example.test/v1/metrics");
    assert.match(push.body ?? "", /"hail_queue_depth"/u);
    assert.match(push.body ?? "", /"hail\.command","value":\{"stringValue":"tick"\}/u);
    // The network of this test answers 404 to everything it does not know.
    const failed = events.filter(({ event }) => event === "otlp.export.failed");
    assert.deepEqual(
      failed.map(({ status }) => status),
      [404],
    );
  });

  it("polls as well where a forge has polling enabled, and never writes there", async () => {
    const { seen, events } = await tick(true);
    const about = events.filter(({ task }) => task === "ingest.poll:main");
    assert.ok(about.length > 0, "the polling task ran");
    assert.ok(seen.length > 0);
    assert.deepEqual(
      seen.filter(({ method }) => method !== "GET"),
      [],
    );
  });
});
