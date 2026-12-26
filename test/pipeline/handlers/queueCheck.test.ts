import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { COMMAND_EFFECT_KIND, commandEffectKey } from "../../../src/forge/types.js";
import type { PullRequest } from "../../../src/forge/types.js";
import { THREAD_SETTLED_EFFECT } from "../../../src/pipeline/handlers/threadRecord.js";
import { finishedAt } from "../../../src/pipeline/handlers/finished.js";
import { QUEUE_POLL_MS, RECHECK_MS, followQueue } from "../../../src/pipeline/handlers/mergeRun.js";
import { COMMENT_LOOK_MS } from "../../../src/pipeline/handlers/newComments.js";
import { REVIEW_CHECK_EFFECT } from "../../../src/pipeline/handlers/reviewCheck.js";
import { answerStops } from "../../../src/pipeline/handlers/stops.js";
import { NO_HOST_RULES } from "../../../src/pipeline/gate/index.js";
import { ON_MAIN } from "../../fakes/reviewedBase.js";
import { BOB } from "./harness.js";
import type { RunReport } from "./harness.js";
import { createStageHarness } from "./stageHarness.js";
import type { StageHarness } from "./stageHarness.js";

const NAME = "hail/review";
/** The commit the queue built for the pull request, and the one it built after a change. */
const BUILT = "b".repeat(40);
const REBUILT = "c".repeat(40);
/** The commit the queue built for the pull request ahead. */
const BUILT_AHEAD = "8".repeat(40);

interface Scene {
  readonly h: StageHarness;
  readonly pr: PullRequest;
  verdict(verdict: "pass" | "changes"): Promise<void>;
  /** Runs the job that follows the entry. */
  look(): Promise<RunReport>;
  /** Hail's own check on another pull request's head, or on `sha`, as its own job publishes it. */
  own(pr: PullRequest, state: "success" | "failure" | "pending", sha?: string): Promise<void>;
  /** What stands at the queue's commits, as `state@commit`, in the order it was published. */
  atQueue(): string[];
}

/** A reviewed pull request that Hail, or somebody else, has put into the merge queue. */
async function queued(
  options: { readonly reviewCheck?: string; readonly by?: "hail" | "bob" } = { reviewCheck: NAME },
  ahead?: (h: StageHarness) => void,
): Promise<Scene> {
  const { by = "hail", ...settings } = options;
  const h = createStageHarness({ stages: { internal: "required", external: "off" }, settings });
  h.gateConfig = { ...h.gateConfig, internalReview: "required", allowUnreviewed: false };
  h.mergeConfig = { ...h.mergeConfig, mode: "queue" };
  // A request for changes counts from an account that can write.
  h.permissions.setPermission("u-bob", "write");
  const pr = h.addOptedInPr();
  const { repo } = pr.ref;
  h.host.enableMergeQueue(repo, pr.baseBranch);
  ahead?.(h);
  const key = h.threadKey(pr.ref);
  let cycle = 0;
  const verdict = (said: "pass" | "changes"): Promise<void> =>
    h.verdicts.record({
      ...{ threadKey: key, headSha: pr.headSha, source: "internal", verdict: said },
      ...{ cycle: (cycle += 1), detail: ON_MAIN },
    });
  const run = async (execute: boolean): Promise<RunReport> => {
    // The harness claims the oldest job of the kind: set aside what the last run queued for it.
    await h.store.supersedeQueued(key, "test", ["run.merge", "run.notice"]);
    const payload = { headSha: pr.headSha, ...(execute ? { execute } : {}) };
    return h.run(h.jobFor("run.merge", pr.ref, payload, execute ? "execute" : "gate"));
  };
  await verdict("pass");
  await run(false);
  if (by === "bob") {
    h.host.setQueueState(pr.ref, "awaiting_checks");
    h.host.editQueueEntry(pr.ref, { id: "entry-of-bob", enqueuedBy: BOB });
  }
  await run(true);
  h.clock.advance(RECHECK_MS);
  return {
    ...{ h, pr, verdict },
    look: () => run(true),
    own: async (other, state, sha = other.headSha) =>
      h.host.checks.publishOwn?.(repo, { name: NAME, sha, state, summary: "own" }),
    atQueue: () =>
      h.host
        .callsTo("checks.publishOwn")
        .map(({ args }) => args[1] as { state: string; sha: string })
        .filter(({ sha }) => sha === BUILT || sha === REBUILT)
        .map(({ state, sha }) => `${state}@${sha === BUILT ? "built" : "rebuilt"}`),
  };
}

/** Pull request 8 is in the queue already. */
function eight(h: StageHarness): PullRequest {
  const pr = h.addOptedInPr({ number: 8 });
  h.host.setQueueState(pr.ref, "awaiting_checks");
  h.host.setQueueCommit(pr.ref, BUILT_AHEAD);
  return pr;
}

/** How long the job waits that looks at the entry next. */
function nextLook(s: Scene, { queued: jobs }: RunReport): number {
  const [next] = jobs.filter(({ kind }) => kind === "run.merge");
  assert.ok(next !== undefined, "the entry is followed");
  return next.availableAt.getTime() - s.h.clock.now().getTime();
}

/** Lets `change` happen in the next look: after the queue was read, and before everything is read again. */
function between(s: Scene, change: () => unknown): () => boolean {
  const { host } = s.h;
  const { prs } = host;
  const get = prs.get.bind(prs);
  const reads = host.callsTo("mergeQueue.line").length;
  let done = false;
  prs.get = async (...args) => {
    if (!done && host.callsTo("mergeQueue.line").length > reads) {
      done = true;
      await change();
    }
    return get(...args);
  };
  return () => done;
}

const MONA = { login: "mona", id: "u-mona" };
/** A comment whose event did not arrive. */
const says = ({ h, pr }: Scene, body: string, by: { login: string; id: string } = MONA) =>
  h.host.addComment({ kind: "pr", ...pr.ref }, by, body);
/** Puts the comments on record as handled, as their jobs do, which are gone then. */
async function handled({ h, pr }: Scene): Promise<void> {
  await h.store.supersedeQueued(h.threadKey(pr.ref), "test", ["comment"]);
  for (const { id } of h.host.peekComments({ kind: "pr", ...pr.ref })) {
    await h.effects.record(h.threadKey(pr.ref), COMMAND_EFFECT_KIND, commandEffectKey(id), {});
  }
}

/** What gets in the way of a queued merge, and what lifts it. */
const BLOCKS: Readonly<
  Record<
    string,
    {
      stop: (s: Scene) => unknown;
      lift: (s: Scene) => unknown;
      words: RegExp;
      /** The reason of the one notice about it. Null: an operator's stop is not told on every pull request. */
      told: string | null;
    }
  >
> = {
  hold: {
    stop: ({ h, pr }) => {
      const by = { login: "mona", id: "u-mona" };
      return h.holds.place(h.threadKey(pr.ref), "comment:1", "held", by, h.clock.now());
    },
    lift: ({ h, pr }) =>
      h.holds.lift(h.threadKey(pr.ref), "comment:1", { login: "mona", id: "u-mona" }),
    words: /A merge hold is in force\. Lift the hold\.$/u,
    told: "hold",
  },
  "human-review": {
    stop: ({ h, pr }) => h.host.addReview(pr.ref, { state: "changes_requested", author: BOB }),
    lift: ({ h, pr }) => h.host.addReview(pr.ref, { state: "approved", author: BOB }),
    words:
      /A person requested changes\. That person has to approve, or somebody who may lift a hold has to clear the request\.$/u,
    told: "queue-changes-requested",
  },
  "threads-resolved": {
    stop: ({ h, pr }) => h.host.addThread(pr.ref),
    lift: async ({ h, pr }) => {
      const [thread] = h.host.peekThreads(pr.ref);
      assert.ok(thread !== undefined);
      await h.host.threads.reply(pr.ref, thread.id, "Declined: as designed. Spec: README.md");
      const reply = h.host.peekThreads(pr.ref)[0]?.replies.at(-1);
      await h.host.threads.setResolved?.(pr.ref, thread.id, true);
      // A reply in Hail's form counts only with the host's own record of it.
      await h.effects.record(
        h.threadKey(pr.ref),
        THREAD_SETTLED_EFFECT,
        `${thread.id}:${reply?.id ?? ""}`,
        { head: pr.headSha },
      );
    },
    words: /A review thread is open, or was resolved without an answer\. Answer and resolve it\.$/u,
    told: "queue-check-pending",
  },
  "kill-switch": {
    stop: ({ h }) => (h.world.killSwitch = true),
    lift: ({ h }) => (h.world.killSwitch = false),
    words: /An operator stopped all merging\. It goes on when an operator allows merging again\.$/u,
    told: null,
  },
  off: {
    stop: (s) => says(s, "bot:off"),
    lift: async (s) => {
      const { h, pr } = s;
      await handled(s);
      // An `on` in the same second would not answer it.
      h.clock.advance(1_000);
      return answerStops(h.stage, h.threadKey(pr.ref), h.clock.now(), MONA);
    },
    words:
      /A person switched Hail off for this pull request with a comment\. Opt the pull request in again\.$/u,
    told: null,
  },
};
const unlabel = ({ h, pr }: Scene): unknown => h.host.editPr(pr.ref, { labels: [] });
/** The notices of one run. */
const notices = ({ queued: jobs }: RunReport) => jobs.filter(({ kind }) => kind === "run.notice");
const takenBack = ({ h }: Scene): string[] =>
  h.metrics.filter((line) => line.startsWith("hail_queue_checks_taken_back_total"));

/** An entry somebody else made, with Hail's success on the queue's commit. */
async function succeeded(by: "bob" | "hail" = "bob"): Promise<Scene> {
  const s = await queued({ reviewCheck: NAME, by });
  s.h.host.setQueueCommit(s.pr.ref, BUILT);
  await s.look();
  assert.deepEqual(s.atQueue(), ["success@built"]);
  return s;
}

describe("Hail's own check on the commit of a merge queue", () => {
  it("is published once the queue has built it, and looked for every minute until then", async () => {
    const s = await queued();
    assert.equal(nextLook(s, await s.look()), RECHECK_MS);
    assert.deepEqual(s.atQueue(), []);
    s.h.host.setQueueCommit(s.pr.ref, BUILT);
    assert.equal(nextLook(s, await s.look()), QUEUE_POLL_MS);
    assert.deepEqual(s.atQueue(), ["success@built"]);
    const [check] = s.h.host.callsTo("checks.publishOwn").slice(-1);
    const { summary } = check?.args[1] as { summary: string };
    const { ref, headSha } = s.pr;
    assert.equal(
      summary,
      `The required reviews passed for pull request #${String(ref.number)} at commit ${headSha.slice(0, 7)}. The commit of the queue itself was not reviewed.`,
    );
    // Once is enough, and a new commit of the queue is decided anew.
    await s.look();
    s.h.host.setQueueCommit(s.pr.ref, REBUILT);
    await s.look();
    assert.deepEqual(s.atQueue(), ["success@built", "success@rebuilt"]);
  });

  it("is published for an entry that somebody else made", async () => {
    const s = await queued({ reviewCheck: NAME, by: "bob" });
    s.h.host.setQueueCommit(s.pr.ref, BUILT);
    assert.equal(nextLook(s, await s.look()), QUEUE_POLL_MS);
    assert.deepEqual(s.atQueue(), ["success@built"]);
  });

  it("waits for Hail's own success on every pull request ahead, and goes when one loses it", async () => {
    let other: PullRequest | undefined;
    const s = await queued(undefined, (h) => (other = eight(h)));
    assert.ok(other !== undefined);
    s.h.host.setQueueCommit(s.pr.ref, BUILT);
    // Hail does nothing on it, its reviews are not finished, or they ask for changes.
    assert.equal(nextLook(s, await s.look()), RECHECK_MS);
    for (const state of ["pending", "failure"] as const) {
      await s.own(other, state);
      await s.look();
    }
    // Somebody else's result under the same name does not count.
    s.h.host.setCheck(other.ref.repo, other.headSha, {
      ...{ name: NAME, headSha: other.headSha, sourceId: "someone-else" },
      ...{ status: "completed", conclusion: "success" },
    });
    await s.look();
    assert.deepEqual(s.atQueue(), []);
    await s.own(other, "success", BUILT_AHEAD);
    await s.own(other, "success");
    await s.look();
    assert.deepEqual(s.atQueue(), ["success@built"]);
    await s.own(other, "failure");
    assert.equal(nextLook(s, await s.look()), RECHECK_MS);
    assert.deepEqual(s.atQueue(), ["success@built", "pending@built"]);
  });

  it("waits for Hail's success on the queue's commit of every one ahead, and goes when that goes back", async () => {
    let other: PullRequest | undefined;
    const s = await queued(undefined, (h) => (other = eight(h)));
    assert.ok(other !== undefined);
    s.h.host.setQueueCommit(s.pr.ref, BUILT);
    await s.own(other, "success");
    // Its reviews passed, but something is in its way, so its own commit has no success.
    assert.equal(nextLook(s, await s.look()), RECHECK_MS);
    await s.own(other, "pending", BUILT_AHEAD);
    await s.look();
    assert.deepEqual(s.atQueue(), []);
    await s.own(other, "success", BUILT_AHEAD);
    await s.look();
    assert.deepEqual(s.atQueue(), ["success@built"]);
    // A person's hold takes it back there, and the commit behind it holds the same changes.
    await s.own(other, "pending", BUILT_AHEAD);
    await s.look();
    assert.deepEqual(s.atQueue(), ["success@built", "pending@built"]);
  });

  it("goes at once behind an entry that lost its success, whose own look stays planned", async () => {
    const s = await succeeded();
    const { h } = s;
    const nine = h.addOptedInPr({ number: 9 });
    h.host.setQueueState(nine.ref, "awaiting_checks");
    h.host.setQueueCommit(nine.ref, REBUILT);
    await s.own(nine, "success", REBUILT);
    const key = h.threadKey(nine.ref);
    await h.store.enqueue(followQueue(h.stage, key, nine.headSha, QUEUE_POLL_MS));
    const looks = async () =>
      (await h.store.list({ threadKey: key, states: ["queued"], kinds: ["run.merge"] }))
        .map(({ availableAt }) => Math.max(0, availableAt.getTime() - h.clock.now().getTime()))
        .sort((a, b) => a - b);
    await s.look();
    assert.deepEqual(await looks(), [QUEUE_POLL_MS], "nothing was taken back");
    await BLOCKS["hold"]?.stop(s);
    await s.look();
    assert.equal(s.atQueue().at(-1), "pending@built");
    const woken = [0, QUEUE_POLL_MS];
    assert.deepEqual(await looks(), woken);
    const again = async (): Promise<number[]> => {
      await h.store.supersedeQueued(key, "test");
      await h.store.enqueue(followQueue(h.stage, key, nine.headSha, QUEUE_POLL_MS));
      await s.look();
      return looks();
    };
    // The worker died before it stored that job, or the look behind was running: the next look here asks again.
    assert.deepEqual(await again(), woken);
    // Once the success behind is gone, nobody is woken for it.
    await s.own(nine, "pending", REBUILT);
    assert.deepEqual(await again(), [QUEUE_POLL_MS]);
  });

  it("goes back without the opt-in too when one ahead lost its success, and only then", async () => {
    let other: PullRequest | undefined;
    const s = await queued(undefined, (h) => (other = eight(h)));
    assert.ok(other !== undefined);
    s.h.host.setQueueCommit(s.pr.ref, BUILT);
    await s.own(other, "success");
    await s.own(other, "success", BUILT_AHEAD);
    await s.look();
    unlabel(s);
    await s.h.run(s.h.jobFor("run.review-check", s.pr.ref, {}, "check-1"));
    assert.deepEqual(s.atQueue(), ["success@built"]);
    await s.own(other, "pending", BUILT_AHEAD);
    await s.h.run(s.h.jobFor("run.review-check", s.pr.ref, {}, "check-2"));
    assert.deepEqual(s.atQueue(), ["success@built", "pending@built"]);
    assert.equal(takenBack(s).length, 1);
    // Nothing new without consent, also when the one ahead has its success again.
    await s.own(other, "success", BUILT_AHEAD);
    await s.h.run(s.h.jobFor("run.review-check", s.pr.ref, {}, "check-3"));
    assert.deepEqual(s.atQueue(), ["success@built", "pending@built"]);
  });

  it("is looked for when a person queues the pull request after the gate stopped with a notice", async () => {
    const h = createStageHarness({
      stages: { internal: "required", external: "off" },
      settings: { reviewCheck: NAME },
    });
    h.gateConfig = { ...h.gateConfig, internalReview: "required", allowUnreviewed: false };
    h.mergeConfig = { ...h.mergeConfig, mode: "queue" };
    const pr = h.addOptedInPr();
    const key = h.threadKey(pr.ref);
    h.host.enableMergeQueue(pr.ref.repo, pr.baseBranch);
    await h.verdicts.record({
      ...{ threadKey: key, headSha: pr.headSha, source: "internal", verdict: "pass" },
      ...{ cycle: 1, detail: ON_MAIN },
    });
    h.world.secrets = "blocked";
    const stop = await h.run(h.jobFor("run.merge", pr.ref, { headSha: pr.headSha }, "gate"));
    const [notice, ...rest] = stop.queued;
    assert.ok(notice?.kind === "run.notice", JSON.stringify(stop.queued));
    assert.deepEqual(rest, []);
    await h.store.supersedeQueued(key, "test");
    const told = { kind: notice.kind, threadKey: key, dedupeKey: "told", payload: notice.payload };
    await h.run(told);
    const event = async (id: string) => {
      const { queued: jobs } = await h.run(h.jobFor("pr.edited", pr.ref, {}, id));
      return jobs.filter(({ kind }) => kind === "run.merge");
    };
    assert.deepEqual(await event("before"), [], "the stop carries the thread");
    h.host.setQueueState(pr.ref, "awaiting_checks");
    h.host.editQueueEntry(pr.ref, { id: "entry-of-bob", enqueuedBy: BOB });
    h.host.setQueueCommit(pr.ref, BUILT);
    const [look, ...more] = await event("merge-queue");
    assert.ok(look !== undefined, "the entry is looked at");
    assert.deepEqual([look.payload["execute"], more], [true, []]);
    assert.equal((await event("again")).length, 1, "one look is enough");
    await h.store.supersedeQueued(key, "test", ["run.merge"]);
    const { kind, payload } = look;
    const done = await h.run({ kind, threadKey: key, dedupeKey: "look", payload });
    const shown = h.host.callsTo("checks.publishOwn").map(({ args }) => args[1]);
    assert.ok(
      shown.some((check) => {
        const { sha, state } = check as { sha: string; state: string };
        return sha === BUILT && state === "success";
      }),
    );
    assert.equal(done.queued.filter((job) => job.kind === "run.merge").length, 1, "followed on");
  });

  it("is looked at now when the pull request is pointed at another base branch", async () => {
    const s = await succeeded();
    const event = (id: string) => s.h.run(s.h.jobFor("pr.edited", s.pr.ref, {}, id));
    const due = ({ queued: jobs }: RunReport) =>
      jobs.filter(
        ({ payload, availableAt }) =>
          payload["execute"] === true && availableAt.getTime() <= s.h.clock.now().getTime(),
      );
    assert.deepEqual(due(await event("same-base")), []);
    s.h.host.editPr(s.pr.ref, { baseBranch: "release" });
    s.h.host.setFiles(s.pr.ref, [], { diff: "+something else" });
    assert.equal(due(await event("other-base")).length, 1);
    await s.look();
    assert.deepEqual(s.atQueue(), ["success@built", "pending@built"]);
  });

  it("is still followed when it goes back for a pull request with somebody else's auto-merge", async () => {
    for (const unread of [false, true]) {
      const s = await succeeded();
      const { h, pr } = s;
      h.mergeConfig = { ...h.mergeConfig, mode: "auto-merge" };
      h.host.editPr(pr.ref, { autoMerge: true });
      const { facts } = h.stage;
      const killSwitch = () => Promise.resolve(false);
      const reads = h.host.callsTo("mergeQueue.line").length;
      // An operator stops all merging after the plan was made, and before the check is looked at.
      const late = () => {
        if (h.host.callsTo("mergeQueue.line").length === reads) return killSwitch();
        return unread ? Promise.reject(new Error("no answer")) : Promise.resolve(true);
      };
      Object.assign(facts, { killSwitch: late });
      const report = await s.look();
      assert.equal(report.job.outcome?.reason, unread ? "already-armed" : "queue-check-pending");
      assert.deepEqual(s.atQueue(), ["success@built", "pending@built"]);
      assert.equal(nextLook(s, report), RECHECK_MS);
      const at = { host: h.deps.forges.get("main"), repo: pr.ref.repo };
      assert.equal(await finishedAt(h.deps, at, h.threadKey(pr.ref), pr.headSha), false);
      // It ends, and the same commit gets its success again.
      Object.assign(facts, { killSwitch });
      await s.look();
      assert.equal(s.atQueue().at(-1), "success@built");
    }
  });

  it("is no success while the list of the queue is cut off", async () => {
    const s = await queued();
    s.h.host.setQueueCommit(s.pr.ref, BUILT);
    s.h.host.cutQueueList(s.pr.ref.repo);
    assert.equal(nextLook(s, await s.look()), RECHECK_MS);
    assert.deepEqual(s.atQueue(), []);
    assert.ok(s.h.events().includes("checks.queue-incomplete"));
    s.h.host.cutQueueList(s.pr.ref.repo, false);
    await s.look();
    assert.deepEqual(s.atQueue(), ["success@built"]);
  });

  it("is not published when anything changed between the first read and the write", async () => {
    const changes: Readonly<Record<string, (s: Scene) => unknown>> = {
      "the queue built another commit": (s) => s.h.host.setQueueCommit(s.pr.ref, REBUILT),
      "the list is cut off now": (s) => s.h.host.cutQueueList(s.pr.ref.repo),
      "the review asks for changes": (s) => s.verdict("changes"),
      "the head moved": (s) => s.h.host.pushHead(s.pr.ref),
    };
    for (const [name, change] of Object.entries(changes)) {
      const s = await queued();
      s.h.host.setQueueCommit(s.pr.ref, BUILT);
      const happened = between(s, () => change(s));
      await s.look();
      assert.ok(happened(), name);
      assert.deepEqual(s.atQueue(), [], name);
    }
  });

  describe("a success that waits behind other writes", () => {
    /** A look whose write has to wait; `change` happens meanwhile. */
    const waited = async (s: Scene, change: () => unknown): Promise<RunReport> => {
      let happened = false;
      s.h.host.setQueueCommit(s.pr.ref, BUILT);
      s.h.host.whileWaiting("checks.publishOwn", async () => {
        happened = true;
        await change();
      });
      const report = await s.look();
      assert.ok(happened, "the write had to wait");
      return report;
    };

    for (const [name, { stop }] of Object.entries(BLOCKS)) {
      it(`is not sent when this comes meanwhile: ${name}`, async () => {
        const s = await queued();
        await waited(s, () => stop(s));
        assert.deepEqual(s.atQueue(), []);
      });
    }

    it("is not sent when the reviews, the opt-in or the queue's commit changed meanwhile", async () => {
      const changes: readonly ((s: Scene) => unknown)[] = [
        (s) => s.verdict("changes"),
        unlabel,
        (s) => s.h.host.setQueueCommit(s.pr.ref, REBUILT),
      ];
      for (const change of changes) {
        const s = await queued();
        await waited(s, () => change(s));
        assert.deepEqual(s.atQueue(), []);
      }
    });

    it("is not sent when one ahead loses its success meanwhile", async () => {
      let first: PullRequest | undefined;
      const s = await queued({ reviewCheck: NAME }, (h) => (first = eight(h)));
      const ahead = first;
      assert.ok(ahead !== undefined);
      await s.own(ahead, "success");
      await s.own(ahead, "success", BUILT_AHEAD);
      await waited(s, () => s.own(ahead, "pending", BUILT_AHEAD));
      assert.deepEqual(s.atQueue(), []);
    });

    it("waits a few seconds for a command that comes meanwhile", async () => {
      const s = await queued();
      const report = await waited(s, () => says(s, "bot:retry"));
      assert.deepEqual([nextLook(s, report), s.atQueue()], [COMMENT_LOOK_MS, []]);
    });

    it("is no refusal of the check when the last look may not read, and goes out at the next look", async () => {
      const s = await queued();
      const report = await waited(s, () =>
        s.h.host.fail("comments.list", "forbidden", { times: 1 }),
      );
      assert.deepEqual([notices(report), s.atQueue()], [[], []]);
      await s.look();
      assert.deepEqual(s.atQueue(), ["success@built"]);
    });
  });

  it("is taken back at the same commit when the reviews no longer pass", async () => {
    const s = await queued();
    s.h.host.setQueueCommit(s.pr.ref, BUILT);
    await s.look();
    await s.verdict("changes");
    await s.look();
    assert.deepEqual(s.atQueue(), ["success@built", "failure@built"]);
  });

  for (const [reason, { stop, lift, words, told: expected }] of Object.entries(BLOCKS)) {
    it(`${reason}: goes back to pending, is told once, and comes again on the same commit`, async () => {
      const s = await succeeded();
      const before = s.h.host.writes().length;
      await stop(s);
      const first = await s.look();
      assert.deepEqual(s.atQueue(), ["success@built", "pending@built"]);
      const [check, ...others] = s.h.host.writes().slice(before);
      assert.deepEqual([check?.op, others.length], ["checks.publishOwn", 0], "the only write");
      const { summary } = check?.args[1] as { summary: string };
      assert.match(summary, /^Not ready to merge now: pull request #\d+ at commit .{7}\. /u);
      assert.match(summary, words);
      assert.deepEqual(takenBack(s), [`hail_queue_checks_taken_back_total{reason=${reason}}`]);
      const [told, ...more] = notices(first);
      assert.deepEqual([told?.payload["reason"] ?? null, more.length], [expected, 0]);
      if (told !== undefined) {
        const { kind, threadKey, dedupeKey, payload } = told;
        await s.h.store.supersedeQueued(threadKey, "test", ["run.notice"]);
        await s.h.run({ kind, threadKey, dedupeKey, payload });
        assert.equal(s.h.host.peekComments({ kind: "pr", ...s.pr.ref }).length, 1);
      }
      // The entry is followed all the time, nothing is written twice, and nobody is told again.
      const again = await s.look();
      assert.equal(nextLook(s, again), RECHECK_MS);
      assert.deepEqual([s.atQueue().length, notices(again).length], [2, 0]);
      await lift(s);
      assert.equal(nextLook(s, await s.look()), QUEUE_POLL_MS);
      assert.deepEqual(s.atQueue(), ["success@built", "pending@built", "success@built"]);
    });

    it(`${reason}: takes it back without the label too, and says nothing on the pull request`, async () => {
      for (const labelFirst of [true, false]) {
        const s = await succeeded();
        if (labelFirst) {
          await unlabel(s);
          assert.equal(nextLook(s, await s.look()), QUEUE_POLL_MS);
          assert.deepEqual(s.atQueue(), ["success@built"]);
          await stop(s);
        } else {
          await stop(s);
          await unlabel(s);
        }
        const { queued: jobs } = await s.look();
        assert.deepEqual(s.atQueue(), ["success@built", "pending@built"]);
        assert.deepEqual(jobs, [], "nothing is told, and nothing is left to do");
        assert.equal(takenBack(s).length, 1);
        await lift(s);
        await s.look();
        assert.equal(s.atQueue().length, 2, "no new success without the label");
      }
    });

    it(`${reason}: keeps it from being published, also between the reads`, async () => {
      for (const late of [false, true]) {
        const s = await queued({ reviewCheck: NAME, by: "bob" });
        s.h.host.setQueueCommit(s.pr.ref, BUILT);
        const happened = late ? between(s, () => stop(s)) : null;
        if (!late) await stop(s);
        await s.look();
        assert.equal(happened?.() ?? true, true);
        assert.deepEqual(s.atQueue(), [], late ? "between the reads" : "before");
      }
    });
  }

  it("goes back for a hold in a comment that no job handled, with and without the label", async () => {
    for (const labelled of [true, false]) {
      const s = await succeeded();
      if (!labelled) await unlabel(s);
      const { id } = says(s, "bot:hold");
      const report = await s.look();
      assert.deepEqual(s.atQueue(), ["success@built", "pending@built"]);
      assert.deepEqual(
        notices(report).map(({ payload }) => payload["reason"]),
        labelled ? ["hold"] : [],
      );
      // It is on record now, so that only lifting it helps.
      await handled(s);
      await s.look();
      assert.equal(s.atQueue().length, 2);
      await s.h.holds.lift(s.h.threadKey(s.pr.ref), `comment:${id}`, MONA);
      await s.look();
      assert.equal(s.atQueue().length, labelled ? 3 : 2);
    }
  });

  it("does not go back for the words of somebody who may not give the command", async () => {
    for (const labelled of [true, false]) {
      const s = await succeeded();
      if (!labelled) await unlabel(s);
      const eve = { login: "eve", id: "u-eve" };
      says(s, "bot:off", eve);
      says(s, "bot:hold", eve);
      says(s, "I would not use bot:off here.");
      assert.equal(nextLook(s, await s.look()), QUEUE_POLL_MS);
      assert.deepEqual(s.atQueue(), ["success@built"]);
    }
  });

  it("goes back for consent that a command took away, but not for one that was never given", async () => {
    for (const reason of ["opted-out", "not-opted-in"] as const) {
      const s = await succeeded();
      const { readConsent } = s.h.stage;
      Object.assign(s.h.stage, {
        readConsent: async (pr: PullRequest["ref"]) => ({
          ...(await readConsent(pr)),
          ...{ granted: false, reason },
        }),
      });
      const report = await s.look();
      const gone = reason === "opted-out";
      assert.deepEqual(s.atQueue(), gone ? ["success@built", "pending@built"] : ["success@built"]);
      assert.deepEqual(takenBack(s).length, gone ? 1 : 0);
      assert.deepEqual(notices(report), []);
    }
  });

  it("goes back for an `off` whose job ran, at once, with and without the label, until `on`", async () => {
    for (const labelled of [true, false]) {
      const s = await succeeded();
      if (!labelled) await unlabel(s);
      const hear = async (body: string): Promise<RunReport> => {
        s.h.clock.advance(RECHECK_MS);
        const { id } = says(s, body);
        // The look that follows the entry is planned, as after every look.
        const planned = followQueue(
          s.h.stage,
          s.h.threadKey(s.pr.ref),
          s.pr.headSha,
          QUEUE_POLL_MS,
        );
        await s.h.store.supersedeQueued(planned.threadKey, "test");
        await s.h.store.enqueue(planned);
        return s.h.run(s.h.jobFor("comment", s.pr.ref, { commentId: id, authorId: MONA.id }, id));
      };
      const { queued: jobs } = await hear("bot:off");
      const [next] = jobs.filter(({ kind }) => kind === "run.merge");
      assert.ok(next !== undefined && next.availableAt.getTime() <= s.h.clock.now().getTime());
      await s.look();
      assert.deepEqual(s.atQueue(), ["success@built", "pending@built"], String(labelled));
      assert.deepEqual(takenBack(s), ["hail_queue_checks_taken_back_total{reason=off}"]);
      await s.look();
      assert.equal(s.atQueue().length, 2, "once");
      await hear("bot:on");
      await s.look();
      assert.equal(s.atQueue().length, labelled ? 3 : 2, "`on` replaces no missing label");
    }
  });

  it("goes back when the comments cannot be read, also without the label", async () => {
    for (const labelled of [true, false]) {
      const s = await succeeded();
      if (!labelled) await unlabel(s);
      s.h.host.fail("comments.list", "transient", { times: 9 });
      assert.deepEqual(notices(await s.look()), []);
      assert.deepEqual(s.atQueue(), ["success@built", "pending@built"]);
    }
  });

  it("waits a few seconds for another command, whose job is queued, and then goes on", async () => {
    for (const by of ["hail", "bob"] as const) {
      const s = await queued({ reviewCheck: NAME, by });
      s.h.host.setQueueCommit(s.pr.ref, BUILT);
      const { id } = says(s, "bot:retry");
      const report = await s.look();
      assert.equal(nextLook(s, report), COMMENT_LOOK_MS, by);
      assert.deepEqual(s.atQueue(), [], by);
      const jobs = report.queued.filter(({ kind }) => kind === "comment");
      assert.deepEqual(
        jobs.map(({ payload }) => payload["commentId"]),
        [id],
        "its event got lost",
      );
      await handled(s);
      await s.look();
      assert.deepEqual(s.atQueue(), ["success@built"], by);
    }
  });

  it("is not published when a command comes between the first read and the write", async () => {
    const s = await queued();
    s.h.host.setQueueCommit(s.pr.ref, BUILT);
    const happened = between(s, () => says(s, "bot:retry"));
    assert.equal(nextLook(s, await s.look()), COMMENT_LOOK_MS);
    assert.deepEqual([happened(), s.atQueue()], [true, []]);
  });

  it("is not taken back by another command", async () => {
    for (const by of ["hail", "bob"] as const) {
      const s = await succeeded(by);
      says(s, "bot:retry");
      const { queued: jobs } = await s.look();
      assert.deepEqual(s.atQueue(), ["success@built"], by);
      assert.ok(jobs.some(({ kind }) => kind === "run.merge"));
      assert.ok(jobs.some(({ kind }) => kind === "comment"));
    }
  });

  it("queues the job of an `off` whose event got lost, and says nothing about anything else", async () => {
    for (const other of ["threads-resolved", "hold"]) {
      const s = await succeeded();
      await BLOCKS["off"]?.stop(s);
      await BLOCKS[other]?.stop(s);
      const report = await s.look();
      assert.deepEqual(s.atQueue(), ["success@built", "pending@built"], other);
      assert.equal(report.queued.filter(({ kind }) => kind === "comment").length, 1, other);
      assert.deepEqual(notices(report), [], other);
    }
  });

  it("stays when only the label is gone, and nothing new is written", async () => {
    const s = await succeeded();
    const before = s.h.host.writes().length;
    await unlabel(s);
    assert.equal(nextLook(s, await s.look()), QUEUE_POLL_MS);
    // A later commit of the queue gets nothing.
    s.h.host.setQueueCommit(s.pr.ref, REBUILT);
    assert.deepEqual((await s.look()).queued, []);
    assert.equal(s.h.host.writes().length, before);
    assert.deepEqual(takenBack(s), []);
  });

  it("is not touched when the queue's entry changes between the look and the write", async () => {
    for (const change of [
      ({ h, pr }: Scene) => h.host.setQueueCommit(pr.ref, REBUILT),
      ({ h, pr }: Scene) => h.host.pushHead(pr.ref),
    ]) {
      const s = await succeeded();
      await BLOCKS["threads-resolved"]?.stop(s);
      const happened = between(s, () => change(s));
      await s.look();
      assert.deepEqual([happened(), s.atQueue()], [true, ["success@built"]]);
      assert.deepEqual(takenBack(s), [], "and nothing says it was");
    }
  });

  it("is not touched when what was in the way is lifted right before the write", async () => {
    for (const { stop, lift } of Object.values(BLOCKS)) {
      const s = await succeeded();
      await stop(s);
      const happened = between(s, () => lift(s));
      assert.equal(nextLook(s, await s.look()), QUEUE_POLL_MS);
      assert.deepEqual([happened(), s.atQueue()], [true, ["success@built"]]);
      assert.deepEqual(takenBack(s), []);
    }
  });

  it("is written once per commit, reason and turn, whichever job writes it", async () => {
    const s = await succeeded();
    const { stop, lift } = BLOCKS["kill-switch"] ?? {};
    for (let turn = 0; turn < 2; turn += 1) {
      await stop?.(s);
      await s.look();
      await s.look();
      await lift?.(s);
      await s.look();
      await s.look();
    }
    assert.deepEqual(
      s.atQueue().map((shown) => shown.split("@")[0]),
      ["success", "pending", "success", "pending", "success"],
    );
    const key = s.h.threadKey(s.pr.ref);
    for (const name of ["success:1", "success:2", "success:3", "kill-switch:1", "kill-switch:2"]) {
      const row = await s.h.effects.get(key, REVIEW_CHECK_EFFECT, `${BUILT}:${name}`);
      assert.equal(row?.state, "confirmed", name);
    }
  });

  it("is still watched when the gate refuses for something that takes nothing back", async () => {
    const s = await succeeded();
    s.h.host.editPr(s.pr.ref, { draft: true });
    assert.equal(nextLook(s, await s.look()), QUEUE_POLL_MS);
    assert.deepEqual(s.atQueue(), ["success@built"]);
    await BLOCKS["hold"]?.stop(s);
    await s.look();
    assert.deepEqual(s.atQueue(), ["success@built", "pending@built"]);
  });

  it("tells once what to grant when the code host refuses the check, and is no answer then", async () => {
    const s = await queued({ reviewCheck: NAME, by: "bob" });
    s.h.host.setQueueCommit(s.pr.ref, BUILT);
    s.h.host.fail("checks.publishOwn", "forbidden");
    const report = await s.look();
    assert.equal(nextLook(s, report), RECHECK_MS);
    const [told, ...more] = notices(report);
    assert.ok(told !== undefined);
    assert.deepEqual([told.payload["reason"], more], ["review-check-not-published", []]);
    await s.h.store.supersedeQueued(told.threadKey, "test", ["run.notice"]);
    const { kind, threadKey, dedupeKey, payload } = told;
    await s.h.run({ kind, threadKey, dedupeKey, payload });
    const [notice] = s.h.host.peekComments({ kind: "pr", ...s.pr.ref });
    assert.match(notice?.body ?? "", /Checks: write/u);
    assert.deepEqual(notices(await s.look()), [], "told once");
    s.h.host.clearFailures();
    assert.equal(nextLook(s, await s.look()), QUEUE_POLL_MS);
    assert.equal(s.atQueue().at(-1), "success@built");
  });

  it("tells it too when a success cannot be taken back", async () => {
    const s = await succeeded();
    await BLOCKS["hold"]?.stop(s);
    s.h.host.fail("checks.publishOwn", "forbidden");
    const reasons = notices(await s.look()).map(({ payload }) => payload["reason"]);
    assert.ok(reasons.includes("review-check-not-published"));
  });

  describe("while the gate does not let the pull request pass", () => {
    /** Somebody else queued it, and the gate waits (a draft) or refuses. */
    async function gated(change: (s: Scene) => unknown) {
      const s = await queued({ reviewCheck: NAME, by: "bob" });
      const { h, pr } = s;
      const key = h.threadKey(pr.ref);
      h.host.setQueueCommit(pr.ref, BUILT);
      await change(s);
      await h.store.supersedeQueued(key, "test");
      const gate = await h.run(h.jobFor("run.merge", pr.ref, { headSha: pr.headSha }, "gate-2"));
      const looks = (report: RunReport) =>
        report.queued.filter(({ kind, payload }) => kind === "run.merge" && payload["execute"]);
      /** Runs the look that `report` planned, when its time has come. */
      const follow = async (report: RunReport): Promise<RunReport> => {
        const [look, ...more] = looks(report);
        assert.ok(look !== undefined);
        assert.deepEqual(more, []);
        await h.store.supersedeQueued(key, "test", ["run.merge", "run.notice"]);
        h.clock.advance(Math.max(0, look.availableAt.getTime() - h.clock.now().getTime()));
        return h.run({ kind: look.kind, threadKey: key, dedupeKey: "look", payload: look.payload });
      };
      return { ...s, key, gate, looks, follow };
    }

    it("still gets its answer on the queue's commit, and the wait of the gate stays", async () => {
      const s = await gated(({ h, pr }) => h.host.editPr(pr.ref, { draft: true }));
      const waits = await s.h.waits.list(s.key);
      assert.equal(waits.length, 1);
      const first = await s.follow(s.gate);
      assert.deepEqual(s.atQueue(), ["success@built"]);
      assert.deepEqual([first.queued.length, nextLook(s, first)], [1, QUEUE_POLL_MS]);
      assert.deepEqual(await s.h.waits.list(s.key), waits);
      // A hold that comes now takes it back, as for every other entry.
      await BLOCKS["hold"]?.stop(s);
      const second = await s.follow(first);
      assert.deepEqual(s.atQueue(), ["success@built", "pending@built"]);
      await BLOCKS["hold"]?.lift(s);
      await s.follow(second);
      assert.deepEqual(s.atQueue(), ["success@built", "pending@built", "success@built"]);
    });

    it("is not looked at without the opt-in, or when Hail publishes no check", async () => {
      const off = await gated(({ h, pr }) => h.host.editPr(pr.ref, { labels: [], draft: true }));
      assert.deepEqual(off.looks(off.gate), []);
      const shadow = await gated((s) => {
        s.h.mode = "shadow";
        s.h.host.editPr(s.pr.ref, { draft: true });
      });
      assert.deepEqual(shadow.looks(shadow.gate), []);
    });
  });

  it("lifts a request for changes only for the approval of the same person", async () => {
    const s = await succeeded();
    const review = (author: typeof BOB | string, state: "changes_requested" | "commented") =>
      s.h.host.addReview(s.pr.ref, { state, author });
    review(BOB, "changes_requested");
    await s.look();
    review(BOB, "commented");
    s.h.host.addReview(s.pr.ref, { state: "approved", author: "mona" });
    await s.look();
    assert.deepEqual(
      s.atQueue(),
      ["success@built", "pending@built"],
      "a comment, and another's approval",
    );
    s.h.host.addReview(s.pr.ref, { state: "approved", author: BOB });
    await s.look();
    assert.deepEqual(s.atQueue(), ["success@built", "pending@built", "success@built"]);
  });

  it("names the person who asked, without a mention, also after a notice about a thread", async () => {
    const s = await succeeded();
    for (const block of ["threads-resolved", "human-review"]) {
      await BLOCKS[block]?.stop(s);
      const [told] = notices(await s.look());
      assert.ok(told !== undefined, block);
      const { kind, threadKey, dedupeKey, payload } = told;
      await s.h.store.supersedeQueued(threadKey, "test", ["run.notice"]);
      await s.h.run({ kind, threadKey, dedupeKey, payload });
    }
    const [thread, request, ...more] = s.h.host.peekComments({ kind: "pr", ...s.pr.ref });
    assert.match(thread?.body ?? "", /review thread\(s\) are unresolved/u);
    assert.match(request?.body ?? "", /The account with id u-bob.* requested changes/u);
    assert.doesNotMatch(request?.body ?? "", /@bob/u);
    assert.deepEqual(more, []);
  });

  it("does not put the pull request into the queue again while a request for changes stands", async () => {
    const s = await succeeded("hail");
    await BLOCKS["human-review"]?.stop(s);
    await s.look();
    const enqueued = s.h.host.callsTo("mergeQueue.enqueue").length;
    s.h.host.setQueueState(s.pr.ref, null);
    await s.look();
    await s.h.store.supersedeQueued(s.h.threadKey(s.pr.ref), "test", ["run.merge", "run.notice"]);
    await s.h.run(s.h.jobFor("run.merge", s.pr.ref, { headSha: s.pr.headSha }, "gate-again"));
    assert.equal(s.h.host.callsTo("mergeQueue.enqueue").length, enqueued);
  });

  it("names every cause, and one notice covers a hold and an open thread together", async () => {
    const s = await succeeded();
    await BLOCKS["hold"]?.stop(s);
    await BLOCKS["threads-resolved"]?.stop(s);
    const report = await s.look();
    assert.deepEqual(
      notices(report).map(({ payload }) => payload["reason"]),
      ["queue-check-pending"],
    );
    const [, check] = s.h.host.callsTo("checks.publishOwn").slice(-2);
    const { summary } = check?.args[1] as { summary: string };
    assert.match(summary, /A merge hold is in force\..* A review thread is open/u);
    assert.doesNotMatch(summary, /operator/u);
  });

  it("goes back for a stranger's open thread where the rules of the code host cannot be read", async () => {
    const s = await succeeded("hail");
    s.h.host.addThread(s.pr.ref, { author: { login: "zoe", id: "u-zoe" } });
    const report = await s.look();
    assert.equal(nextLook(s, report), RECHECK_MS);
    assert.equal(notices(report).length, 1);
    assert.deepEqual(s.atQueue(), ["success@built", "pending@built"]);
    assert.deepEqual(s.h.host.callsTo("mergeQueue.dequeue"), []);
  });

  it("stands for a stranger's open thread that the gate passes over, whoever queued it", async () => {
    for (const by of ["bob", "hail"] as const) {
      const s = await succeeded(by);
      s.h.world.hostRules = NO_HOST_RULES;
      s.h.host.addThread(s.pr.ref, { author: { login: "zoe", id: "u-zoe", isBot: false } });
      assert.deepEqual(notices(await s.look()), []);
      assert.deepEqual(s.atQueue(), ["success@built"]);
      // The same thread counts as soon as the code host asks for resolved conversations.
      s.h.world.hostRules = {
        ...{ state: "read", sources: [], hidden: null, lastPusher: null, unsigned: null },
        conversations: true,
      };
      await s.look();
      assert.deepEqual(s.atQueue(), ["success@built", "pending@built"]);
    }
  });

  it("needs no change for a thread of a person, which takes Hail's own entry out", async () => {
    const s = await succeeded("hail");
    await BLOCKS["threads-resolved"]?.stop(s);
    await s.look();
    assert.equal(s.h.host.callsTo("mergeQueue.dequeue").length, 1);
    assert.deepEqual(s.atQueue(), ["success@built"]);
  });

  it("goes back when it cannot be read whether something is in the way, and nobody is told", async () => {
    for (const read of ["threads.list", "reviews.approvals"] as const) {
      const s = await succeeded("hail");
      s.h.host.fail(read, "transient", { times: 9 });
      assert.deepEqual(notices(await s.look()), []);
      assert.deepEqual(s.atQueue(), ["success@built", "pending@built"], read);
    }
  });

  it("goes back for a hold when Hail cannot take its own entry out", async () => {
    const s = await succeeded("hail");
    await BLOCKS["hold"]?.stop(s);
    s.h.host.fail("mergeQueue.dequeue", "transient", { times: 9 });
    assert.equal(nextLook(s, await s.look()), RECHECK_MS);
    assert.deepEqual(s.atQueue(), ["success@built", "pending@built"]);
  });

  it("is looked at soon after the event, also for an entry somebody else made", async () => {
    const s = await succeeded();
    // A new review: the planned look at the entry comes at once, although no external review is required.
    await BLOCKS["threads-resolved"]?.stop(s);
    const { queued: looks } = await s.h.run(s.h.jobFor("review", s.pr.ref, {}, "review-1"));
    const [atOnce] = looks.filter(({ kind }) => kind === "run.merge");
    assert.ok(atOnce !== undefined && atOnce.availableAt.getTime() <= s.h.clock.now().getTime());
    // The look at the check, which a comment causes, corrects it as well.
    const checked = await s.h.run(s.h.jobFor("run.review-check", s.pr.ref, {}, "check-1"));
    assert.deepEqual(s.atQueue(), ["success@built", "pending@built"]);
    assert.equal(notices(checked).length, 1);
    // A hold in the description: the planned look at the entry comes now.
    s.h.host.editPr(s.pr.ref, { body: "bot:hold-merge" });
    const { queued: next } = await s.h.run(s.h.jobFor("pr.edited", s.pr.ref, {}, "edit-1"));
    const [look] = next.filter(({ kind }) => kind === "run.merge");
    assert.ok(look !== undefined && look.availableAt.getTime() <= s.h.clock.now().getTime());
  });

  it("does not stop the entry from being followed when the queue cannot be read", async () => {
    const s = await queued();
    s.h.host.setQueueCommit(s.pr.ref, BUILT);
    s.h.host.fail("mergeQueue.line", "transient", { times: 1 });
    assert.equal(nextLook(s, await s.look()), RECHECK_MS);
    assert.deepEqual(s.atQueue(), []);
    assert.ok(s.h.events().includes("checks.queue-unread"));
  });

  it("costs nothing where Hail publishes no check", async () => {
    const s = await queued({});
    s.h.host.setQueueCommit(s.pr.ref, BUILT);
    assert.equal(nextLook(s, await s.look()), QUEUE_POLL_MS);
    assert.deepEqual(s.h.host.callsTo("mergeQueue.line"), []);
    assert.deepEqual(s.atQueue(), []);
  });
});
