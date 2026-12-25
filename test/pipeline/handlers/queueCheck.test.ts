import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { PullRequest } from "../../../src/forge/types.js";
import { QUEUE_POLL_MS, RECHECK_MS } from "../../../src/pipeline/handlers/mergeRun.js";
import { BOB } from "./harness.js";
import type { RunReport } from "./harness.js";
import { createStageHarness } from "./stageHarness.js";
import type { StageHarness } from "./stageHarness.js";

const NAME = "hail/review";
/** The commit the queue built for the pull request, and the one it built after a change. */
const BUILT = "b".repeat(40);
const REBUILT = "c".repeat(40);

interface Scene {
  readonly h: StageHarness;
  readonly pr: PullRequest;
  verdict(verdict: "pass" | "changes"): Promise<void>;
  /** Runs the job that follows the entry. */
  look(): Promise<RunReport>;
  /** Hail's own check on another pull request's head, as its own job publishes it. */
  own(pr: PullRequest, state: "success" | "failure" | "pending"): Promise<void>;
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
  const pr = h.addOptedInPr();
  const { repo } = pr.ref;
  h.host.enableMergeQueue(repo, pr.baseBranch);
  ahead?.(h);
  const key = h.threadKey(pr.ref);
  let cycle = 0;
  const verdict = (said: "pass" | "changes"): Promise<void> =>
    h.verdicts.record({
      ...{ threadKey: key, headSha: pr.headSha, source: "internal", verdict: said },
      ...{ cycle: (cycle += 1), detail: {} },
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
    own: async (other, state) =>
      h.host.checks.publishOwn?.(repo, { name: NAME, sha: other.headSha, state, summary: "own" }),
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
  h.host.setQueueCommit(pr.ref, "8".repeat(40));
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

/** What a person or an operator can do at any time to stop the merge. */
const STOPS: Readonly<Record<string, (s: Scene) => unknown>> = {
  "a hold": ({ h, pr }) =>
    h.holds.place(
      h.threadKey(pr.ref),
      "comment:1",
      "held by command",
      { login: "mona", id: "u-mona" },
      h.clock.now(),
    ),
  "the label removed": ({ h, pr }) => h.host.editPr(pr.ref, { labels: [] }),
  "a new thread": ({ h, pr }) => h.host.addThread(pr.ref),
  "the kill switch": ({ h }) => (h.world.killSwitch = true),
};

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
    await s.own(other, "success");
    await s.look();
    assert.deepEqual(s.atQueue(), ["success@built"]);
    await s.own(other, "failure");
    assert.equal(nextLook(s, await s.look()), RECHECK_MS);
    assert.deepEqual(s.atQueue(), ["success@built", "pending@built"]);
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

  it("is taken back at the same commit when the reviews no longer pass", async () => {
    const s = await queued();
    s.h.host.setQueueCommit(s.pr.ref, BUILT);
    await s.look();
    await s.verdict("changes");
    await s.look();
    assert.deepEqual(s.atQueue(), ["success@built", "failure@built"]);
  });

  for (const [name, stop] of Object.entries(STOPS)) {
    it(`is taken back, whoever queued it: ${name}`, async () => {
      const s = await queued({ reviewCheck: NAME, by: "bob" });
      s.h.host.setQueueCommit(s.pr.ref, BUILT);
      await s.look();
      const before = s.h.host.writes().length;
      await stop(s);
      await s.look();
      assert.deepEqual(s.atQueue(), ["success@built", "pending@built"]);
      const [check, ...others] = s.h.host.writes().slice(before);
      assert.deepEqual([check?.op, others.length], ["checks.publishOwn", 0], "the only write");
      const { summary } = check?.args[1] as { summary: string };
      assert.match(
        summary,
        /^Something stops the merge of pull request #\d+ at commit .{7}: a hold,/u,
      );
      // Said once.
      await s.look();
      assert.equal(s.atQueue().length, 2);
    });

    it(`is not published in the first place: ${name}`, async () => {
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

  it("is taken back for an open thread on Hail's own entry, and comes again when it is resolved", async () => {
    const s = await queued();
    s.h.host.setQueueCommit(s.pr.ref, BUILT);
    await s.look();
    const thread = s.h.host.addThread(s.pr.ref);
    assert.equal(nextLook(s, await s.look()), RECHECK_MS);
    await s.h.host.threads.reply(s.pr.ref, thread.id, "Declined: as designed. Spec: README.md");
    await s.h.host.threads.setResolved?.(s.pr.ref, thread.id, true);
    await s.look();
    assert.deepEqual(s.atQueue(), ["success@built", "pending@built", "success@built"]);
  });

  it("is taken back when a condition cannot be read", async () => {
    const s = await queued();
    s.h.host.setQueueCommit(s.pr.ref, BUILT);
    await s.look();
    s.h.host.fail("threads.list", "transient", { times: 9 });
    await s.look();
    assert.deepEqual(s.atQueue(), ["success@built", "pending@built"]);
  });

  it("is taken back when Hail cannot take its own entry out", async () => {
    const s = await queued();
    s.h.host.setQueueCommit(s.pr.ref, BUILT);
    await s.look();
    s.h.host.editPr(s.pr.ref, { labels: [] });
    s.h.host.fail("mergeQueue.dequeue", "transient", { times: 9 });
    assert.equal(nextLook(s, await s.look()), RECHECK_MS);
    assert.deepEqual(s.atQueue(), ["success@built", "pending@built"]);
  });

  it("is looked at soon after the event, also for an entry somebody else made", async () => {
    const s = await queued({ reviewCheck: NAME, by: "bob" });
    s.h.host.setQueueCommit(s.pr.ref, BUILT);
    await s.look();
    // A new review: the look at the check comes at once, although no external review is required.
    s.h.host.addThread(s.pr.ref);
    const { queued: looks } = await s.h.run(s.h.jobFor("review", s.pr.ref, {}, "review-1"));
    assert.ok(looks.some(({ kind }) => kind === "run.review-check"));
    await s.h.store.supersedeQueued(s.h.threadKey(s.pr.ref), "test", ["run.review-check"]);
    await s.h.run(s.h.jobFor("run.review-check", s.pr.ref, {}, "check-1"));
    assert.deepEqual(s.atQueue(), ["success@built", "pending@built"]);
    // The label goes: the planned look at the entry comes now.
    s.h.host.editPr(s.pr.ref, { labels: [] });
    const { queued: next } = await s.h.run(s.h.jobFor("pr.unlabeled", s.pr.ref, {}, "off-1"));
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
