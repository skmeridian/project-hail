import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it } from "node:test";

import { EXIT_FAILURE, EXIT_OK, runCli } from "../../src/cli/run.js";
import { looselyTyped } from "../../src/core/breakerClear.js";
import { createBreakerStore } from "../../src/core/breakerStore.js";
import { connectDb } from "../../src/core/db.js";
import type { BudgetScope } from "../../src/core/types.js";
import { FakeConfigFiles } from "../fakes/configFiles.js";
import { openTestDb, testDatabaseUrl } from "../core/support/testDb.js";
import type { TestDb } from "../core/support/testDb.js";

const OPENED = new Date("2031-03-04T12:00:00Z");
const REPO = "octo-org/widgets";
const TOO_LONG = { kind: "failed", summary: "paused", reason: "runners-paused-too-long" };

describe("hail breaker against Postgres", () => {
  let scratch: TestDb;
  before(async () => {
    scratch = await openTestDb();
  });
  after(async () => {
    await scratch.close();
  });
  beforeEach(async () => {
    await scratch.db.query("TRUNCATE job, thread, breaker, breaker_audit, retry_budget");
  });

  const hail = async (...argv: string[]): Promise<{ code: number; text: string }> => {
    let text = "";
    const write = (part: string): void => {
      text += part;
    };
    const code = await runCli(["breaker", ...argv, "--schema", scratch.schema], {
      ...{ stdout: write, stderr: write, files: new FakeConfigFiles({}), version: "0.0.0" },
      env: { HAIL_DATABASE_URL: testDatabaseUrl(), USER: "alice" },
      connectDb,
      readMigrations: () => Promise.resolve([]),
    });
    return { code, text };
  };
  const pause = (scope: BudgetScope, scopeId: string, until: Date | null = null) =>
    createBreakerStore(looselyTyped(scratch.db), () => OPENED).open({
      ...{ scope, scopeId, reason: "auth", until, nextProbeAt: null, detail: {} },
    });
  const thread = (pr: number, repo = REPO) =>
    scratch.db.query(
      "INSERT INTO thread (thread_key, repo, pr, head_sha, repo_id) VALUES ($1, $2, $3, 'c1', $2)",
      [`${repo}#${String(pr)}`, repo, pr],
    );
  /** A job that waits (`error`) or ended (`outcome`), an hour after the pause opened. */
  const job = (
    pr: number,
    over: { repo?: string; error?: string; outcome?: object; ended?: string; key?: string } = {},
  ) => {
    const key = `${over.repo ?? REPO}#${String(pr)}`;
    return scratch.db.query(
      `INSERT INTO job (kind, dedupe_key, thread_key, payload, state, available_at, error, outcome, finished_at)
       VALUES ('run.review', $1, $2, '{"headSha":"c1"}', $3, '2099-01-01', $4, $5::jsonb, $6::timestamptz)`,
      [
        over.key ?? `${key}:review`,
        key,
        over.outcome === undefined ? "queued" : "failed",
        over.error ?? null,
        over.outcome === undefined ? null : JSON.stringify(over.outcome),
        over.outcome === undefined ? null : (over.ended ?? "2031-03-04T13:00:00Z"),
      ],
    );
  };
  /** The threads with a job that can be claimed now. */
  const due = async (): Promise<string[]> =>
    (
      await scratch.db.query<{ thread_key: string }>(
        `SELECT thread_key FROM job WHERE state = 'queued' AND available_at <= now() ORDER BY 1`,
      )
    ).rows.map((row) => row.thread_key);

  it("lists what is paused, and says when nothing is", async () => {
    assert.deepEqual(await hail("list"), { code: EXIT_OK, text: "nothing is paused\n" });
    await pause("runner", "hosted");
    await pause("repo", REPO, new Date("2099-01-01T00:00:00Z"));
    assert.deepEqual(await hail("list"), {
      code: EXIT_OK,
      text:
        `repo:${REPO}  auth  since 2031-03-04T12:00:00.000Z  ends 2099-01-01T00:00:00.000Z\n` +
        "runner:hosted  auth  since 2031-03-04T12:00:00.000Z  until cleared\n",
    });
  });

  it("clears a pause once, records who did it, and wakes the waiting jobs", async () => {
    await pause("runner", "hosted");
    await job(1, { error: "runners-paused" });
    await job(2, { error: "RunnersPausedError: hosted: auth" });
    await job(3, { error: "TransientError: connection lost" });
    const cleared = await hail("clear", "runner:hosted");
    assert.deepEqual(cleared, {
      code: EXIT_OK,
      text: "cleared runner:hosted: 2 waiting job(s) due now, 0 ended job(s) queued again\n",
    });
    assert.deepEqual(await due(), [`${REPO}#1`, `${REPO}#2`]);
    const audit = await scratch.db.query(
      "SELECT scope, scope_id, action, actor FROM breaker_audit WHERE actor LIKE 'cli:%'",
    );
    assert.deepEqual(audit.rows, [
      { scope: "runner", scope_id: "hosted", action: "closed", actor: "cli:alice" },
    ]);
    const again = await hail("clear", "runner:hosted");
    assert.equal(again.code, EXIT_FAILURE);
    assert.match(again.text, /nothing is paused at "runner:hosted"/);
  });

  it("queues again what ended because of the pause, and nothing else", async () => {
    await pause("runner", "hosted");
    for (const pr of [1, 2, 3, 4, 5]) await thread(pr);
    await job(1, { outcome: TOO_LONG });
    await job(2, {
      outcome: {
        ...{ kind: "failed", reason: "requeue-limit" },
        summary: "stopped after 48 deferrals without progress (last reason: runners-paused)",
      },
    });
    await job(3, { outcome: { ...TOO_LONG, reason: "handler-error" } });
    await job(4, { outcome: TOO_LONG, ended: "2031-03-04T11:00:00Z" });
    await job(5, { outcome: TOO_LONG });
    await job(5, { outcome: { ...TOO_LONG, reason: "handler-error" }, key: "later" });
    await scratch.db.query(
      `INSERT INTO retry_budget (thread_key, head, step, counter, used)
       SELECT thread_key, 'c1', 'run.review', 'attempt', 2 FROM thread WHERE pr IN (1, 3)`,
    );
    const { text } = await hail("clear", "runner:hosted");
    assert.match(text, /0 waiting job\(s\) due now, 2 ended job\(s\) queued again/);
    assert.deepEqual(await due(), [`${REPO}#1`, `${REPO}#2`]);
    const queued = await scratch.db.query("SELECT DISTINCT payload FROM job WHERE state='queued'");
    assert.deepEqual(queued.rows, [{ payload: { headSha: "c1" } }]);
    const budget = await scratch.db.query("SELECT thread_key FROM retry_budget");
    assert.deepEqual(budget.rows, [{ thread_key: `${REPO}#3` }], "only the revived step is reset");
  });

  it("keeps to the repository or pull request that was paused", async () => {
    const other = "octo-org/gadgets";
    const waiting = { error: "runners-paused" };
    for (const [scope, expected] of [
      [`repo:${REPO}`, [`${REPO}#1`, `${REPO}#2`]],
      [`repo:id:${REPO}`, [`${REPO}#1`, `${REPO}#2`]],
      [`thread:${REPO}#1`, [`${REPO}#1`]],
    ] as const) {
      await scratch.db.query("TRUNCATE job, thread, breaker");
      for (const pr of [1, 2]) await thread(pr);
      await thread(1, other);
      for (const pr of [1, 2]) await job(pr, waiting);
      await job(1, { ...waiting, repo: other });
      const colon = scope.indexOf(":");
      await pause(scope.slice(0, colon) as BudgetScope, scope.slice(colon + 1));
      assert.equal((await hail("clear", scope)).code, EXIT_OK);
      assert.deepEqual(await due(), expected);
    }
  });
});
