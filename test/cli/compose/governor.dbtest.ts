// The loop governor as composition builds it: the Postgres stores, and real
// git over a local repository for the size of the change. The code host is the
// in-memory fake.
import assert from "node:assert/strict";
import { mkdir, readdir } from "node:fs/promises";
import path from "node:path";
import { after, before, beforeEach, describe, it } from "node:test";

import { commitIdentity } from "../../../src/cli/compose/agentStep.js";
import { composeLoopGovernor } from "../../../src/cli/compose/governor.js";
import { parseConfig } from "../../../src/config/parse.js";
import type { SqlParam } from "../../../src/core/db.js";
import { PgEffectLedger } from "../../../src/core/effects.js";
import { TransientError } from "../../../src/core/types.js";
import type { JsonObject } from "../../../src/core/types.js";
import { unfenced } from "../../../src/core/ownershipFence.js";
import {
  DEFAULT_RETENTION_DAYS,
  retentionRules,
  runRetention,
} from "../../../src/core/retention.js";
import { PgThreadStore } from "../../../src/core/threads.js";
import { PgResourceStore } from "../../../src/core/resourcesPg.js";
import type { ForgeRegistry } from "../../../src/forge/types.js";
import { guardWrites } from "../../../src/forge/writeGuard.js";
import { DEFAULT_LOOP_LIMITS } from "../../../src/pipeline/limits/loopTypes.js";
import { ROUND_STEPS } from "../../../src/pipeline/limits/roundSteps.js";
import { createStateStores } from "../../../src/pipeline/stores/index.js";
import type { Exec } from "../../../src/workspace/exec.js";
import { NodeExec } from "../../../src/workspace/exec.js";
import { minimal } from "../../config/fixtures.js";
import type { Raw } from "../../config/fixtures.js";
import { openTestDb } from "../../core/support/testDb.js";
import type { TestDb } from "../../core/support/testDb.js";
import { MemoryLogger } from "../../fakes/logger.js";
import { THREAD, world } from "../../pipeline/handlers/support.js";
import type { Origin, TempRoot } from "../../workspace/support/harness.js";
import { makeOrigin, makeTempRoot, systemClock } from "../../workspace/support/harness.js";

const FILE = "src/widget.ts";
const TABLES =
  "conflict_try, effect, limit_grant, loop_start, opt_in, resource, step_budget, thread, verdict, work_log";
const A = { source: "internal", path: FILE, line: 1, titleHash: "hash-a" };
const HOUR = 3_600_000;

describe("composeLoopGovernor", () => {
  let testDb: TestDb;
  let root: TempRoot;
  let origin: Origin;
  let roots: { readonly workRoot: string; readonly hostRoot: string };
  let branchNo = 0;

  before(async () => {
    testDb = await openTestDb();
    root = await makeTempRoot();
    origin = await makeOrigin(root);
    roots = { workRoot: path.join(root.dir, "work"), hostRoot: path.join(root.dir, "host") };
    await mkdir(roots.workRoot);
    await mkdir(roots.hostRoot);
  });
  beforeEach(async () => {
    await testDb.db.query(`TRUNCATE ${TABLES}`);
  });
  after(async () => {
    await testDb.close();
    await root.dispose();
  });

  /** A pull request that adds `lines` lines, opted in, with the governor composed over it. */
  const setup = async ({ lines = 5, checks = {} }: { lines?: number; checks?: Raw } = {}) => {
    const branch = `topic-${String((branchNo += 1))}`;
    const baseTip = await origin.branch(branch, "main");
    const head = await origin.commit(branch, { [FILE]: "line\n".repeat(lines) }, "work");
    const w = world({ head: { branch, sha: head, cloneUrl: origin.url } });
    const base = minimal();
    const config = parseConfig({
      ...base,
      defaults: { ...(base["defaults"] as Raw), checks },
    });
    const { db } = testDb;
    const fence = unfenced("this test has no ownership lease");
    const stores = createStateStores(db, w.deps.forges, fence);
    const effects = new PgEffectLedger(db, { fence });
    // The local repository has branches only, not the ref a code host keeps per pull request.
    const plain = w.deps.forges.get(w.pr.repo.forgeId);
    const local = guardWrites(
      { ...plain, repo: { ...plain.repo, prHeadRefspec: () => null } },
      () => "live",
      { log: new MemoryLogger() },
    );
    const forges: ForgeRegistry = {
      ...w.deps.forges,
      defaultForgeId: w.deps.forges.defaultForgeId,
      get: () => local,
    };
    // The fake code host has no commits of its own: its base branch is where the repository's is.
    w.host.setBranch(w.pr.repo, "main", baseTip);
    let processes = 0;
    const real = new NodeExec();
    const exec: Exec = {
      run: (...call) => {
        processes += 1;
        return real.run(...call);
      },
    };
    const common = {
      config,
      forges,
      db,
      stores,
      effects,
      clock: systemClock,
      log: new MemoryLogger(),
    };
    /** A worker for short jobs: no git, no roots. */
    const askShort = await composeLoopGovernor(common);
    const measuring = {
      ...roots,
      exec,
      tracker: new PgResourceStore({
        query: (text, values) => db.query(text, values as readonly SqlParam[]),
      }),
      hostname: "host-a",
      hostEnv: process.env,
      identity: commitIdentity(config),
    };
    const ask = await composeLoopGovernor({ ...common, measuring });
    await stores.optIns.open(THREAD, new Date(Date.now() - 100 * HOUR).toISOString());
    const may = async (step: "review" | "fix" | "external"): Promise<string> => {
      const answer = await ask({ threadKey: THREAD, headSha: head, step });
      return answer.action === "continue" ? "continue" : `${answer.action} ${answer.reason}`;
    };
    /** One reviewed head with finding `a`, and a fix round whose answer the host judged so. */
    const lap = async (headSha: string, judged?: string) => {
      await stores.steps.spend({ threadKey: THREAD, headSha, step: ROUND_STEPS.review });
      await stores.verdicts.record({
        threadKey: THREAD,
        headSha,
        source: "internal",
        verdict: "changes",
        cycle: 0,
        detail: { findings: [{ severity: "MAJOR", fingerprint: A }] },
      });
      if (judged === undefined) return;
      await stores.steps.spend({ threadKey: THREAD, headSha, step: ROUND_STEPS.fix });
      const claims = [{ fingerprint: A, claimed: "fixed", judged }];
      await effects.record(THREAD, "fix-claims", headSha, { claims });
    };
    return { ask, askShort, head, baseTip, effects, stores, may, lap, processes: () => processes };
  };

  it("measures the real change, lets a round start and leaves nothing behind", async () => {
    const s = await setup();
    assert.equal(await s.may("review"), "continue");
    const fix = await s.ask({ threadKey: THREAD, headSha: s.head, step: "fix" });
    assert.ok(fix.action === "continue");
    const { maxGrowth, maxChangedLinesPerRound } = DEFAULT_LOOP_LIMITS.size.fix;
    assert.ok(maxGrowth.floorLines < maxChangedLinesPerRound.max);
    assert.equal(fix.lineAllowance, maxGrowth.floorLines, "a small change may only grow a little");
    const open = await testDb.db.query("SELECT 1 FROM resource WHERE state <> 'released'");
    assert.equal(open.rows.length, 0);
    const { rows } = await testDb.db.query("SELECT 1 FROM resource");
    assert.ok(rows.length > 0, "the checkout was registered");
    assert.deepEqual(await readdir(path.join(roots.workRoot, "jobs")), []);
  });

  it("a worker without git plans the step, and the job that calls the model refuses it", async () => {
    const s = await setup({ lines: DEFAULT_LOOP_LIMITS.size.pr.maxChangedLines.max + 1 });
    const review = { threadKey: THREAD, headSha: s.head, step: "review" } as const;
    const planned = { ...review, planning: true } as const;
    assert.equal((await s.askShort(planned)).action, "continue");
    assert.equal((await s.ask(planned)).action, "continue");
    assert.equal(s.processes(), 0, "planning starts no process, also where it could");
    await assert.rejects(s.askShort(review), TransientError);

    assert.equal(await s.may("review"), "stop limit-pr-max-changed-lines");
    const measured = s.processes();
    assert.ok(measured > 0);
    assert.equal((await s.askShort(planned)).action, "stop", "the stored size answers from now on");
    assert.equal(await s.may("fix"), "stop limit-pr-max-changed-lines");
    assert.equal(s.processes(), measured, "measured once");
  });

  it("stops a change that is too large before any round", async () => {
    const s = await setup({ lines: DEFAULT_LOOP_LIMITS.size.pr.maxChangedLines.max + 1 });
    assert.equal(await s.may("review"), "stop limit-pr-max-changed-lines");
  });

  it("adds up what fixes changed, and finds out whether a push without an answer arrived", async () => {
    const s = await setup();
    const { floorLines } = DEFAULT_LOOP_LIMITS.size.fix.maxGrowth;
    const round = async (start: string, size: JsonObject): Promise<void> => {
      await s.stores.steps.spend({ threadKey: THREAD, headSha: start, step: ROUND_STEPS.fix });
      await s.effects.confirm(THREAD, "fix-size", start, { size: { before: 5, ...size } });
    };
    const allowed = async () => {
      const answer = await s.ask({ threadKey: THREAD, headSha: s.head, step: "fix" });
      return answer.action === "continue" ? answer.lineAllowance : answer.reason;
    };
    await round("h1", { commit: "h2", lines: 50, landed: true });
    assert.equal(await allowed(), floorLines - 50);
    await round("h2", { commit: "f".repeat(40), lines: 60, landed: null });
    assert.equal(await allowed(), floorLines - 50, "nobody has this commit");
    await round("h3", { commit: s.baseTip, lines: 70, landed: null });
    assert.equal(await allowed(), floorLines - 120, "the branch contains this commit");
    const settled = async (key: string) => {
      const size = (await s.effects.get(THREAD, "fix-size", key))?.detail?.["size"];
      return (size as { landed: unknown }).landed;
    };
    assert.deepEqual([await settled("h2"), await settled("h3")], [false, true]);
    const before = s.processes();
    assert.equal(await allowed(), floorLines - 120);
    assert.equal(s.processes(), before, "looked up once");

    // The daily clean-up keeps the figures of an open pull request, however old they are.
    const { db } = testDb;
    const threads = new PgThreadStore(db, { fence: unfenced("this test has no ownership lease") });
    await threads.ensure(THREAD, "octo-org/widgets", 7);
    await db.query("UPDATE effect SET created_at = now() - interval '900 days'");
    const rules = retentionRules(DEFAULT_RETENTION_DAYS).filter(({ table }) => table === "effect");
    const queryable = {
      query: (sql: string, values?: unknown[]) => db.query(sql, values as SqlParam[]),
    };
    const [pruned] = await runRetention(queryable, rules, systemClock);
    assert.equal(pruned?.status, "done");
    assert.equal(await allowed(), floorLines - 120);
  });

  it("counts the rounds other commits spent, and one extension buys one more", async () => {
    const s = await setup();
    const { max } = DEFAULT_LOOP_LIMITS.rounds.external.perPr;
    const spend = (headSha: string) =>
      s.stores.steps.spend({ threadKey: THREAD, headSha, step: ROUND_STEPS.external });
    for (let i = 0; i < max; i += 1) {
      assert.equal(await s.may("external"), "continue");
      await spend(`h${String(i)}`);
    }
    const parked = "park limit-external-max-rounds-per-pr";
    assert.equal(await s.may("external"), parked);
    await s.stores.limitGrants.grant({
      threadKey: THREAD,
      head: s.head,
      grantedBy: { id: "u-mona", login: "mona" },
      commentId: "c1",
    });
    assert.equal(await s.may("external"), "continue");
    assert.equal(await s.may("external"), "continue", "asking twice spends one extension once");
    const [grant] = await s.stores.limitGrants.list(THREAD);
    assert.equal(grant?.use?.limit, "external.max_rounds_per_pr");
    await spend(s.head);
    assert.equal(await s.may("external"), parked);
  });

  it("parks a finding that keeps coming back, by the host's judgement", async () => {
    const commands = [{ name: "test", run: ["example-test"] }];
    for (const [checks, judged, reason] of [
      [{ commands }, "deferred", "no-progress-repeated-finding"],
      [{}, "infra-error", "checks-not-configured"],
    ] as const) {
      await testDb.db.query(`TRUNCATE ${TABLES}`);
      const s = await setup({ checks });
      for (const head of ["h1", "h2", "h3"]) await s.lap(head, judged);
      await s.lap(s.head);
      assert.equal(await s.may("fix"), `park ${reason}`);
    }
  });

  it("counts the time jobs ran, not the days since the opt-in", async () => {
    const s = await setup();
    assert.equal(await s.may("review"), "continue");
    await testDb.db.query(
      `INSERT INTO work_log (thread_key, kind, started_at, ended_at)
       VALUES ($1, 'run.fixer', now() - interval '14 hours', now() - interval '1 hour')`,
      [THREAD],
    );
    assert.equal(await s.may("review"), "park limit-max-elapsed");
  });

  it("still counts them when the pull request is opened again after its details were deleted", async () => {
    const s = await setup();
    const { db } = testDb;
    await db.query("UPDATE loop_start SET started_at = now() - interval '301 days'");
    await db.query(
      `INSERT INTO work_log (thread_key, kind, started_at, ended_at)
       SELECT $1, 'run.fixer', now() - interval '300 days' + n * interval '1 day',
              now() - interval '300 days' + n * interval '1 day' + interval '1 hour'
       FROM generate_series(1, 13) AS n`,
      [THREAD],
    );
    await s.stores.optIns.close(THREAD);
    await db.query(
      `INSERT INTO thread (thread_key, repo, pr, closed_at)
       VALUES ($1, 'octo-org/widgets', 7, now() - interval '200 days')`,
      [THREAD],
    );
    const driver = {
      query: (text: string, values?: unknown[]) => db.query(text, values as SqlParam[]),
    };
    await runRetention(driver, retentionRules(DEFAULT_RETENTION_DAYS));
    const left = await db.query("SELECT kind FROM work_log");
    assert.deepEqual(left.rows, [{ kind: "sum" }]);
    await db.query("UPDATE thread SET closed_at = NULL");
    await s.stores.optIns.open(THREAD, new Date().toISOString());
    assert.equal(await s.may("review"), "park limit-max-elapsed");
  });

  it("gives no answer without an opt-in, or for a repository that is not configured", async () => {
    const s = await setup();
    await s.stores.optIns.close(THREAD);
    await assert.rejects(s.may("review"), /opt-in/u);
    const other = { threadKey: "octo-org/gadgets#7", headSha: s.head, step: "review" } as const;
    await assert.rejects(s.ask(other), /not configured/u);
  });
});
