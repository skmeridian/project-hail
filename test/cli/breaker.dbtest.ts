import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it } from "node:test";

import { EXIT_FAILURE, EXIT_OK, runCli } from "../../src/cli/run.js";
import { connectDb } from "../../src/core/db.js";
import type { BudgetScope } from "../../src/core/types.js";
import { NOTICE_EFFECT, TERMINAL_NOTICE_EFFECT } from "../../src/pipeline/handlers/common.js";
import { noticeKey } from "../../src/pipeline/notices.js";
import { MENTION_EFFECT } from "../../src/pipeline/handlers/postNotice.js";
import { openTestDb, testDatabaseUrl } from "../core/support/testDb.js";
import type { TestDb } from "../core/support/testDb.js";
import { testContext } from "./support.js";

const OPENED = new Date("2031-03-04T12:00:00Z");
const REPO = "octo-org/widgets";
const TOO_LONG = { kind: "failed", summary: "paused", reason: "runners-paused-too-long" };
const waits = "runners-paused";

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
    const { context, out, err } = testContext({
      env: { HAIL_DATABASE_URL: testDatabaseUrl(), USER: "alice" },
      connectDb,
    });
    const code = await runCli(["breaker", ...argv, "--schema", scratch.schema], context);
    return { code, text: out() + err() };
  };
  const pause = (scope: BudgetScope, scopeId: string, until: Date | null = null) =>
    scratch.db.query(
      "INSERT INTO breaker (scope, scope_id, reason, opened_at, until) VALUES ($1, $2, 'auth', $3, $4)",
      [scope, scopeId, OPENED, until],
    );
  const thread = (pr: number, repo = REPO) =>
    scratch.db.query(
      "INSERT INTO thread (thread_key, repo, pr, head_sha, repo_id) VALUES ($1, $2, $3, 'c1', $2)",
      [`${repo}#${String(pr)}`, repo, pr],
    );
  /** A job that waits, or that ended (`outcome`) an hour after the pause opened. */
  const job = (
    pr: number,
    over: { repo?: string; waits?: string; outcome?: object; ended?: string; key?: string } = {},
  ) => {
    const key = `${over.repo ?? REPO}#${String(pr)}`;
    return scratch.db.query(
      `INSERT INTO job (kind, dedupe_key, thread_key, payload, state, available_at, wait_reason, outcome, finished_at)
       VALUES ('run.review', $1, $2, '{"headSha":"c1"}', $3, '2099-01-01', $4, $5::jsonb, $6::timestamptz)`,
      [
        over.key ?? `${key}:review`,
        key,
        over.outcome === undefined ? "queued" : "failed",
        over.waits ?? null,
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
    await job(1, { waits: "runners-paused" });
    await job(2, { waits: "runners-paused" });
    await job(3, { waits: "rate-limited" });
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
    await job(1, { waits, outcome: TOO_LONG });
    await job(2, { waits, outcome: { ...TOO_LONG, reason: "requeue-limit" } });
    // Failed on its own, whatever its text says.
    await job(3, { outcome: { ...TOO_LONG, summary: "last reason: runners-paused" } });
    await job(4, { waits, outcome: TOO_LONG, ended: "2031-03-04T11:00:00Z" });
    await job(5, { waits, outcome: TOO_LONG });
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

  describe("a pull request that was told its step had failed", () => {
    const key = `${REPO}#1`;
    const effect = (kind: string, id: string, detail: object) =>
      scratch.db.query(
        `INSERT INTO effect (thread_key, kind, key, head, state, detail)
         VALUES ($1, $2, $3, 'c1', 'confirmed', $4::jsonb)`,
        [key, kind, id, JSON.stringify(detail)],
      );
    const failed = async (): Promise<string> => {
      await scratch.db.query("TRUNCATE effect");
      await pause("runner", "hosted");
      await thread(1);
      await job(1, { waits, outcome: TOO_LONG });
      const row = await scratch.db.query<{ id: string }>("SELECT id::text AS id FROM job");
      return row.rows[0]?.id ?? "";
    };
    const left = async (): Promise<unknown[]> =>
      (await scratch.db.query("SELECT kind, key FROM effect ORDER BY kind, key")).rows;
    const notices = async (): Promise<unknown[]> =>
      (
        await scratch.db.query(
          "SELECT state, payload->>'notice' AS notice FROM job WHERE kind = 'run.notice' ORDER BY id",
        )
      ).rows;

    it("is told once that work resumed, and no longer waits for a person", async () => {
      await failed();
      const { reason } = TOO_LONG;
      const notice = noticeKey({ kind: "job-failed", step: "run.review", reason, head: "c1" });
      await effect(NOTICE_EFFECT, notice, {});
      await effect(NOTICE_EFFECT, "limit-reached:rounds:c1", {});
      await effect(TERMINAL_NOTICE_EFFECT, "c1", { kind: "job-failed", reason });
      // Goes too: the operator took the pull request up again, so its next stop mentions people.
      await effect(MENTION_EFFECT, "job-failed:run.review:any-head", {});
      await hail("clear", "runner:hosted");
      assert.deepEqual(await left(), [{ kind: NOTICE_EFFECT, key: "limit-reached:rounds:c1" }]);
      assert.deepEqual(await notices(), [{ state: "queued", notice: "resumed" }]);
    });

    it("is told again when the step failed for a second pause at the same commit", async () => {
      await failed();
      const { reason } = TOO_LONG;
      const stop = noticeKey({ kind: "job-failed", step: "run.review", reason, head: "c1" });
      const resumed = noticeKey({ kind: "resumed", reason: "pause-cleared", head: "c1" });
      await effect(NOTICE_EFFECT, stop, {});
      await hail("clear", "runner:hosted");
      // "Work resumed" is posted; then the step runs into the next pause and fails again.
      await effect(NOTICE_EFFECT, resumed, {});
      await scratch.db.query("UPDATE job SET state = 'done' WHERE kind = 'run.notice'");
      await scratch.db.query("DELETE FROM job WHERE kind = 'run.review'");
      await job(1, { waits, outcome: TOO_LONG });
      await effect(NOTICE_EFFECT, stop, {});
      await pause("runner", "hosted");
      await hail("clear", "runner:hosted");
      assert.deepEqual(await left(), [], "the notice handler finds no record and posts");
      assert.deepEqual(await notices(), [
        { state: "done", notice: "resumed" },
        { state: "queued", notice: "resumed" },
      ]);
    });

    it("keeps a stop that has another cause", async () => {
      await failed();
      await effect(TERMINAL_NOTICE_EFFECT, "c1", { kind: "limit-reached", reason: "rounds" });
      await hail("clear", "runner:hosted");
      assert.deepEqual(await left(), [{ kind: TERMINAL_NOTICE_EFFECT, key: "c1" }]);
      assert.deepEqual(await notices(), []);
    });

    it("is told nothing when the notice had not been posted yet", async () => {
      const id = await failed();
      await scratch.db.query(
        `INSERT INTO job (kind, dedupe_key, thread_key, payload)
         VALUES ('run.notice', 'n1', $1, $2::jsonb)`,
        [key, JSON.stringify({ notice: "job-failed", failedJobId: id })],
      );
      await hail("clear", "runner:hosted");
      assert.deepEqual(await notices(), [{ state: "done", notice: "job-failed" }]);
      assert.deepEqual(await due(), [key]);
    });
  });

  it("keeps to the repository or pull request that was paused", async () => {
    const other = "octo-org/gadgets";
    const waiting = { waits: "runners-paused" };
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
