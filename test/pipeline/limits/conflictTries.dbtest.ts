// The limit on conflict resolutions per file: the governor over the real
// Postgres stores, driven as the handler of run.resolve-conflict drives it.
import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it } from "node:test";

import type { SqlParam } from "../../../src/core/db.js";
import { PgEffectLedger } from "../../../src/core/effects.js";
import { unfenced } from "../../../src/core/ownershipFence.js";
import {
  DEFAULT_RETENTION_DAYS,
  retentionRules,
  runRetention,
} from "../../../src/core/retention.js";
import { rekeyState } from "../../../src/core/stateRows.js";
import { PgThreadStore } from "../../../src/core/threads.js";
import { TransientError } from "../../../src/core/types.js";
import { PgWorkLog } from "../../../src/core/workLog.js";
import type { ConflictTry } from "../../../src/pipeline/handlers/deps.js";
import { DEFAULT_LOOP_LIMITS } from "../../../src/pipeline/limits/loopTypes.js";
import { storeGovernor } from "../../../src/pipeline/limits/storeGovernor.js";
import {
  PgConflictTries,
  PgLimitGrantStore,
  PgOptInStore,
  PgStepLedger,
} from "../../../src/pipeline/stores/index.js";
import { PgVerdictLog } from "../../../src/core/verdictsPg.js";
import { openTestDb } from "../../core/support/testDb.js";
import type { TestDb } from "../../core/support/testDb.js";
import { MemoryLogger } from "../../fakes/logger.js";
import { systemClock } from "../../workspace/support/harness.js";

const KEY = "octo-org/widgets#7";
const FILE_STOP = "stop limit-update-max-attempts-per-file";
const PR_PARK = "park limit-update-max-rounds-per-pr";
const TABLES = "conflict_try, effect, limit_grant, opt_in, step_budget, verdict, work_log";

describe("conflict resolutions per file", () => {
  let testDb: TestDb;
  before(async () => {
    testDb = await openTestDb();
  });
  beforeEach(async () => {
    await testDb.db.query(`TRUNCATE ${TABLES}`);
  });
  after(async () => {
    await testDb.close();
  });

  /** What a worker has: nothing here survives a crash but the rows, so a new call is a new process. */
  const worker = (shadow = false) => {
    const { db } = testDb;
    const fence = unfenced("this test has no ownership lease");
    const options = { fence, isShadow: () => shadow };
    const conflicts = new PgConflictTries(db, options);
    const grants = new PgLimitGrantStore(db, options);
    const optIns = new PgOptInStore(db, options);
    const ask = storeGovernor({
      isShadow: () => shadow,
      limitsFor: () => ({
        limits: DEFAULT_LOOP_LIMITS,
        blockingSeverities: ["MAJOR"],
        stages: { internal: "required", external: "off" },
        checksConfigured: true,
      }),
      verdicts: new PgVerdictLog(db, options),
      steps: new PgStepLedger(db, options),
      effects: new PgEffectLedger(db, { fence }),
      ...{ conflicts, optIns, grants },
      workLog: new PgWorkLog(db),
      measure: () =>
        Promise.resolve({
          pr: {
            ...{ changedLines: 1, files: 1, excludedLines: 0, excludedFiles: 0 },
            ...{ largestFile: null, counted: [] },
          },
        }),
      clock: systemClock,
      log: new MemoryLogger(),
    });
    /** Asks, and records the attempt when the answer allows it. */
    const attempt = async (n: number, ...paths: string[]): Promise<string> => {
      const merge = { threadKey: KEY, headSha: `h${n}`, baseSha: `b${n}` };
      const files = paths.map((path) => ({ path }));
      const question = { ...merge, step: "update", conflict: true, conflictFiles: files } as const;
      const answer = await ask(question);
      if (answer.action !== "continue") return `${answer.action} ${answer.reason}`;
      assert.ok(answer.conflictTry);
      await conflicts.started({ ...merge, files, conflictTry: answer.conflictTry });
      return "started";
    };
    const confirm = (n: number) =>
      conflicts.settled({
        ...{ threadKey: KEY, headSha: `h${n}`, baseSha: `b${n}`, madeHead: `m${n}` },
      });
    const extend = (n: number) =>
      grants.grant({
        ...{ threadKey: KEY, head: `h${n}`, commentId: `c${n}` },
        grantedBy: { id: "1001", login: "alice" },
      });
    return { conflicts, optIns, ask, attempt, confirm, extend };
  };
  const optedIn = async (shadow = false) => {
    const w = worker(shadow);
    await w.optIns.open(KEY, new Date(Date.now() - 60_000).toISOString());
    return w;
  };

  it("counts an attempt whose process died before anything else happened", async () => {
    await optedIn();
    for (const n of [1, 1]) assert.equal(await worker().attempt(n, "a.ts"), "started");
    assert.equal(await worker().attempt(1, "a.ts"), FILE_STOP);
    assert.equal(await worker().attempt(9, "a.ts"), FILE_STOP, "a new head and base clear nothing");
  });

  it("{a,b}, then {a}, then {a,c} stops on a: a new file does not rescue it", async () => {
    const w = await optedIn();
    assert.equal(await w.attempt(1, "a.ts", "b.ts"), "started");
    assert.equal(await w.attempt(2, "a.ts"), "started");
    assert.equal(await w.attempt(3, "a.ts", "c.ts"), FILE_STOP);
    const conflictFiles = [{ path: "c.ts" }, { path: "a.ts", otherPr: 12 }];
    const question = { threadKey: KEY, headSha: "h3", step: "update", conflictFiles } as const;
    const answer = await w.ask(question);
    assert.ok(answer.action === "stop");
    assert.match(answer.detail, /conflict in "a\.ts".*pull request 12.*one after the other/u);
    assert.doesNotMatch(answer.detail, /c\.ts/u);
    assert.equal(await w.attempt(3, "b.ts", "c.ts"), "started", "b was tried once, c never");
  });

  it("three confirmed successes on one file do not stop; after the fifth round the pull request does", async () => {
    const w = await optedIn();
    for (let n = 1; n <= 5; n += 1) {
      assert.equal(await w.attempt(n, "a.ts"), "started", `round ${n}`);
      await w.confirm(n);
      await w.confirm(n);
    }
    assert.equal(await w.attempt(6, "a.ts"), PR_PARK);
    assert.equal(await w.attempt(6, "new.ts"), PR_PARK);
  });

  it("a success clears only its own files, and only for the merge it was made for", async () => {
    const w = await optedIn();
    await w.attempt(1, "a.ts", "b.ts");
    await w.attempt(2, "a.ts", "b.ts");
    await w.conflicts.settled({ threadKey: KEY, headSha: "h2", baseSha: "b9", madeHead: "m2" });
    assert.equal(await w.attempt(3, "a.ts"), FILE_STOP, "another base commit confirms nothing");
    await w.attempt(3, "c.ts");
    await w.confirm(3);
    assert.equal(await w.attempt(4, "a.ts"), FILE_STOP);
    await w.confirm(2);
    assert.equal(await w.attempt(4, "a.ts"), "started");
  });

  it("one extension is one attempt, also where both limits are reached, up to the ceiling", async () => {
    const w = await optedIn();
    for (const n of [1, 2]) await w.attempt(n, "a.ts");
    await w.extend(3);
    assert.equal(await w.attempt(3, "a.ts"), "started");
    assert.equal(await w.attempt(3, "a.ts"), FILE_STOP, "the attempt used it up");
    await w.confirm(3);
    for (const n of [4, 5]) assert.equal(await w.attempt(n, "a.ts"), "started");
    assert.equal(await w.attempt(6, "a.ts"), FILE_STOP, "both limits: the stop decides");
    await w.extend(6);
    assert.equal(await w.attempt(6, "a.ts"), "started");
    assert.equal(await w.attempt(6, "a.ts"), FILE_STOP);
  });

  it("an attempt whose model never started goes back to its files, with its extension", async () => {
    const w = await optedIn();
    const back = (n: number, ordinal: number) =>
      w.conflicts.returned({
        ...{ threadKey: KEY, headSha: `h${n}`, baseSha: `b${n}` },
        conflictTry: { ordinal, extension: null },
      });
    await w.attempt(1, "a.ts");
    await back(1, 1);
    await back(1, 1);
    await w.attempt(2, "a.ts");
    await back(9, 2);
    assert.equal(await w.attempt(3, "a.ts"), "started", "one is given back, one counts");
    assert.equal(await w.attempt(4, "a.ts"), FILE_STOP);
    await w.extend(4);
    assert.equal(await w.attempt(4, "a.ts"), "started");
    await back(4, 4);
    assert.equal(await w.attempt(4, "a.ts"), "started", "the same extension");
    assert.equal(await w.attempt(4, "a.ts"), FILE_STOP);
    await back(4, 5);
    assert.equal(await w.attempt(6, "b.ts"), PR_PARK, "still counted for the pull request");
  });

  it("an attempt that succeeded is not given back", async () => {
    const w = await optedIn();
    await w.attempt(1, "a.ts");
    await w.confirm(1);
    const merge = { threadKey: KEY, headSha: "h1", baseSha: "b1" };
    await w.conflicts.returned({ ...merge, conflictTry: { ordinal: 1, extension: null } });
    const [only] = await w.conflicts.list(KEY);
    assert.deepEqual([only?.settled, only?.returned], [true, false]);
  });

  it("no extension passes the ceiling", async () => {
    const w = await optedIn();
    for (const n of [1, 2]) await w.attempt(n, "a.ts");
    for (const n of [3, 4, 5]) {
      await w.extend(n);
      assert.equal(await w.attempt(n, "a.ts"), "started");
    }
    await w.extend(6);
    assert.equal(await w.attempt(6, "a.ts"), FILE_STOP);
  });

  it("an answer is good for one attempt", async () => {
    const w = await optedIn();
    const conflictTry: ConflictTry = { ordinal: 1, extension: null };
    const merge = { threadKey: KEY, headSha: "h1", baseSha: "b1", files: [{ path: "a.ts" }] };
    const both = await Promise.allSettled([
      w.conflicts.started({ ...merge, conflictTry }),
      worker().conflicts.started({ ...merge, conflictTry }),
    ]);
    const failed = both.filter((result) => result.status === "rejected");
    assert.equal(failed.length, 1);
    assert.ok(failed[0]?.reason instanceof TransientError);
    assert.equal((await w.conflicts.list(KEY)).length, 1);
  });

  it("keeps shadow and live apart, and follows a renamed repository", async () => {
    const shadow = await optedIn(true);
    for (const n of [1, 2]) await shadow.attempt(n, "a.ts");
    const live = await optedIn();
    assert.equal(await live.attempt(1, "a.ts"), "started");
    const moved = "octo-org/sprockets#7";
    await testDb.db.transaction((tx) => rekeyState(tx, KEY, moved));
    assert.equal((await live.conflicts.list(moved)).length, 1);
    assert.equal((await live.conflicts.list(KEY)).length, 0);
  });

  it("lose their files only when the pull request has been closed long enough, and still count", async () => {
    const { db } = testDb;
    const threads = new PgThreadStore(db, { fence: unfenced("this test has no ownership lease") });
    const rules = retentionRules(DEFAULT_RETENTION_DAYS).filter((r) => r.table === "conflict_try");
    const queryable = {
      query: (sql: string, values?: unknown[]) => db.query(sql, values as SqlParam[]),
    };
    const inDays = (days: number) => new Date(Date.now() + days * 86_400_000);
    const left = async (days: number): Promise<number> => {
      const [result] = await runRetention(queryable, rules, { now: () => inDays(days) });
      assert.equal(result?.status, "done");
      const tries = await worker().conflicts.list(KEY);
      assert.equal(tries.length, 1, "it counts for the pull request whatever happens");
      return tries.filter(({ headSha }) => headSha !== "").length;
    };
    await db.query("TRUNCATE thread CASCADE");
    const w = await optedIn();
    await w.attempt(1, "a.ts");
    assert.equal(await left(1000), 1, "no thread: nobody has seen it closed");
    await threads.ensure(KEY, "octo-org/widgets", 7);
    assert.equal(await left(1000), 1, "open, whatever the age");
    await threads.setClosed(KEY, true);
    await threads.setClosed(KEY, false);
    assert.equal(await left(1000), 1, "open again");
    await threads.setClosed(KEY, true);
    assert.equal(await left(179), 1, "not long enough");
    await db.query("UPDATE thread SET closed_at = now() - interval '10 days'");
    await threads.setClosed(KEY, true);
    assert.equal(await left(175), 1, "the attempt itself is too young");
    await db.query("UPDATE conflict_try SET started_at = now() - interval '900 days'");
    assert.equal(await left(169), 1, "closed too recently, however old the attempt");
    assert.equal(await left(171), 0, "the first time it was seen closed counts");
    const [bare] = await worker().conflicts.list(KEY);
    assert.deepEqual([bare?.baseSha, bare?.files], ["", [{ path: "" }]]);
    assert.equal(await w.attempt(2, "a.ts"), "started", "the next one is the second");
  });
});
