import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { DEFAULT_FORGE_PERMISSION_ROLES } from "../../../src/authz/roles.js";
import type { Job, JsonObject } from "../../../src/core/types.js";
import { HostError, RateLimited } from "../../../src/forge/types.js";
import type { Actor, PullRequest } from "../../../src/forge/types.js";
import type { GateDeps } from "../../../src/pipeline/handlers/gateFacts.js";
import { DEQUEUE_EFFECT } from "../../../src/pipeline/handlers/mergeAfter.js";
import { MERGE_EFFECT, QUEUED_BASE_EFFECT } from "../../../src/pipeline/handlers/mergeIo.js";
import type { MergeConfig } from "../../../src/pipeline/merge/types.js";
import type { QueueEntryChange } from "../../fakes/fakeCodeHost.js";
import { BOB, BOT, MONA } from "./harness.js";
import type { RunReport } from "./harness.js";
import { createStageHarness } from "./stageHarness.js";
import type { StageHarness } from "./stageHarness.js";

const BY = { id: "u-mona", login: "mona" };
const HELD = "Adds a widget.\n\nbot:hold-merge until Friday";

interface Scene {
  readonly h: StageHarness;
  readonly pr: PullRequest;
  readonly key: string;
  merge(execute?: boolean, more?: JsonObject): Promise<RunReport>;
  sent(op: string): number;
  queue(): Promise<unknown>;
}

function scene(
  config: Partial<MergeConfig> = { mode: "queue" },
  extra?: (h: StageHarness) => Partial<GateDeps>,
): Scene {
  const h = createStageHarness({ stages: { internal: "off", external: "off" } }, extra);
  h.mergeConfig = { ...h.mergeConfig, ...config };
  const pr = h.addOptedInPr();
  h.host.enableMergeQueue(pr.ref.repo, pr.baseBranch);
  const key = h.threadKey(pr.ref);
  return {
    h,
    pr,
    key,
    merge: async (execute = true, more = {}) => {
      // The harness claims the oldest job of the kind: set aside what the last run queued for it.
      await h.store.supersedeQueued(key, "test", ["run.merge", "run.notice"]);
      const payload = { headSha: pr.headSha, ...(execute ? { execute } : {}), ...more };
      return h.run(h.jobFor("run.merge", pr.ref, payload, execute ? "execute" : "gate"));
    },
    sent: (op) => h.host.writes().filter((call) => call.op === op).length,
    queue: () => h.host.need("mergeQueue").entry(pr.ref),
  };
}

const merges = (jobs: readonly Job[]): Job[] => jobs.filter((job) => job.kind === "run.merge");

const HOLDS: Readonly<Record<string, (s: Scene, round: number) => unknown>> = {
  "by command": (s, round) => s.h.holds.place(s.key, `comment:${String(round)}`, "held", BY),
  "in a comment that no job has handled": (s) =>
    s.h.host.addComment({ kind: "pr", ...s.pr.ref }, MONA, "bot:hold"),
  "in the description": (s) => s.h.host.editPr(s.pr.ref, { body: HELD }),
};
const lift = async (s: Scene): Promise<void> => {
  s.h.host.editPr(s.pr.ref, { body: "Adds a widget." });
  for (const { id } of await s.h.holds.active(s.key)) await s.h.holds.lift(s.key, id, BY);
};

describe("a hold just before the call", () => {
  for (const mode of ["direct", "queue", "manual"] as const) {
    it(`${mode}: a description edited after the last facts were read sends nothing`, async () => {
      // Ownership is read when the job starts, and again after the last look at the facts.
      let asked = 0;
      const s: Scene = scene({ mode }, (h) => ({
        mayAct: () => {
          asked += 1;
          if (asked === 2) s.h.host.editPr(s.pr.ref, { body: HELD });
          return Promise.resolve({ allowed: true, epoch: h.epoch });
        },
      }));
      const { job, queued } = await s.merge();
      assert.equal(asked, 2);
      assert.equal(job.outcome?.reason, "hold");
      assert.equal(merges(queued)[0]?.payload["execute"], undefined, "the gate says why");
      for (const op of ["prs.merge", "mergeQueue.enqueue", "comments.create"]) {
        assert.equal(s.sent(op), 0, op);
      }
      assert.equal(await s.h.effects.get(s.key, MERGE_EFFECT, s.pr.headSha), null);
    });
  }
});

describe("a hold on a pull request in the merge queue", () => {
  for (const [where, place] of Object.entries(HOLDS)) {
    it(`${where}: takes it out, tells once, and queues it again when the hold is lifted`, async () => {
      const s = scene();
      for (const round of [1, 2]) {
        assert.equal((await s.merge()).job.outcome?.reason, "merge-enqueued");
        s.h.clock.advance(60_000);
        await place(s, round);
        const { job } = await s.merge();
        assert.equal(job.outcome?.reason, "hold");
        assert.equal(await s.queue(), null);
        assert.equal(s.sent("mergeQueue.dequeue"), round);
        const gate = await s.merge(false);
        const notices = gate.queued.filter((next) => next.kind === "run.notice");
        assert.deepEqual(
          notices.map((next) => next.payload["reason"]),
          ["hold"],
        );
        assert.deepEqual(merges(gate.queued), []);
        await lift(s);
      }
      assert.equal(s.sent("mergeQueue.enqueue"), 2);
    });
  }

  it("ends the job when the lease cannot be read before the request", async () => {
    const s = scene();
    await s.merge();
    s.h.host.editPr(s.pr.ref, { body: HELD });
    s.h.store.heartbeat = () => Promise.reject(new Error("connection refused"));
    const { result } = await s.merge();
    assert.equal(result, "retry");
    assert.equal(s.sent("mergeQueue.dequeue"), 0);
    assert.ok(!s.h.log.names().includes("merge.held"));
  });

  describe("a review thread", () => {
    const answered = async (s: Scene, by: "decline" | "fix" = "decline") => {
      const sha = "d".repeat(40);
      const body =
        by === "fix"
          ? `Fixed in ${sha}. Test: widget.test.ts`
          : "Declined. Spec: caching is opt-in";
      const thread = s.h.host.addThread(s.pr.ref, {
        ...{ author: BOT, resolved: true, resolvedBy: BOT },
        replies: [{ author: BOT, body, published: true }],
      });
      const head = s.pr.headSha;
      const [kind, key, detail] =
        by === "fix"
          ? ["fix-verified", `${thread.id}:${sha}`, { commit: sha, test: "widget.test.ts", head }]
          : ["thread-settled", `${thread.id}:${thread.replies[0]?.id ?? ""}`, { head }];
      await s.h.effects.record(s.key, kind, key, detail);
      const say = (author: Actor): void => {
        const reply = { id: "c1", author, body: "No, wrong.", published: true };
        s.h.host.changeThread(s.pr.ref, thread.id, { replies: [...thread.replies, reply] });
      };
      return { thread, say };
    };

    for (const by of ["decline", "fix"] as const) {
      it(`takes the entry out when a trusted person objects to a ${by}, and stays out until it is settled`, async () => {
        const s = scene();
        const { thread, say } = await answered(s, by);
        assert.equal((await s.merge()).job.outcome?.reason, "merge-enqueued");
        await s.merge();
        assert.notEqual(await s.queue(), null, "answered, so it stays");
        say(MONA);
        assert.equal((await s.merge()).job.outcome?.reason, "threads-unresolved");
        assert.equal(await s.queue(), null);
        assert.equal((await s.merge(false)).job.outcome?.reason, "threads-unresolved");
        s.h.host.changeThread(s.pr.ref, thread.id, { resolved: true, resolvedBy: MONA });
        assert.equal((await s.merge(false)).job.outcome?.reason, "gate-pass");
      });
    }

    it("leaves the entry for a stranger's comment, and not for one by somebody who can write here", async () => {
      const s = scene();
      const { say } = await answered(s);
      await s.merge();
      say(BOB);
      await s.merge();
      assert.notEqual(await s.queue(), null);
      s.h.permissions.setPermission("u-bob", "write");
      assert.equal((await s.merge()).job.outcome?.reason, "threads-unresolved");
      assert.equal(await s.queue(), null);
    });

    it("takes the entry out when it is open and a trusted person opened it or wrote in it", async () => {
      for (const replies of [null, [{ author: MONA, body: "True.", published: true }]]) {
        const s = scene();
        await s.merge();
        const thread = replies === null ? { author: MONA } : { author: BOB, replies };
        s.h.host.addThread(s.pr.ref, thread);
        assert.equal((await s.merge()).job.outcome?.reason, "threads-unresolved");
        assert.equal(await s.queue(), null);
      }
    });

    it("takes the entry out when an app nobody configured, or an account without an id, opened it or wrote in it", async () => {
      const app: Actor = { login: "octo-scanner[bot]", id: "u-octo-scanner", isBot: true };
      const said = { author: app, body: "One finding.", published: true };
      for (const thread of [
        { author: app },
        { author: BOB, replies: [said] },
        { author: { login: "someone" } },
      ]) {
        const s = scene();
        await s.merge();
        s.h.host.addThread(s.pr.ref, thread);
        assert.equal((await s.merge()).job.outcome?.reason, "threads-unresolved");
        assert.equal(await s.queue(), null);
      }
    });

    it("of strangers alone leaves the entry and is logged, while the gate still blocks on it", async () => {
      const s = scene();
      await s.merge();
      s.h.host.addThread(s.pr.ref, { author: BOB });
      await s.merge();
      assert.notEqual(await s.queue(), null);
      assert.ok(s.h.log.names().includes("merge.queue.threads-passed-over"));
      assert.equal((await s.merge(false)).job.outcome?.reason, "threads-unresolved");
    });

    it("by an account whose access cannot be read takes the entry out, after reading again when that may help", async () => {
      const s = scene();
      await s.merge();
      s.h.host.addThread(s.pr.ref, { author: BOB });
      s.h.permissions.failTransiently();
      assert.equal((await s.merge()).job.outcome?.reason, "hold-unreadable");
      assert.notEqual(await s.queue(), null);
      s.h.permissions.failWith = new HostError("forbidden", "no access", 403);
      assert.equal((await s.merge()).job.outcome?.reason, "threads-unresolved");
      assert.equal(await s.queue(), null);
    });

    it("that cannot be read is read again before the entry comes out", async () => {
      const s = scene();
      await s.merge();
      s.h.host.fail("threads.list", "transient");
      assert.equal((await s.merge()).job.outcome?.reason, "hold-unreadable");
      assert.notEqual(await s.queue(), null);
      s.h.clock.advance(120_000);
      await s.merge();
      assert.equal(await s.queue(), null);
    });
  });

  describe("a person's request for changes", () => {
    const review = (s: Scene, state: "changes_requested" | "approved") =>
      s.h.host.addReview(s.pr.ref, { author: BOB, state });
    const told = (jobs: readonly Job[]) =>
      jobs.filter(({ kind }) => kind === "run.notice").map(({ payload }) => payload["reason"]);

    it("takes the entry out, and the same reviewer's approval lets it in again", async () => {
      const s = scene();
      s.h.permissions.setPermission("u-bob", "write");
      await s.merge();
      review(s, "changes_requested");
      const { job } = await s.merge();
      assert.equal(job.outcome?.reason, "changes-requested");
      assert.equal(await s.queue(), null);
      assert.equal(s.sent("mergeQueue.dequeue"), 1);
      assert.deepEqual(told((await s.merge(false)).queued), ["changes-requested"]);
      review(s, "approved");
      assert.equal((await s.merge(false)).job.outcome?.reason, "gate-pass");
      assert.equal((await s.merge()).job.outcome?.reason, "merge-enqueued");
    });

    it("by a stranger: the entry stays, and people are told once", async () => {
      const s = scene();
      await s.merge();
      review(s, "changes_requested");
      s.h.host.fail("comments.post", "transient", { times: 1 });
      await s.merge();
      assert.equal(s.sent("mergeQueue.dequeue"), 0, "a comment that fails changes nothing");
      for (let look = 0; look < 3; look += 1) {
        s.h.clock.advance(45_000);
        await s.merge();
      }
      assert.notEqual(await s.queue(), null);
      const said = s.h.host.peekComments({ kind: "pr", ...s.pr.ref });
      assert.equal(said.filter(({ body }) => body.includes("does NOT block")).length, 1);
    });

    it("the access of its author is read again before the entry comes out", async () => {
      const s = scene();
      await s.merge();
      review(s, "changes_requested");
      s.h.permissions.failTransiently();
      const { job, queued } = await s.merge();
      assert.equal(job.outcome?.reason, "hold-unreadable");
      assert.deepEqual(told(queued), []);
      assert.notEqual(await s.queue(), null, "one failed read empties no queue");
      s.h.permissions.failWith = null;
      await s.merge();
      assert.notEqual(await s.queue(), null, "the author cannot write, so nothing holds it");
      s.h.permissions.failTransiently();
      await s.merge();
      s.h.clock.advance(120_000);
      await s.merge();
      assert.equal(await s.queue(), null, "but not for ever");
    });

    it("counts from the next look on when its author has been given write access", async () => {
      const s = scene();
      await s.merge();
      review(s, "changes_requested");
      await s.merge();
      assert.notEqual(await s.queue(), null);
      s.h.permissions.setPermission("u-bob", "write");
      assert.equal((await s.merge()).job.outcome?.reason, "changes-requested");
      assert.equal(await s.queue(), null);
    });

    it("leaves an entry by somebody else's hand and says so", async () => {
      const s = scene();
      s.h.permissions.setPermission("u-bob", "write");
      await s.merge();
      s.h.host.editQueueEntry(s.pr.ref, { enqueuedBy: BOB });
      review(s, "changes_requested");
      assert.deepEqual(told((await s.merge()).queued), ["held-in-queue"]);
      assert.notEqual(await s.queue(), null);
    });

    it("reviews that cannot be read are read again before the entry comes out", async () => {
      const s = scene();
      await s.merge();
      s.h.host.fail("reviews.list", "transient");
      assert.equal((await s.merge()).job.outcome?.reason, "hold-unreadable");
      assert.notEqual(await s.queue(), null);
      s.h.clock.advance(120_000);
      await s.merge();
      assert.equal(await s.queue(), null);
    });

    it("the role of who dismissed a review is read once per entry, and again while it is unreadable", async () => {
      const s = scene();
      const { settings } = s.h;
      assert.ok(settings !== null);
      const sources = {
        ...settings.authz.sources,
        // Could give MONA more than the maintainers' list does, so it is asked.
        forgePermission: { ...DEFAULT_FORGE_PERMISSION_ROLES, admin: "operator" as const },
      };
      s.h.settings = { ...settings, authz: { ...settings.authz, sources } };
      const { id } = review(s, "changes_requested");
      s.h.host.dismissReview(s.pr.ref, id, MONA);
      const reads = async (): Promise<number> => {
        const before = s.h.permissions.calls.length;
        await s.merge();
        return s.h.permissions.calls.length - before;
      };
      await s.merge();
      s.h.permissions.failTransiently();
      assert.deepEqual([await reads(), await reads()], [1, 1]);
      s.h.permissions.failWith = null;
      assert.deepEqual([await reads(), await reads(), await reads()], [1, 0, 0]);
      assert.notEqual(await s.queue(), null);
    });

    it("is looked at as soon as the review arrives", async () => {
      const s = scene();
      await s.h.run(s.h.jobFor("pr.labeled", s.pr.ref));
      await s.h.store.supersedeQueued(s.key, "test");
      await s.h.run(s.h.jobFor("run.merge", s.pr.ref, { headSha: s.pr.headSha, execute: true }));
      review(s, "changes_requested");
      await s.h.run(s.h.jobFor("review", s.pr.ref));
      const now = s.h.clock.now().getTime();
      const due = (await s.h.store.list({ states: ["queued"] })).filter(
        (job) => job.kind === "run.merge" && job.availableAt.getTime() <= now,
      );
      assert.equal(due.length, 1);
    });
  });

  describe("a base branch that changed", () => {
    it("takes the entry out, also when Hail merges into the new branch", async () => {
      for (const listed of [[], ["release"]]) {
        const s = scene();
        s.h.world.baseBranches = listed;
        await s.merge();
        s.h.host.editPr(s.pr.ref, { baseBranch: "release" });
        const { job, queued } = await s.merge();
        assert.equal(job.outcome?.reason, "base-changed");
        assert.equal(await s.queue(), null);
        assert.equal(s.sent("mergeQueue.dequeue"), 1);
        assert.equal(merges(queued)[0]?.payload["execute"], undefined, "the gate decides again");
        const next = await s.merge(false);
        assert.equal(
          next.job.outcome?.reason,
          listed.length > 0 ? "gate-pass" : "base-not-allowed",
        );
      }
    });

    /** Hail merges into both branches, and both have a merge queue. The pull request is queued for `main`. */
    const queuedForMain = async (): Promise<Scene> => {
      const s = scene();
      s.h.world.baseBranches = ["release"];
      s.h.host.enableMergeQueue(s.pr.ref.repo, "release");
      await s.merge();
      return s;
    };
    const retarget = (s: Scene) => s.h.host.editPr(s.pr.ref, { baseBranch: "release" });
    const queuedFor = async (s: Scene): Promise<unknown> =>
      (await s.h.effects.get(s.key, QUEUED_BASE_EFFECT, s.pr.headSha))?.detail?.["branch"];

    it("is queued again at the same head for the new branch, and that entry stays", async () => {
      const s = await queuedForMain();
      assert.equal(await queuedFor(s), "main");
      // Two entries of one head are told apart by the time they were queued.
      s.h.clock.advance(1);
      retarget(s);
      assert.equal((await s.merge()).job.outcome?.reason, "base-changed");
      assert.equal((await s.merge(false)).job.outcome?.reason, "gate-pass");
      assert.equal((await s.merge()).job.outcome?.reason, "merge-enqueued");
      assert.equal(await queuedFor(s), "release");
      for (let look = 0; look < 3; look += 1) {
        assert.equal((await s.merge()).job.outcome?.reason, "merge-queued");
      }
      assert.notEqual(await s.queue(), null);
      assert.equal(s.sent("mergeQueue.dequeue"), 1);
    });

    it("while nobody knows whether Hail's request to queue arrived: the entry comes out", async () => {
      const s = scene();
      s.h.world.baseBranches = ["release"];
      s.h.host.enableMergeQueue(s.pr.ref.repo, "release");
      let arrived = false;
      const mark = s.h.effects.markLeaving.bind(s.h.effects);
      s.h.effects.markLeaving = async (threadKey, kind, ...rest) => {
        const marked = await mark(threadKey, kind, ...rest);
        if (kind !== MERGE_EFFECT || arrived) return marked;
        arrived = true;
        // The request arrives, its answer gets lost, and so does the read after it.
        await s.h.host.need("mergeQueue").enqueue(s.pr.ref, s.pr.headSha);
        s.h.host.whenSent("mergeQueue.enqueue", () => {
          s.h.host.fail("mergeQueue.enqueue", "transient", { times: 1 });
          s.h.host.fail("prs.get", "transient", { times: 1 });
        });
        return marked;
      };
      await s.merge();
      s.h.effects.markLeaving = mark;
      const open = await s.h.effects.get(s.key, MERGE_EFFECT, s.pr.headSha);
      assert.equal(open?.state, "attempted");
      assert.notEqual(await s.queue(), null);

      retarget(s);
      assert.equal((await s.merge()).job.outcome?.reason, "base-changed");
      assert.equal(await s.queue(), null);
    });

    it("while nobody knows whether the removal arrived: Hail looks again until it is out", async () => {
      const s = await queuedForMain();
      s.h.host.editPr(s.pr.ref, { body: HELD });
      s.h.host.fail("mergeQueue.dequeue", "transient", { times: 1 });
      assert.equal((await s.merge()).job.outcome?.reason, "merge-queue-unknown");
      // The hold is gone and the base is another one: the removal still goes through.
      await lift(s);
      retarget(s);
      assert.equal((await s.merge()).job.outcome?.reason, "base-changed");
      assert.equal(await s.queue(), null);
      assert.equal((await s.merge(false)).job.outcome?.reason, "gate-pass");
      assert.equal((await s.merge()).job.outcome?.reason, "merge-enqueued");
      assert.equal(await queuedFor(s), "release");
    });

    it("takes the entry out when the operator no longer lists the branch", async () => {
      const s = scene();
      s.h.world.baseBranches = ["release"];
      s.h.host.editPr(s.pr.ref, { baseBranch: "release" });
      s.h.host.enableMergeQueue(s.pr.ref.repo, "release");
      await s.merge();
      await s.merge();
      assert.notEqual(await s.queue(), null);
      s.h.world.baseBranches = [];
      assert.equal((await s.merge()).job.outcome?.reason, "base-changed");
      assert.equal(await s.queue(), null);
    });

    it("is read again before the entry comes out when it cannot be read", async () => {
      const s = scene();
      await s.merge();
      s.h.host.fail("repo.defaultBranch", "transient");
      assert.equal((await s.merge()).job.outcome?.reason, "hold-unreadable");
      assert.notEqual(await s.queue(), null);
      s.h.clock.advance(120_000);
      await s.merge();
      assert.equal(await s.queue(), null);
    });

    it("leaves an entry by somebody else's hand and says so", async () => {
      const s = scene();
      await s.merge();
      s.h.host.editQueueEntry(s.pr.ref, { enqueuedBy: BOB });
      s.h.host.editPr(s.pr.ref, { baseBranch: "release" });
      const told = (await s.merge()).queued.filter(({ kind }) => kind === "run.notice");
      assert.deepEqual(
        told.map(({ payload }) => payload["reason"]),
        ["held-in-queue"],
      );
      assert.match(
        JSON.stringify(told[0]?.payload),
        /no longer points at the branch it was queued/u,
      );
      assert.notEqual(await s.queue(), null);
    });
  });

  it("keeps the merge record and looks again while the entry is still there", async () => {
    const s = scene();
    await s.merge();
    s.h.host.editPr(s.pr.ref, { body: HELD });
    const confirm = s.h.effects.confirm.bind(s.h.effects);
    s.h.effects.confirm = (threadKey, kind, ...rest) => {
      if (kind === DEQUEUE_EFFECT) s.h.host.setQueueState(s.pr.ref, "locked");
      return confirm(threadKey, kind, ...rest);
    };
    const { job, queued } = await s.merge();
    assert.equal(job.outcome?.reason, "merge-queue-unknown");
    assert.equal(merges(queued)[0]?.payload["execute"], true);
    const row = await s.h.effects.get(s.key, MERGE_EFFECT, s.pr.headSha);
    assert.equal(row?.detail?.["state"], "requested");
  });

  const UNREAD = [
    ["an error that will stay", () => new HostError("forbidden", "no access", 403), [2, 2]],
    ["a fault", () => new HostError("transient", "bad gateway", 502), [2, 2, 4, 8, 16, 32, 56]],
    ["a failing store", () => new Error("connection refused"), [2, 2, 4, 8, 16, 32, 56]],
  ] as const;
  for (const [what, error, waits] of UNREAD) {
    it(`holds unread because of ${what} count as a hold after a while, and nobody is told of one`, async () => {
      const s = scene();
      await s.merge();
      const history = s.h.holds.history.bind(s.h.holds);
      s.h.holds.history = () => Promise.reject(error());
      for (const seconds of waits) {
        // Each look is a new job, as when an edit replaces the planned one: the wait goes on.
        const { job, queued } = await s.merge();
        assert.equal(job.outcome?.reason, "hold-unreadable");
        assert.notEqual(await s.queue(), null, "still there while it is read again");
        const next = merges(queued)[0]?.availableAt.getTime() ?? Infinity;
        assert.equal(next - s.h.clock.now().getTime(), seconds * 1_000);
        s.h.clock.advance(seconds * 1_000);
      }
      const last = await s.merge();
      assert.equal(last.job.outcome?.reason, "hold-unreadable");
      assert.equal(await s.queue(), null);
      const gate = await s.merge(false);
      for (const { queued } of [last, gate]) {
        assert.ok(queued.every((next) => next.kind !== "run.notice"));
      }
      s.h.holds.history = history;
      assert.equal((await s.merge(false)).job.outcome?.reason, "gate-pass");
      assert.equal((await s.merge()).job.outcome?.reason, "merge-enqueued");
      assert.equal(s.sent("mergeQueue.enqueue"), 2);
    });
  }

  it("a holds store that answers again in time leaves the entry, and the next fault has its own wait", async () => {
    const s = scene();
    await s.merge();
    const history = s.h.holds.history.bind(s.h.holds);
    for (let fault = 0; fault < 2; fault += 1) {
      s.h.holds.history = () => Promise.reject(new Error("connection refused"));
      assert.equal((await s.merge()).job.outcome?.reason, "hold-unreadable");
      s.h.clock.advance(100_000);
      assert.equal((await s.merge()).job.outcome?.reason, "hold-unreadable");
      s.h.holds.history = history;
      assert.equal((await s.merge()).job.outcome?.reason, "merge-queued");
      assert.notEqual(await s.queue(), null);
    }
  });

  for (const by of [{ login: "bob", id: "u-bob" }, undefined]) {
    it(`a new head that ${by === undefined ? "the same account" : "a person"} queued stays`, async () => {
      const s = scene();
      await s.merge();
      // Hail queued one head, somebody pushed another, which the code host drops, and queued that.
      s.h.host.setQueueState(s.pr.ref, null);
      const next = s.h.host.pushHead(s.pr.ref);
      await s.h.host.need("mergeQueue").enqueue(s.pr.ref, next);
      if (by !== undefined) s.h.host.editQueueEntry(s.pr.ref, { enqueuedBy: by });
      s.h.host.editPr(s.pr.ref, { body: HELD });
      const { job } = await s.merge();
      assert.equal(job.outcome?.reason, "head-moved");
      assert.equal(s.sent("mergeQueue.dequeue"), 0);
      assert.notEqual(await s.queue(), null);
    });
  }

  it("a removal the code host refuses is tried again soon", async () => {
    const s = scene();
    await s.merge();
    s.h.host.editPr(s.pr.ref, { body: HELD });
    s.h.host.fail("mergeQueue.dequeue", "forbidden", { times: 2 });
    for (let i = 0; i < 2; i += 1) {
      const { job, queued } = await s.merge();
      assert.equal(job.outcome?.reason, "merge-queue-unknown");
      assert.equal(merges(queued).length, 1);
    }
    assert.equal((await s.merge()).job.outcome?.reason, "hold");
    assert.equal(await s.queue(), null);
  });

  const FOREIGN: Readonly<Record<string, QueueEntryChange>> = {
    "another account's entry": { enqueuedBy: { login: "bob", id: "u-bob" } },
    "an entry nobody is named for": { enqueuedBy: undefined },
    "a later entry of the same head by the same account": { id: "entry-other" },
  };
  for (const [what, change] of Object.entries(FOREIGN)) {
    it(`leaves ${what} in the queue and says so once`, async () => {
      const s = scene();
      await s.merge();
      s.h.host.editQueueEntry(s.pr.ref, change);
      s.h.host.editPr(s.pr.ref, { body: HELD });
      const told: unknown[] = [];
      let more: JsonObject = {};
      for (let i = 0; i < 3; i += 1) {
        const { queued } = await s.merge(true, more);
        more = merges(queued)[0]?.payload ?? assert.fail("the entry is still followed");
        const notices = queued.filter((next) => next.kind === "run.notice");
        told.push(...notices.map((next) => next.payload["reason"]));
      }
      assert.deepEqual(told, ["held-in-queue"]);
      assert.equal(s.sent("mergeQueue.dequeue"), 0);
      assert.notEqual(await s.queue(), null);
      // Once that entry is gone too, the gate takes over with the notice of the hold.
      s.h.host.setQueueState(s.pr.ref, null);
      assert.equal((await s.merge()).job.outcome?.reason, "hold");
    });
  }

  const STAYS: Readonly<Record<string, (s: Scene) => unknown>> = {
    "is somebody else's": (s) =>
      s.h.host.editQueueEntry(s.pr.ref, { enqueuedBy: { login: "bob", id: "u-bob" } }),
    "is somebody else's, with a hold next to it": (s) => {
      s.h.host.editQueueEntry(s.pr.ref, { enqueuedBy: { login: "bob", id: "u-bob" } });
      s.h.host.editPr(s.pr.ref, { body: HELD });
    },
    "cannot be taken out": (s) => s.h.host.fail("mergeQueue.dequeue", "forbidden"),
  };
  for (const [what, stays] of Object.entries(STAYS)) {
    it(`an off whose event was lost gets its job, once, when the entry ${what}`, async () => {
      const s = scene();
      await s.merge();
      stays(s);
      const { id } = s.h.host.addComment({ kind: "pr", ...s.pr.ref }, MONA, "bot:off");
      const jobs = new Map<string, unknown>();
      for (let look = 0; look < 3; look += 1) {
        const { queued } = await s.merge();
        assert.equal(merges(queued).length, 1, "the entry is still followed");
        const found = queued.filter((job) => job.kind === "comment");
        for (const job of found) jobs.set(job.id, job.payload["commentId"]);
      }
      assert.deepEqual([...jobs.values()], [id]);
      assert.notEqual(await s.queue(), null);
    });
  }

  it("does not take out an entry that appears between the look and the request", async () => {
    const s = scene();
    await s.merge();
    s.h.host.editPr(s.pr.ref, { body: HELD });
    const reserve = s.h.effects.reserve.bind(s.h.effects);
    s.h.effects.reserve = (...args) => {
      s.h.host.editQueueEntry(s.pr.ref, {
        id: "entry-other",
        enqueuedBy: { login: "bob", id: "u-bob" },
      });
      return reserve(...args);
    };
    await s.merge();
    assert.equal(s.sent("mergeQueue.dequeue"), 0);
    assert.notEqual(await s.queue(), null);
  });

  it("a rate limit is waited for until its reset, and the entry stays", async () => {
    const s = scene();
    await s.merge();
    const reset = new Date(s.h.clock.now().getTime() + 90_000);
    const history = s.h.holds.history.bind(s.h.holds);
    s.h.holds.history = () => Promise.reject(new RateLimited("rate limit", "secondary", reset));
    for (let i = 0; i < 5; i += 1) {
      const { job, queued } = await s.merge();
      assert.equal(job.outcome?.reason, "hold-unreadable");
      assert.deepEqual(merges(queued)[0]?.availableAt, reset);
      s.h.clock.advance(10_000);
    }
    assert.notEqual(await s.queue(), null);
    s.h.holds.history = history;
    assert.equal((await s.merge()).job.outcome?.reason, "merge-queued");
  });

  it("a rate limit that lasts longer than five minutes counts as a hold", async () => {
    const s = scene();
    await s.merge();
    const start = s.h.clock.now().getTime();
    const reset = new Date(start + 3_600_000);
    s.h.holds.history = () => Promise.reject(new RateLimited("rate limit", "primary", reset));
    const first = await s.merge();
    const [next] = merges(first.queued);
    assert.equal(next?.availableAt.getTime(), start + 5 * 60_000, "not an hour");
    s.h.clock.advance(5 * 60_000);
    const { job } = await s.merge();
    assert.equal(job.outcome?.reason, "hold-unreadable");
    assert.equal(await s.queue(), null);
  });

  const told = (jobs: readonly Job[]): unknown[] =>
    jobs.filter((job) => job.kind === "run.notice").map((job) => job.payload["reason"]);

  it("a held pull request that does not leave the queue is told of after two minutes, and tried on", async () => {
    for (const hold of [HELD, "unreadable"]) {
      const s = scene();
      await s.merge();
      if (hold === HELD) s.h.host.editPr(s.pr.ref, { body: hold });
      else {
        s.h.holds.history = () => Promise.reject(new HostError("forbidden", "no access"));
        for (let i = 0; i < 2; i += 1) {
          await s.merge();
          s.h.clock.advance(2_000);
        }
      }
      s.h.host.fail("mergeQueue.dequeue", "forbidden");
      const reasons: unknown[][] = [];
      for (let minute = 0; minute < 4; minute += 1) {
        const { queued } = await s.merge();
        reasons.push(told(queued));
        assert.equal(merges(queued).length, 1, "Hail keeps trying");
        s.h.clock.advance(60_000);
      }
      assert.deepEqual(reasons, [[], [], ["held-not-left"], ["held-not-left"]]);
      assert.equal(
        s.h.metrics.filter((line) => line.startsWith("hail_merge_queue_not_left_total")).length,
        4,
      );
    }
  });

  const BROKEN = ["mergeQueue.entry", "checks.atCommit"] as const;
  for (const op of BROKEN) {
    it(`an entry is followed on while ${op} fails, with one notice after half an hour`, async () => {
      const s = scene();
      await s.merge();
      s.h.host.fail(op, "transient");
      for (let look = 0; look < 6; look += 1) {
        const { job, queued } = await s.merge();
        assert.equal(job.state, "done", "a failed job would run out of attempts");
        assert.equal(merges(queued).length, 1);
        assert.deepEqual(told(queued), []);
        s.h.clock.advance(5 * 60_000);
      }
      assert.deepEqual(told((await s.merge()).queued), ["queue-entry-unreadable"]);
      // Readable again: the clock starts over.
      s.h.host.clearFailures();
      assert.equal((await s.merge()).job.outcome?.reason, "merge-queued");
      s.h.host.fail(op, "transient");
      assert.deepEqual(told((await s.merge()).queued), []);
    });
  }

  it("does not call a merge that was faster a hold", async () => {
    const s = scene();
    await s.merge();
    s.h.host.editPr(s.pr.ref, { body: HELD });
    const reserve = s.h.effects.reserve.bind(s.h.effects);
    s.h.effects.reserve = async (threadKey, kind, ...rest) => {
      if (kind !== DEQUEUE_EFFECT) return reserve(threadKey, kind, ...rest);
      await s.h.host.prs.merge(s.pr.ref, { method: "squash", expectedHead: s.pr.headSha });
      s.h.host.setQueueState(s.pr.ref, null);
      return reserve(threadKey, kind, ...rest);
    };
    assert.equal((await s.merge()).job.outcome?.reason, "merge-queue-unknown");
    assert.equal((await s.merge()).job.outcome?.reason, "merged");
  });

  it("is looked at now also when the edit brings other work with it", async () => {
    const s = scene();
    await s.merge();
    s.h.host.editPr(s.pr.ref, { body: HELD });
    s.h.host.pushHead(s.pr.ref);
    const { queued } = await s.h.run(s.h.jobFor("pr.edited", s.pr.ref));
    const looks = merges(queued).filter((job) => job.payload["execute"] === true);
    assert.deepEqual(
      looks.map((job) => job.payload["headSha"]),
      [s.pr.headSha],
    );
    assert.ok(queued.length > looks.length, "and the new head gets its own step");
  });

  it("is looked at now, not at the next planned look: after a comment and after an edit", async () => {
    for (const how of ["comment", "edit"] as const) {
      const s = scene();
      await s.h.run(s.h.jobFor("pr.labeled", s.pr.ref));
      s.h.clock.advance(60_000);
      await s.merge();
      const queuedJobs = async (): Promise<Job[]> =>
        merges(await s.h.store.list({ states: ["queued"] }));
      const planned = (await queuedJobs())[0]?.availableAt.getTime() ?? 0;
      assert.ok(planned > s.h.clock.now().getTime());
      if (how === "comment") {
        const target = { kind: "pr" as const, ...s.pr.ref };
        const { id } = s.h.host.addComment(target, MONA, "bot:hold-merge");
        await s.h.run(s.h.jobFor("comment", s.pr.ref, { commentId: id }));
      } else {
        s.h.host.editPr(s.pr.ref, { body: HELD });
        await s.h.run(s.h.jobFor("pr.edited", s.pr.ref));
      }
      const next = await queuedJobs();
      assert.equal(next.length, 1, how);
      assert.equal(next[0]?.payload["execute"], true, how);
      assert.ok((next[0]?.availableAt.getTime() ?? planned) <= s.h.clock.now().getTime(), how);
    }
  });
});
