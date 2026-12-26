import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { Job, JsonObject } from "../../../src/core/types.js";
import type { ConsentPolicy, PullRequest } from "../../../src/forge/types.js";
import { MERGE_EFFECT } from "../../../src/pipeline/handlers/mergeIo.js";
import { MONA } from "./harness.js";
import type { RunReport } from "./harness.js";
import { createStageHarness } from "./stageHarness.js";
import type { StageHarness } from "./stageHarness.js";

interface Scene {
  readonly h: StageHarness;
  readonly pr: PullRequest;
  readonly key: string;
  /** Runs the job that follows the entry. */
  look(more?: JsonObject): Promise<RunReport>;
  queued(): Promise<boolean>;
  sent(op: string): number;
}

function say(h: StageHarness, pr: PullRequest, body: string): Promise<RunReport> {
  h.clock.advance(60_000);
  const { id } = h.host.addComment({ kind: "pr", ...pr.ref }, MONA, body);
  return h.run(h.jobFor("comment", pr.ref, { commentId: id }, id));
}

/** A pull request that Hail put into the merge queue a minute ago. */
async function inQueue(
  epoch?: () => number,
  consent?: ConsentPolicy,
  first = "merge-enqueued",
  arrange?: (h: StageHarness, pr: PullRequest) => void,
): Promise<Scene> {
  const settings = consent === undefined ? {} : { settings: { consent } };
  const off = { internal: "off", external: "off" } as const;
  const h = createStageHarness({ stages: off, ...settings }, (own) => ({
    mayAct: () => Promise.resolve({ allowed: true, epoch: epoch?.() ?? own.epoch }),
  }));
  h.mergeConfig = { ...h.mergeConfig, mode: "queue" };
  const pr = h.addOptedInPr();
  h.host.enableMergeQueue(pr.ref.repo, pr.baseBranch);
  await (consent === undefined ? h.run(h.jobFor("pr.labeled", pr.ref)) : say(h, pr, "bot:on"));
  const key = h.threadKey(pr.ref);
  const s: Scene = {
    h,
    pr,
    key,
    look: async (more = {}) => {
      // The harness claims the oldest job of the kind: set aside what the last run queued for it.
      await h.store.supersedeQueued(key, "test", ["run.merge", "run.notice"]);
      const payload = { headSha: pr.headSha, execute: true, ...more };
      return h.run(h.jobFor("run.merge", pr.ref, payload, "execute"));
    },
    queued: async () => (await h.host.need("mergeQueue").entry(pr.ref)) !== null,
    sent: (op) => h.host.writes().filter((call) => call.op === op).length,
  };
  arrange?.(h, pr);
  assert.equal((await s.look()).job.outcome?.reason, first);
  h.clock.advance(60_000);
  return s;
}

/** Asserts that the only queued job looks at the entry now. */
async function looksNow(s: Scene): Promise<void> {
  const [job, ...others] = await s.h.store.list({ states: ["queued"] });
  assert.deepEqual([job?.kind, others.length], ["run.merge", 0]);
  assert.equal(job?.payload["headSha"], s.pr.headSha);
  assert.ok((job?.availableAt.getTime() ?? Infinity) <= s.h.clock.now().getTime());
}

/** Hail queued the pull request, the answer got lost, and the read after it failed too. */
function unanswered(): Promise<Scene> {
  return inQueue(undefined, undefined, "merge-unconfirmed", (h, pr) => {
    const mark = h.effects.markAttempted.bind(h.effects);
    h.effects.markAttempted = async (...args) => {
      h.effects.markAttempted = mark;
      const marked = await mark(...args);
      // The request arrives, and Hail sees only failures.
      await h.host.need("mergeQueue").enqueue(pr.ref, pr.headSha);
      h.host.whenSent("mergeQueue.enqueue", () => {
        h.host.fail("mergeQueue.enqueue", "transient", { times: 1 });
        h.host.fail("prs.get", "transient", { times: 1 });
      });
      return marked;
    };
  });
}

const unlabel = (s: Scene): unknown => s.h.host.editPr(s.pr.ref, { labels: [] });
const STOPS: Readonly<Record<string, (s: Scene) => unknown>> = {
  "no-consent": unlabel,
  shadow: (s) => (s.h.mode = "shadow"),
  "kill-switch": (s) => (s.h.world.killSwitch = true),
};
const kinds = (jobs: readonly Job[]): string[] => jobs.map((job) => job.kind);
const row = (s: Scene): Promise<{ state: string; detail: JsonObject | null } | null> =>
  s.h.effects.get(s.key, MERGE_EFFECT, s.pr.headSha);

describe("Hail's entry in the merge queue after a stop", () => {
  for (const [reason, stop] of Object.entries(STOPS)) {
    it(`${reason}: is taken out, and that is the only write`, async () => {
      const s = await inQueue();
      const before = s.h.host.writes().length;
      await stop(s);
      const { job, queued } = await s.look();
      assert.equal(job.outcome?.reason, reason);
      assert.equal(await s.queued(), false);
      assert.deepEqual(
        s.h.host
          .writes()
          .slice(before)
          .map((call) => call.op),
        ["mergeQueue.dequeue"],
      );
      assert.equal(await row(s), null, "the head may be queued again later");
      assert.deepEqual(kinds(queued), reason === "no-consent" ? [] : ["run.merge"]);
    });

    it(`${reason}: an entry whose request was never answered is taken out too`, async () => {
      const s = await unanswered();
      assert.equal((await row(s))?.state, "attempted");
      await stop(s);
      assert.equal((await s.look()).job.outcome?.reason, reason);
      assert.equal(s.sent("mergeQueue.dequeue"), 1);
      assert.equal(await s.queued(), false);
    });

    it(`${reason}: a person's entry after an unanswered request stays`, async () => {
      const s = await unanswered();
      s.h.host.editQueueEntry(s.pr.ref, { enqueuedBy: { login: "bob", id: "u-bob" } });
      await stop(s);
      await s.look();
      assert.equal(s.sent("mergeQueue.dequeue"), 0);
      assert.equal(await s.queued(), true);
    });

    it(`${reason}: somebody else's entry and one of unknown origin stay`, async () => {
      for (const change of [
        { enqueuedBy: { login: "bob", id: "u-bob" } },
        { enqueuedBy: { login: "hail-bot[bot]" } },
        { enqueuedBy: undefined },
        { id: "entry-other" },
      ]) {
        const s = await inQueue();
        s.h.host.editQueueEntry(s.pr.ref, change);
        await stop(s);
        await s.look();
        assert.equal(s.sent("mergeQueue.dequeue"), 0);
        assert.equal(await s.queued(), true);
      }
    });

    it(`${reason}: a lease that cannot be read ends the job before the request, and it runs again`, async () => {
      const s = await inQueue();
      await stop(s);
      const heartbeat = s.h.store.heartbeat.bind(s.h.store);
      s.h.store.heartbeat = () => Promise.reject(new Error("connection refused"));
      const { result } = await s.look();
      assert.equal(result, "retry");
      assert.equal(s.sent("mergeQueue.dequeue"), 0);
      assert.ok(!s.h.log.names().includes("merge.queue_leave_failed"));
      assert.ok(!s.h.log.names().includes("effect.after_stop"), "nothing is logged as sent");
      s.h.store.heartbeat = heartbeat;
      await s.look();
      assert.equal(await s.queued(), false, "the next look takes it out");
    });

    it(`${reason}: a merge that was faster is recorded as a merge`, async () => {
      const s = await inQueue();
      await s.h.host.prs.merge(s.pr.ref, { method: "squash", expectedHead: s.pr.headSha });
      s.h.host.setQueueState(s.pr.ref, null);
      await stop(s);
      const { job, queued } = await s.look();
      assert.equal(job.outcome?.reason, "merged");
      assert.equal((await row(s))?.detail?.["state"], "merged");
      assert.deepEqual(queued, []);
      assert.equal(s.sent("mergeQueue.dequeue"), 0);
    });

    it(`${reason}: a removal that keeps failing is told after two minutes and tried again`, async () => {
      const s = await inQueue();
      await stop(s);
      s.h.host.fail("mergeQueue.dequeue", "forbidden");
      const reasons: unknown[][] = [];
      for (let i = 0; i < 4; i += 1) {
        const { job, queued } = await s.look();
        assert.equal(job.outcome?.reason, "queue-not-left");
        assert.ok(kinds(queued).includes("run.merge"), "Hail keeps trying");
        const told = queued.filter((other) => other.kind === "run.notice");
        reasons.push(told.map((other) => other.payload["reason"]));
        s.h.clock.advance(60_000);
      }
      assert.deepEqual(reasons, [[], [], ["queue-not-left"], ["queue-not-left"]]);
      const metric = `hail_merge_queue_not_left_total{reason=${reason}}`;
      assert.equal(s.h.metrics.filter((line) => line === metric).length, 4, "the operator sees it");
      assert.ok(s.sent("mergeQueue.dequeue") + s.h.host.callsTo("mergeQueue.dequeue").length > 1);
      assert.equal((await row(s))?.detail?.["state"], "requested");
    });
  }

  /** Makes consent or the kill switch unreadable, and returns what makes it readable again. */
  const UNREADABLE: Readonly<Record<string, (s: Scene) => () => void>> = {
    consent: (s) => {
      s.h.host.fail("prs.get", "transient");
      return () => s.h.host.clearFailures();
    },
    "the kill switch": (s) => {
      const broken = (): never => {
        throw new Error("connection refused");
      };
      Object.defineProperty(s.h.world, "killSwitch", { get: broken, configurable: true });
      return () => Object.defineProperty(s.h.world, "killSwitch", { value: false });
    },
  };
  for (const [what, breakIt] of Object.entries(UNREADABLE)) {
    it(`${what} that cannot be read counts as a stop after two minutes`, async () => {
      const s = await inQueue();
      const start = s.h.clock.now().getTime();
      const repair = breakIt(s);
      for (const seconds of [2, 2, 4, 8, 16, 32, 56]) {
        const { job, queued } = await s.look();
        assert.equal(job.outcome?.reason, "stop-unreadable");
        assert.equal(await s.queued(), true, "still there while it is read again");
        const next = queued[0]?.availableAt.getTime() ?? Infinity;
        assert.equal(next - s.h.clock.now().getTime(), seconds * 1_000);
        s.h.clock.advance(seconds * 1_000);
      }
      assert.equal(s.h.clock.now().getTime() - start, 120_000);
      await s.look();
      assert.equal(await s.queued(), false);
      assert.equal(s.sent("mergeQueue.dequeue"), 1);

      repair();
      // Where the pull request itself was unreadable, one more look proves that it was not merged.
      if (await row(s)) assert.equal((await s.look()).job.outcome?.reason, "lifted");
      assert.equal(await row(s), null);
      assert.equal((await s.look({ execute: false })).job.outcome?.reason, "gate-pass");
      assert.equal((await s.look()).job.outcome?.reason, "merge-enqueued");
    });

    it(`${what} that can be read again in time leaves the entry where it is`, async () => {
      const s = await inQueue();
      const repair = breakIt(s);
      await s.look();
      repair();
      const { job } = await s.look();
      assert.equal(job.outcome?.reason, "merge-queued");
      assert.equal(await s.queued(), true);
    });
  }

  it("consent the code host refuses to show counts as a stop within seconds", async () => {
    const s = await inQueue();
    s.h.host.fail("prs.get", "forbidden");
    for (let read = 0; read < 2; read += 1) {
      assert.equal((await s.look()).job.outcome?.reason, "stop-unreadable");
      assert.equal(await s.queued(), true);
      s.h.clock.advance(2_000);
    }
    await s.look();
    assert.equal(await s.queued(), false);
  });

  for (const [reason, stop] of Object.entries(STOPS)) {
    it(`${reason}: a new head that a person queued stays`, async () => {
      const s = await inQueue();
      s.h.host.setQueueState(s.pr.ref, null);
      const next = s.h.host.pushHead(s.pr.ref);
      await s.h.host.need("mergeQueue").enqueue(s.pr.ref, next);
      s.h.host.editQueueEntry(s.pr.ref, { enqueuedBy: { login: "bob", id: "u-bob" } });
      await stop(s);
      await s.look();
      assert.equal(s.sent("mergeQueue.dequeue"), 0);
      assert.equal(await s.queued(), true);
    });
  }

  it("a rate limit on consent is waited for, but no longer than five minutes", async () => {
    const s = await inQueue();
    const start = s.h.clock.now().getTime();
    s.h.host.rateLimit("prs.get", new Date(start + 3_600_000));
    const { job, queued } = await s.look();
    assert.equal(job.outcome?.reason, "stop-unreadable");
    assert.equal(queued[0]?.availableAt.getTime(), start + 5 * 60_000);
    assert.equal(await s.queued(), true);
    s.h.clock.advance(5 * 60_000);
    await s.look();
    assert.equal(await s.queued(), false);
  });

  it("an instance that lost the repository writes nothing", async () => {
    let epoch = 1;
    let reads = 0;
    const s = await inQueue(() => {
      reads += 1;
      return reads > 1 ? epoch : 1;
    });
    unlabel(s);
    reads = 0;
    epoch = 2;
    const { job } = await s.look();
    assert.equal(job.outcome?.reason, "not-owned");
    assert.equal(await s.queued(), true);
    assert.equal(s.sent("mergeQueue.dequeue"), 0);
  });

  it("writes that are off stay off", async () => {
    const s = await inQueue();
    s.h.mode = "off";
    await s.look();
    assert.equal(s.sent("mergeQueue.dequeue"), 0);
  });

  it("a removed label looks at once, whatever the head is by then", async () => {
    for (const push of [false, true]) {
      const s = await inQueue();
      if (push) s.h.host.pushHead(s.pr.ref);
      unlabel(s);
      await s.h.run(s.h.jobFor("pr.unlabeled", s.pr.ref));
      await looksNow(s);
    }
  });

  it("a removed label looks at once at an entry whose request was never answered", async () => {
    const s = await unanswered();
    unlabel(s);
    await s.h.run(s.h.jobFor("pr.unlabeled", s.pr.ref));
    await looksNow(s);
  });

  it("an `off` command looks at once", async () => {
    const s = await inQueue(undefined, { mode: "command", on: "bot:on", off: "bot:off" });
    await say(s.h, s.pr, "bot:off");
    await looksNow(s);
  });
});
