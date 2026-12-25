import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { NewJob } from "../../../src/core/types.js";
import { repoKeyFor } from "../../../src/forge/types.js";
import type { PullRequest } from "../../../src/forge/types.js";
import { TERMINAL_NOTICE_EFFECT } from "../../../src/pipeline/handlers/common.js";
import { FINISHED_EFFECT, markFinished } from "../../../src/pipeline/handlers/finished.js";
import { MERGE_EFFECT, READY_EFFECT } from "../../../src/pipeline/handlers/mergeIo.js";
import { RECONCILE_EFFECT, RECONCILE_PER_RUN } from "../../../src/pipeline/handlers/reconcile.js";
import { createReconcileTask } from "../../../src/pipeline/reconcileTask.js";
import { createHarness } from "./harness.js";
import type { Harness, HarnessOptions, RunReport } from "./harness.js";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

function jobOf(h: Harness, pr: PullRequest): NewJob {
  const threadKey = repoKeyFor(pr.ref.repo, h.host.forgeId);
  return {
    kind: "reconcile.repo",
    threadKey,
    dedupeKey: `${threadKey}:reconcile.repo`,
    payload: {},
  };
}

/** An opted-in pull request whose event was lost, long enough ago to have settled. */
function scene(options: HarnessOptions = {}) {
  const h = createHarness(options);
  const pr = h.addOptedInPr();
  h.clock.advance(5 * MINUTE);
  const key = h.threadKey(pr.ref);
  return {
    ...{ h, pr, key },
    look: (): Promise<RunReport> => h.run(jobOf(h, pr)),
    /** The queued work of the pull request disappears without a trace. */
    lose: async (): Promise<void> => {
      await h.store.supersedeQueued(key, "test", ["pr.synchronize", "run.internal-review"]);
      h.clock.advance(HOUR);
    },
  };
}

const kinds = ({ queued }: RunReport): string[] => queued.map(({ kind }) => kind);
const events = (h: Harness, name: string) => h.log.events.filter((entry) => entry.name === name);

describe("reconcile.repo", () => {
  it("hands a pull request nobody works on to the router, once, by the key of an event", async () => {
    const { h, pr, key, look } = scene();
    assert.equal(await h.deps.threads.get(key), null, "Hail never saw it");
    const first = await look();
    assert.ok(await h.deps.threads.get(key), "known before anything is stored about it");
    const ordinary = h.jobFor("pr.synchronize", pr.ref);
    assert.deepEqual(
      first.queued.map((job) => [job.kind, job.dedupeKey]),
      [["pr.synchronize", ordinary.dedupeKey]],
    );
    assert.deepEqual(h.host.writes(), [], "nothing is posted");
    assert.deepEqual(h.metrics, ["hail_reconcile_total{result=planned}"]);
    assert.equal(events(h, "reconcile.planned").length, 1);

    assert.equal((await look()).job.outcome?.reason, "all-carried", "the queued job carries it");
    assert.equal(h.metrics.length, 1);
    await h.store.supersedeQueued(key, "test", ["pr.synchronize"]);
    assert.deepEqual(kinds(await h.run(ordinary)), ["run.internal-review"]);
  });

  it("asks the loop limits before the planned step, like any other event", async () => {
    const { h, pr, key, look } = scene();
    h.governor = () => ({ action: "stop", reason: "round-limit", detail: "No round is left." });
    const [planned] = (await look()).queued;
    assert.ok(planned);
    await h.store.supersedeQueued(key, "test", ["pr.synchronize"]);
    assert.deepEqual(kinds(await h.run(h.jobFor(planned.kind, pr.ref, planned.payload))), [
      "run.notice",
    ]);
  });

  it("posts one notice when the work is lost again at the same commit, and then leaves it", async () => {
    const { h, pr, key, look, lose } = scene();
    await look();
    await h.store.supersedeQueued(key, "test", ["pr.synchronize"]);
    await h.run(h.jobFor("pr.synchronize", pr.ref));
    await lose();
    const [notice, ...more] = (await look()).queued;
    assert.ok(notice);
    assert.deepEqual([notice.kind, more.length], ["run.notice", 0]);
    assert.equal(events(h, "reconcile.lost-again").length, 1);
    assert.equal(h.metrics.at(-1), "hail_reconcile_total{result=lost-again}");
    await h.store.supersedeQueued(key, "test", ["run.notice"]);
    await h.run(h.jobFor("run.notice", pr.ref, notice.payload));
    const posted = (await h.host.comments.list({ kind: "pr", ...pr.ref })).map(({ body }) => body);
    assert.equal(posted.length, 1);
    assert.match(posted[0] ?? "", /bot:retry/u);
    assert.match(posted[0] ?? "", /reconcile\.lost-again/u);

    await lose();
    assert.deepEqual((await look()).queued, [], "a person has the next move");

    const target = { kind: "pr" as const, ...pr.ref };
    const retry = h.host.addComment(target, { id: "u-mona", login: "mona" }, "bot:retry");
    await h.run(h.jobFor("comment", pr.ref, { commentId: retry.id }, retry.id));
    await lose();
    assert.deepEqual(kinds(await look()), ["pr.synchronize"], "a retry starts afresh");

    await lose();
    h.host.pushHead(pr.ref);
    h.clock.advance(5 * MINUTE);
    assert.deepEqual(kinds(await look()), ["pr.synchronize"], "and so does a new commit");
  });

  it("records the second loss in shadow mode and posts nothing", async () => {
    const { h, pr, key, look, lose } = scene();
    h.mode = "shadow";
    await look();
    await lose();
    const [notice] = (await look()).queued;
    assert.ok(notice);
    await h.store.supersedeQueued(key, "test", ["run.notice"]);
    await h.run(h.jobFor("run.notice", pr.ref, notice.payload));
    assert.deepEqual(h.host.writes(), []);
    await lose();
    assert.deepEqual((await look()).queued, []);
    h.mode = "live";
    assert.deepEqual(kinds(await look()), ["pr.synchronize"], "live, nobody was told");
  });

  it("a retried job repeats its own plan, and another one right after it does not call it lost", async () => {
    const { h, pr, key, look } = scene();
    const { job } = await look();
    const row = await h.effects.get(key, RECONCILE_EFFECT, pr.headSha);
    assert.equal(row?.detail?.["jobId"], job.id);
    await h.store.supersedeQueued(key, "test", ["pr.synchronize"]);
    h.clock.advance(MINUTE);
    assert.deepEqual((await look()).queued, [], "planned a minute ago: settling");

    const other = scene();
    const queued = await other.h.store.enqueue(jobOf(other.h, other.pr));
    const at = other.h.clock.now().toISOString();
    const mine = { at, jobId: queued.jobId };
    await other.h.effects.record(other.key, RECONCILE_EFFECT, other.pr.headSha, mine);
    other.h.clock.advance(HOUR);
    assert.deepEqual(kinds(await other.look()), ["pr.synchronize"], "it died before it ended");
  });

  it("leaves alone what is carried, on hold, finished or not opted in", async () => {
    const cases: Record<string, (s: ReturnType<typeof scene>) => Promise<unknown>> = {
      "a queued step": ({ h, pr }) => h.store.enqueue(h.jobFor("run.fixer", pr.ref)),
      "a queued event": ({ h, pr }) => h.store.enqueue(h.jobFor("comment", pr.ref)),
      "a running step": async ({ h, pr }) => {
        await h.store.enqueue(h.jobFor("run.fixer", pr.ref));
        await h.store.claim({ workerId: "host-b:1:g1", includeKinds: ["run.fixer"] });
      },
      "a wait": ({ h, pr, key }) =>
        h.waits.wait(key, pr.headSha, "external-pending", ["review"], later(h, HOUR), {
          onExpiry: "notice",
        }),
      "a wait that ran out a minute ago": ({ h, pr, key }) =>
        h.waits.wait(key, pr.headSha, "limit", ["command"], later(h, -MINUTE), {
          onExpiry: "notice",
        }),
      "a notice at this commit": ({ h, pr, key }) =>
        h.effects.record(key, TERMINAL_NOTICE_EFFECT, pr.headSha, {}),
      "a hold by command": ({ h, key }) =>
        h.holds.place(key, "comment:7", "held", { id: "u-mona", login: "mona" }),
      "a hold in the description": ({ h, pr }) => {
        h.host.editPr(pr.ref, { body: "bot:hold-merge until Monday" });
        h.clock.advance(5 * MINUTE);
        return Promise.resolve();
      },
      "a merge the code host still has to show": ({ h, pr, key }) =>
        h.effects.record(key, MERGE_EFFECT, pr.headSha, { mode: "direct", state: "merged" }),
      "a requested auto-merge": ({ h, pr, key }) =>
        h.effects.record(key, MERGE_EFFECT, pr.headSha, { mode: "auto-merge", state: "requested" }),
      "ready for a person": ({ h, pr, key }) => h.effects.record(key, READY_EFFECT, pr.headSha, {}),
      "a finished loop": ({ h, pr, key }) =>
        markFinished(
          h.deps,
          { host: h.deps.forges.get("main"), repo: pr.ref.repo },
          key,
          pr.headSha,
        ),
      "the label is gone": ({ h, pr }) => {
        h.host.editPr(pr.ref, { labels: [] });
        h.clock.advance(5 * MINUTE);
        return Promise.resolve();
      },
      closed: ({ h, pr }) => {
        h.host.editPr(pr.ref, { state: "closed" });
        h.clock.advance(5 * MINUTE);
        return Promise.resolve();
      },
    };
    for (const [name, prepare] of Object.entries(cases)) {
      const s = scene();
      await s.h.optIns.open(s.key, s.h.clock.now().toISOString());
      await prepare(s);
      const before = (await s.h.store.list({ states: ["queued"] })).length;
      const { queued, job } = await s.look();
      assert.equal(job.outcome?.reason, "all-carried", name);
      assert.equal(queued.length, before, name);
      assert.deepEqual(s.h.metrics, [], name);
    }
    // A control: the same scene with nothing prepared is planned.
    assert.deepEqual(kinds(await scene().look()), ["pr.synchronize"]);
  });

  it("sees a wait that becomes a job while it looks", async () => {
    const { h, pr, key, look } = scene();
    const list = h.waits.list.bind(h.waits);
    h.waits.list = async (threadKey) => {
      await h.store.enqueue(h.jobFor("run.merge", pr.ref));
      return list(threadKey);
    };
    assert.deepEqual(kinds(await look()), ["run.merge"], key);
    assert.deepEqual(h.metrics, []);
  });

  it("does not take a place in the merge queue or another commit's records for work", async () => {
    const queue = scene();
    const place = { mode: "queue", state: "requested" };
    await queue.h.effects.record(queue.key, MERGE_EFFECT, queue.pr.headSha, place);
    assert.equal(kinds(await queue.look()).length, 1);

    const moved = scene();
    for (const kind of [TERMINAL_NOTICE_EFFECT, FINISHED_EFFECT, MERGE_EFFECT]) {
      await moved.h.effects.record(moved.key, kind, moved.pr.headSha, { state: "merged" });
    }
    moved.h.host.pushHead(moved.pr.ref);
    moved.h.clock.advance(5 * MINUTE);
    assert.equal(kinds(await moved.look()).length, 1);
  });

  it("plans nothing for an author who is not allowed, or when consent cannot be read", async () => {
    const h = createHarness();
    const stranger = h.addOptedInPr({ author: "mallory" });
    h.clock.advance(5 * MINUTE);
    assert.deepEqual((await h.run(jobOf(h, stranger))).queued, []);

    const { h: broken, look } = scene();
    broken.host.fail("prs.get", "transient", { times: 9 });
    assert.deepEqual((await look()).queued, []);
    assert.deepEqual(broken.metrics, []);
  });

  it("lets a change settle, and passes over old pull requests it has never seen", async () => {
    const fresh = createHarness();
    const pr = fresh.addOptedInPr();
    assert.deepEqual((await fresh.run(jobOf(fresh, pr))).queued, []);

    const { h, key, look } = scene();
    h.clock.advance(25 * HOUR);
    assert.deepEqual((await look()).queued, [], "never seen, beyond the lookback");
    await h.optIns.open(key, h.clock.now().toISOString());
    assert.equal((await look()).queued.length, 1, "known, however old");
  });

  it("plans a bounded number in one run, the latest activity first, and says what it left", async () => {
    const h = createHarness();
    const all: PullRequest[] = [];
    for (let i = 0; i < RECONCILE_PER_RUN + 3; i += 1) {
      all.push(h.addOptedInPr());
      h.clock.advance(MINUTE);
    }
    h.clock.advance(5 * MINUTE);
    const [oldest] = all;
    assert.ok(oldest);
    const keys = all.map(({ ref }) => h.threadKey(ref));
    const planned = async (): Promise<string[]> =>
      (await h.run(jobOf(h, oldest))).queued.map(({ threadKey }) => threadKey).sort();
    assert.deepEqual(await planned(), keys.slice(3).sort());
    const [done] = events(h, "reconcile.done");
    assert.deepEqual([done?.fields["planned"], done?.fields["left"]], [RECONCILE_PER_RUN, 3]);
    assert.deepEqual(await planned(), [...keys].sort(), "the next run takes the rest");
  });

  it("does nothing for a repository it does not own or may not write to, and retries a failed listing", async () => {
    const denied = scene({
      overrides: { mayAct: () => Promise.resolve({ allowed: false as const }) },
    });
    denied.h.host.clearCalls();
    assert.equal((await denied.look()).job.outcome?.reason, "not-owned");
    assert.deepEqual(denied.h.host.calls, []);

    const off = scene();
    off.h.mode = "off";
    assert.equal((await off.look()).job.outcome?.reason, "writes-off");

    const { h, look } = scene();
    h.host.fail("prs.list", "transient", { times: 1 });
    assert.equal((await look()).job.state, "queued", "retried, nothing concluded");
  });

  it("the scheduled task leaves one queued job per repository, however often it runs", async () => {
    const h = createHarness();
    const repos = [
      { forgeId: "main", slug: "octo-org/widgets" },
      { forgeId: "second", slug: "octo-org/widgets" },
    ];
    const task = createReconcileTask({ repos, jobs: h.store, defaultForgeId: "main" });
    const ctx = { log: h.log, clock: h.clock, signal: new AbortController().signal };
    await task.run(ctx);
    await task.run(ctx);
    h.clock.advance(HOUR);
    await task.run(ctx);
    const jobs = await h.store.list({ states: ["queued"] });
    assert.deepEqual(
      jobs.map((job) => job.threadKey).sort(),
      repos.map((repo) => repoKeyFor(repo, "main")).sort(),
    );
  });
});

function later(h: Harness, ms: number): Date {
  return new Date(h.clock.now().getTime() + ms);
}
