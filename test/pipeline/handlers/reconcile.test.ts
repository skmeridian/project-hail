import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { NewBreaker, NewJob } from "../../../src/core/types.js";
import { repoKeyFor } from "../../../src/forge/types.js";
import { stopIdOf } from "../../../src/pipeline/consent/index.js";
import { noteOptedIn } from "../../../src/pipeline/handlers/offCommand.js";
import type { PrRef, PullRequest } from "../../../src/forge/types.js";
import { TERMINAL_NOTICE_EFFECT } from "../../../src/pipeline/handlers/common.js";
import type { HandlerDeps } from "../../../src/pipeline/handlers/deps.js";
import {
  FINISHED_EFFECT,
  RECONCILE_EFFECT,
  markFinished,
} from "../../../src/pipeline/handlers/finished.js";
import { MERGE_EFFECT, READY_EFFECT } from "../../../src/pipeline/handlers/mergeIo.js";
import { RECONCILE_PER_RUN } from "../../../src/pipeline/handlers/reconcile.js";
import { voidStops } from "../../../src/pipeline/handlers/startOver.js";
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
/** The lines about pull requests that were left alone: whose and why. */
const leftAlone = (h: Harness) =>
  events(h, "reconcile.skipped-pr").map(({ fields }) => [fields["thread_key"], fields["reason"]]);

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
    assert.match(posted[0] ?? "", /would now start this commit .* with the internal review,/u);
    assert.equal(await h.effects.has(key, TERMINAL_NOTICE_EFFECT, pr.headSha), false, "no stop");

    await lose();
    assert.deepEqual((await look()).queued, [], "told once");
    assert.deepEqual(leftAlone(h).at(-1), [key, "told"]);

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

  it("starts afresh where the pull request starts over at its commit, as at another base branch", async () => {
    const { h, pr, key, look, lose } = scene();
    await look();
    await lose();
    await voidStops(h.deps, key, pr.headSha, false);
    assert.deepEqual(kinds(await look()), ["pr.synchronize"], "a first plan, and no second loss");
    await lose();
    const forge = h.deps.forges.get("main");
    await markFinished(h.deps, { host: forge, repo: pr.ref.repo }, key, pr.headSha);
    assert.deepEqual((await look()).queued, []);
    await voidStops(h.deps, key, pr.headSha, false);
    assert.deepEqual(kinds(await look()), ["pr.synchronize"], "no longer finished");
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

  it("another run right after a plan does not call it lost", async () => {
    const { h, pr, key, look } = scene();
    const { job } = await look();
    const row = await h.effects.get(key, RECONCILE_EFFECT, pr.headSha);
    assert.equal(row?.detail?.["jobId"], job.id);
    await h.store.supersedeQueued(key, "test", ["pr.synchronize"]);
    h.clock.advance(MINUTE);
    assert.deepEqual((await look()).queued, [], "planned a minute ago: settling");
  });

  it("leaves alone what is carried, on hold, finished or not opted in", async () => {
    /** The reason in the log line, for those that are not simply at work. */
    const reasons: Record<string, string> = {
      "a notice at this commit": "stopped",
      "a hold by command": "held",
      "a hold in the description": "held",
      "a merge the code host still has to show": "finished",
      "a requested auto-merge": "finished",
      "ready for a person": "finished",
      "a finished loop": "finished",
      "the label is gone": "no-consent",
    };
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
      const reason = reasons[name];
      assert.deepEqual(
        leftAlone(s.h),
        reason === undefined ? [] : [[s.key, reason]],
        `${name}: one line with the reason, and none for work under way`,
      );
    }
    // A control: the same scene with nothing prepared is planned.
    assert.deepEqual(kinds(await scene().look()), ["pr.synchronize"]);
  });

  /** A step ran at the head and ended, and left no job, no wait and no notice. */
  async function endStep({ h, pr }: ReturnType<typeof scene>): Promise<void> {
    await h.store.enqueue(h.jobFor("run.merge", pr.ref, { headSha: pr.headSha }));
    const step = await h.store.claim({ workerId: "host-b:1:g1", includeKinds: ["run.merge"] });
    assert.ok(step);
    await h.store.finish(step.lease, { kind: "done", summary: "waits for somebody else" });
  }

  it("tells once, at the second look, that nothing follows a step that ran", async () => {
    const s = scene();
    const { h, pr, key, look, lose } = s;
    await h.run(h.jobFor("pr.opened", pr.ref));
    await h.store.supersedeQueued(key, "test", ["run.internal-review"]);
    await endStep(s);
    await lose();
    assert.deepEqual((await look()).queued, [], "it may be about to go on");
    assert.deepEqual(leftAlone(h).at(-1), [key, "handled"]);
    h.clock.advance(MINUTE);
    assert.deepEqual((await look()).queued, [], "a minute later is no second look");
    await lose();
    await endStep(s);
    assert.deepEqual((await look()).queued, [], "another step ran since the first look");
    assert.deepEqual(h.metrics, []);

    await lose();
    const [notice, ...more] = (await look()).queued;
    assert.ok(notice);
    assert.deepEqual([notice.kind, more.length], ["run.notice", 0]);
    assert.equal(h.metrics.at(-1), "hail_reconcile_total{result=idle}");
    assert.equal(events(h, "reconcile.idle").length, 1);
    await h.store.supersedeQueued(key, "test", ["run.notice"]);
    await h.run(h.jobFor("run.notice", pr.ref, notice.payload));
    const posted = (await h.host.comments.list({ kind: "pr", ...pr.ref })).map(({ body }) => body);
    assert.equal(posted.length, 1);
    assert.match(posted[0] ?? "", /bot:retry/u);
    assert.equal(await h.effects.has(key, TERMINAL_NOTICE_EFFECT, pr.headSha), false, "no stop");
    for (let run = 0; run < 3; run += 1) {
      await lose();
      if (run === 1) await endStep(s);
      assert.deepEqual((await look()).queued, [], "told once at a commit");
      assert.deepEqual(leftAlone(h).at(-1), [key, "handled"]);
    }

    h.host.pushHead(pr.ref);
    h.clock.advance(5 * MINUTE);
    assert.deepEqual(kinds(await look()), ["pr.synchronize"], "it says nothing of the next commit");
  });

  it("does not tell that nothing follows while a hold, a pause or missing consent explains it", async () => {
    const by = { id: "u-mona", login: "mona" };
    const cases: Record<string, (s: ReturnType<typeof scene>) => unknown> = {
      held: ({ h, key }) => h.holds.place(key, "comment:7", "held", by),
      "held:in the description": ({ h, pr }) =>
        h.host.editPr(pr.ref, { body: "bot:hold-merge until Monday" }),
      paused: ({ h, key }) =>
        h.deps.agentStep.breakers.open({
          ...{ scope: "thread", scopeId: key, threadKey: key, reason: "manual" },
          ...{ until: null, nextProbeAt: null, detail: {} },
        }),
      "no-consent": ({ h, pr }) => h.host.editPr(pr.ref, { labels: [] }),
    };
    for (const [name, prepare] of Object.entries(cases)) {
      const s = scene();
      await s.h.optIns.open(s.key, s.h.clock.now().toISOString());
      await endStep(s);
      await s.lose();
      await s.look();
      await prepare(s);
      s.h.clock.advance(HOUR);
      assert.deepEqual((await s.look()).queued, [], name);
      assert.deepEqual(leftAlone(s.h).at(-1), [s.key, name.split(":")[0]], name);
    }
  });

  it("a verdict at the commit counts as handled when the job rows are gone", async () => {
    const { h, pr, key, look } = scene();
    await h.optIns.open(key, h.clock.now().toISOString());
    await h.deps.agentStep.verdicts.record({
      ...{ threadKey: key, headSha: pr.headSha, source: "internal", verdict: "pass", cycle: 1 },
      detail: {},
    });
    assert.deepEqual((await look()).queued, []);
    assert.deepEqual(leftAlone(h), [[key, "handled"]]);
  });

  it("plans nothing when a job came and went while it looked, and does not count it as a plan", async () => {
    const { h, pr, look, lose } = scene();
    const list = h.waits.list.bind(h.waits);
    let reads = 0;
    h.waits.list = async (threadKey) => {
      // The second read is the last one before the job is stored.
      if ((reads += 1) !== 2) return list(threadKey);
      await h.store.enqueue(h.jobFor("comment", pr.ref));
      const job = await h.store.claim({ workerId: "host-b:1:g1", includeKinds: ["comment"] });
      assert.ok(job);
      await h.store.finish(job.lease, { kind: "done", summary: "nothing to do" });
      return list(threadKey);
    };
    assert.deepEqual((await look()).queued, []);
    assert.deepEqual(h.metrics, []);
    h.clock.advance(HOUR);
    assert.deepEqual(kinds(await look()), ["pr.synchronize"], "the first plan, not a second loss");
    await lose();
    assert.deepEqual(kinds(await look()), ["run.notice"]);
  });

  it("a fault on the way to the store leaves the job and its record there, or neither", async () => {
    for (const stored of [true, false]) {
      const { h, look, lose } = scene();
      const store = h.store.enqueueIfIdle.bind(h.store);
      h.store.enqueueIfIdle = async (...args) => {
        if (stored) await store(...args);
        throw new Error("the connection went away");
      };
      await look();
      h.store.enqueueIfIdle = store;
      await lose();
      const next = kinds(await look());
      assert.deepEqual(next, [stored ? "run.notice" : "pr.synchronize"], "never lost unplanned");
    }
  });

  it("leaves a pull request with more jobs than it can read, and says why", async () => {
    const { h, pr, key, look } = scene();
    for (let n = 0; n < 1_000; n += 1) {
      await h.store.enqueue(h.jobFor("comment", pr.ref, {}, String(n)));
    }
    await h.store.supersedeQueued(key, "test");
    assert.deepEqual((await look()).queued, []);
    assert.deepEqual(leftAlone(h), [[key, "too-many-jobs"]]);
  });

  it("passes over a pull request it cannot read, and still plans the others", async () => {
    const { h, pr, key, look } = scene();
    const other = h.addOptedInPr();
    h.clock.advance(5 * MINUTE);
    const active = h.holds.active.bind(h.holds);
    h.holds.active = (threadKey) =>
      threadKey === key ? Promise.reject(new Error("an invented fault")) : active(threadKey);
    const { queued } = await look();
    assert.deepEqual(
      queued.map(({ threadKey }) => threadKey),
      [h.threadKey(other.ref)],
    );
    assert.deepEqual(leftAlone(h), [[key, "unreadable"]], pr.headSha);
  });

  it("does not take consent that cannot be read for consent that was withdrawn", async () => {
    const { h, pr, key, look } = scene();
    const other = h.addOptedInPr();
    h.clock.advance(5 * MINUTE);
    const read = h.deps.readConsent.bind(h.deps);
    Object.assign(h.deps, {
      readConsent: async (ref: PrRef) => ({
        ...(await read(ref)),
        ...(ref.number === pr.ref.number
          ? { granted: false, reason: "unreadable", detail: "forbidden" }
          : {}),
      }),
    });
    const { queued } = await look();
    assert.deepEqual(
      queued.map(({ threadKey }) => threadKey),
      [h.threadKey(other.ref)],
    );
    assert.deepEqual(leftAlone(h), [[key, "unreadable"]]);
  });

  it("plans nothing while the repository, the pull request or everything is paused", async () => {
    const scopes = { global: "", repo: "octo-org/widgets", thread: null, runner: "alpha" };
    for (const [scope, id] of Object.entries(scopes)) {
      const { h, key, look } = scene();
      const detail = { reason: "manual", until: null, nextProbeAt: null, detail: {} };
      const pause = { scope, scopeId: id ?? key, threadKey: key, ...detail };
      await h.deps.agentStep.breakers.open(pause as NewBreaker);
      const planned = scope === "runner";
      assert.equal((await look()).queued.length, planned ? 1 : 0, scope);
      assert.deepEqual(leftAlone(h), planned ? [] : [[key, "paused"]]);
    }
  });

  it("does not undo a person's stop when a new commit is pushed", async () => {
    const say = async ({ h, pr }: ReturnType<typeof scene>, text: string): Promise<void> => {
      const { id } = h.host.addComment(
        { kind: "pr", ...pr.ref },
        { id: "u-mona", login: "mona" },
        text,
      );
      await h.run(h.jobFor("comment", pr.ref, { commentId: id }, id));
    };
    const stops: Record<string, (s: ReturnType<typeof scene>) => unknown> = {
      "no-consent: the label is taken off": ({ h, pr }) => h.host.editPr(pr.ref, { labels: [] }),
      "held: a hold by command": (s) => say(s, "bot:hold"),
      "no-consent: switched off by command": async (s) => {
        const { settings } = s.h;
        assert.ok(settings);
        s.h.settings = {
          ...settings,
          consent: { mode: "command", on: "bot:on", off: "bot:off" },
        };
        await say(s, "bot:on");
        assert.equal((await s.h.deps.readConsent(s.pr.ref)).granted, true);
        s.h.clock.advance(MINUTE);
        await say(s, "bot:off");
      },
    };
    for (const [name, stop] of Object.entries(stops)) {
      const s = scene();
      await s.h.run(s.h.jobFor("pr.opened", s.pr.ref));
      await stop(s);
      await s.lose();
      s.h.host.pushHead(s.pr.ref);
      s.h.clock.advance(5 * MINUTE);
      assert.deepEqual((await s.look()).queued, [], name);
      assert.deepEqual(leftAlone(s.h), [[s.key, name.split(":")[0]]], name);
    }
  });

  it("finds a hold in a comment whose event was lost too", async () => {
    const { h, pr, key, look } = scene();
    const target = { kind: "pr" as const, ...pr.ref };
    h.host.addComment(target, { id: "u-mona", login: "mona" }, "bot:hold");
    h.clock.advance(5 * MINUTE);
    assert.deepEqual((await look()).queued, []);
    assert.deepEqual(leftAlone(h), [[key, "held"]]);
  });

  it("sees a hold that is recorded right after the last read of the code host", async () => {
    const { h, key, look } = scene();
    const active = h.holds.active.bind(h.holds);
    let reads = 0;
    h.holds.active = async (thread) => {
      const before = await active(thread);
      reads += 1;
      // Twice in the first look, once in the second one, which ends with this read.
      const by = { id: "u-mona", login: "mona" };
      if (reads === 3) await h.holds.place(key, "comment:7", "held", by);
      return before;
    };
    assert.deepEqual((await look()).queued, []);
    assert.deepEqual([reads, leftAlone(h)], [4, [[key, "held"]]]);
  });

  it("sees a stop that a person makes while the list is worked through", async () => {
    const hold = scene();
    const consent = hold.h.deps.readConsent;
    let reads = 0;
    // A hold placed during the second read of consent, right before the plan, still counts.
    const watched: Pick<HandlerDeps, "readConsent"> = {
      readConsent: async (ref) => {
        reads += 1;
        const by = { id: "u-mona", login: "mona" };
        if (reads === 2) await hold.h.holds.place(hold.key, "comment:7", "held", by);
        return consent(ref);
      },
    };
    Object.assign(hold.h.deps, watched);
    assert.deepEqual((await hold.look()).queued, []);
    assert.deepEqual([reads, leftAlone(hold.h)], [2, [[hold.key, "held"]]]);

    const off = scene();
    const asked = off.h.deps.readConsent;
    let answers = 0;
    // The same for an `off`: consent had been read when it came.
    const stoppedLate: Pick<HandlerDeps, "readConsent"> = {
      readConsent: async (ref) => {
        const answer = await asked(ref);
        const by = { id: "u-mona", login: "mona" };
        if ((answers += 1) === 2) await off.h.holds.place(off.key, "stop:7", "off by command", by);
        return answer;
      },
    };
    Object.assign(off.h.deps, stoppedLate);
    assert.deepEqual((await off.look()).queued, []);
    assert.deepEqual([answers, leftAlone(off.h)], [2, [[off.key, "held"]]]);
    const row = await hold.h.effects.get(hold.key, RECONCILE_EFFECT, hold.pr.headSha);
    assert.equal(row, null, "a plan that was not made is no first loss");

    const pushed = scene();
    const granted = pushed.h.deps.readConsent;
    const later: Pick<HandlerDeps, "readConsent"> = {
      readConsent: async (ref) => {
        const answer = await granted(ref);
        pushed.h.host.pushHead(ref);
        return answer;
      },
    };
    Object.assign(pushed.h.deps, later);
    assert.deepEqual((await pushed.look()).queued, [], "its own event is on the way");
    assert.deepEqual(leftAlone(pushed.h), [[pushed.key, "settling"]]);
  });

  it("the router refuses what was stopped after it was planned", async () => {
    const stops: Record<string, (s: ReturnType<typeof scene>) => unknown> = {
      "the label": ({ h, pr }) => h.host.editPr(pr.ref, { labels: [] }),
      "a stop at this commit": ({ h, pr, key }) =>
        h.effects.record(key, TERMINAL_NOTICE_EFFECT, pr.headSha, {}),
    };
    for (const [name, stop] of Object.entries(stops)) {
      const s = scene();
      await s.h.optIns.open(s.key, s.h.clock.now().toISOString());
      await s.h.deps.threads.ensure(s.key, s.pr.ref.repo.slug, s.pr.ref.number);
      await s.h.deps.threads.setHead(s.key, s.pr.headSha, null);
      const [planned] = (await s.look()).queued;
      assert.ok(planned);
      await stop(s);
      await s.h.store.supersedeQueued(s.key, "test", ["pr.synchronize"]);
      const job = s.h.jobFor(planned.kind, s.pr.ref, planned.payload);
      assert.deepEqual((await s.h.run(job)).queued, [], name);
    }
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

  it("plans a bounded number in one run, the longest without activity first, and says what it left", async () => {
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
    assert.deepEqual(await planned(), keys.slice(0, RECONCILE_PER_RUN).sort());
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

describe("an off on record whose work was lost", () => {
  /** Stopped as by a worker that died after the record: the comment is gone too. */
  async function stopped(options: HarnessOptions = {}, by = "u-mona") {
    const s = scene(options);
    const { h, pr, key } = s;
    await h.run(h.jobFor("pr.opened", pr.ref));
    await h.store.supersedeQueued(key, "test");
    h.clock.advance(MINUTE);
    const saidAt = h.clock.now();
    await noteOptedIn(h.deps, key, "77", saidAt);
    await h.holds.place(
      key,
      stopIdOf("77", saidAt, true),
      "off by command",
      { id: by, login: "mona" },
      saidAt,
    );
    h.clock.advance(5 * MINUTE);
    const posted = async (): Promise<string[]> =>
      (await h.host.comments.list({ kind: "pr", ...pr.ref })).map(({ body }) => body);
    /** One look, and then the job it queued. */
    const round = async (): Promise<number> => {
      const { queued } = await s.look();
      for (const { kind, payload } of queued) {
        assert.equal(kind, "comment");
        await h.store.supersedeQueued(key, "test", ["comment"]);
        await h.run(h.jobFor("comment", pr.ref, payload, "77"));
      }
      return queued.length;
    };
    return { ...s, posted, round };
  }

  for (const [who, by] of [
    ["an account with an id", "u-mona"],
    ["an account the code host gave no id", ""],
  ] as const) {
    it(`is finished from the record, once, for ${who}`, async () => {
      const { h, key, posted, round } = await stopped({}, by);
      assert.notEqual(await h.optIns.get(key), null);
      assert.equal(await round(), 1);
      assert.equal(await h.optIns.get(key), null);
      const [answer, ...more] = await posted();
      assert.match(answer ?? "", /^Hail is off on this pull request, stopped by `mona`/u);
      assert.deepEqual(more, []);
      assert.deepEqual(h.metrics.slice(-1), ["hail_reconcile_total{result=off-resumed}"]);
      assert.equal(events(h, "reconcile.off-resumed").length, 1);
      h.clock.advance(HOUR);
      assert.equal(await round(), 0);
      assert.equal((await posted()).length, 1);
    });
  }

  it("tries an answer that cannot be posted again at later looks, until it is there", async () => {
    const { h, posted, round } = await stopped();
    h.host.fail("comments.post", "transient");
    for (let look = 0; look < 3; look += 1) {
      assert.equal(await round(), 1);
      h.clock.advance(HOUR);
    }
    h.host.clearFailures();
    // The first of these looks only reads that the last try did not arrive.
    for (const there of [0, 1]) {
      assert.equal(await round(), 1);
      assert.equal((await posted()).length, there);
      h.clock.advance(HOUR);
    }
    assert.equal(await round(), 0);
  });

  it("does not hold a pull request that was opted in again, when the event of that was lost", async () => {
    const { h, pr, key, look, round } = await stopped();
    assert.equal(await round(), 1);
    assert.equal(await h.optIns.get(key), null, "ended and answered");
    h.clock.advance(HOUR);
    const { labels } = await h.host.prs.get(pr.ref);
    h.host.editPr(pr.ref, { labels: [] });
    h.clock.advance(MINUTE);
    h.host.editPr(pr.ref, { labels }, { id: "u-mona", login: "mona" });
    h.clock.advance(HOUR);
    assert.equal((await h.deps.readConsent(pr.ref)).granted, true);
    assert.equal((await h.holds.active(key)).length, 1, "the old stop is still on record");
    assert.deepEqual(kinds(await look()), ["pr.synchronize"]);
  });

  it("ends without an answer when the opt-in was taken away as well, and takes no place again", async () => {
    const { h, pr, key, posted, round } = await stopped();
    h.host.editPr(pr.ref, { labels: [] });
    h.clock.advance(5 * MINUTE);
    assert.notEqual((await h.deps.readConsent(pr.ref)).reason, "opted-out");
    assert.equal(await round(), 1);
    assert.equal(await h.optIns.get(key), null);
    for (let look = 0; look < 3; look += 1) {
      h.clock.advance(HOUR);
      assert.equal(await round(), 0, `look ${String(look)}`);
    }
    assert.deepEqual(await posted(), []);
  });

  it("waits while a job of the pull request is on its way", async () => {
    const { h, pr, look } = await stopped();
    await h.store.enqueue(h.jobFor("comment", pr.ref, { commentId: "77" }, "77"));
    assert.equal((await look()).queued.length, 1, "that one alone");
    assert.equal(events(h, "reconcile.off-resumed").length, 0);
  });

  it("does not make up in live mode for an answer that shadow mode held back", async () => {
    const { h, pr, key } = scene();
    h.mode = "shadow";
    await h.run(h.jobFor("pr.opened", pr.ref));
    await h.store.supersedeQueued(key, "test");
    h.clock.advance(MINUTE);
    const target = { kind: "pr" as const, ...pr.ref };
    const { id } = h.host.addComment(target, { id: "u-mona", login: "mona" }, "bot:off");
    await h.run(h.jobFor("comment", pr.ref, { commentId: id }, id));
    h.clock.advance(HOUR);
    h.mode = "live";
    assert.deepEqual((await h.run(jobOf(h, pr))).queued, []);
    assert.deepEqual(h.host.writes(), []);
  });

  it("leaves a closed pull request alone", async () => {
    const { h, pr, posted, round } = await stopped();
    h.host.editPr(pr.ref, { state: "closed" });
    h.clock.advance(5 * MINUTE);
    assert.equal(await round(), 0);
    assert.deepEqual(await posted(), []);
  });
});
