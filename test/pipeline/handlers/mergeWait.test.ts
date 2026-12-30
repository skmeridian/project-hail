import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { HandlerContext } from "../../../src/core/types.js";
import {
  LAST_LOOK_MS,
  MERGE_EFFECT,
  mergeWaitLimit,
} from "../../../src/pipeline/handlers/mergeIo.js";
import { postOnce } from "../../../src/pipeline/handlers/post.js";
import type { PostResult } from "../../../src/pipeline/handlers/post.js";
import { HostError } from "../../../src/forge/types.js";
import type { MergeConfig } from "../../../src/pipeline/merge/types.js";
import type { FakeOp } from "../../fakes/fakeCodeHost.js";
import { ON_MAIN } from "../../fakes/reviewedBase.js";
import { voidStops } from "../../../src/pipeline/handlers/startOver.js";
import { BOT, MONA } from "./harness.js";
import { createStageHarness } from "./stageHarness.js";

const by = { id: "7001", login: "alice" };

/** A merge job whose request waits behind others; `change` happens meanwhile. */
function waiting(config: Partial<MergeConfig> = {}) {
  const h = createStageHarness({ stages: { internal: "off", external: "off" } });
  h.mergeConfig = { ...h.mergeConfig, ...config };
  const pr = h.addOptedInPr();
  const key = h.threadKey(pr.ref);
  if (config.mode === "queue") h.host.enableMergeQueue(pr.ref.repo, pr.baseBranch);
  const op: FakeOp = config.mode === "queue" ? "mergeQueue.enqueue" : "prs.merge";
  const merge = async () => {
    await h.store.supersedeQueued(key, "test", ["run.merge", "run.notice"]);
    return h.run(h.jobFor("run.merge", pr.ref, { headSha: pr.headSha, execute: true }, "execute"));
  };
  return {
    ...{ h, pr, key, merge },
    whileWaiting: (change: () => unknown): void => {
      h.host.whileWaiting(op, change);
    },
    sent: () => h.host.writes().filter((call) => call.op === op).length,
    row: () => h.effects.get(key, MERGE_EFFECT, pr.headSha),
  };
}
type Waiting = ReturnType<typeof waiting>;

/** Runs `change` once, while the kill switch is read: after the first question for the owner. */
function duringLook(s: Waiting, change: () => unknown): void {
  let done = false;
  Object.defineProperty(s.h.world, "killSwitch", {
    get: () => {
      if (!done) {
        done = true;
        change();
      }
      return false;
    },
  });
}

const CHANGES: readonly (readonly [string, string, (s: Waiting) => unknown])[] = [
  ["a hold", "hold", (s) => s.h.holds.place(s.key, "comment:9", "held by command", by)],
  [
    "a hold in the description",
    "hold",
    (s) => s.h.host.editPr(s.pr.ref, { body: "bot:hold-merge" }),
  ],
  ["a full stop", "no-consent", (s) => s.h.holds.place(s.key, "stop:9", "off by command", by)],
  ["the end of the opt-in", "no-consent", (s) => s.h.host.editPr(s.pr.ref, { labels: [] })],
  ["the kill switch", "kill-switch", (s) => (s.h.world.killSwitch = true)],
  ["a person's not now", "not-now", (s) => s.h.mergeLine.given.set(s.key, null)],
  ["a check that turns red", "facts-changed", (s) => (s.h.world.checks = "red")],
  [
    "a review that asks for changes",
    "facts-changed",
    (s) => s.h.host.addReview(s.pr.ref, { author: MONA, state: "changes_requested", body: "No." }),
  ],
  [
    "a new review thread",
    "facts-changed",
    (s) => s.h.host.addThread(s.pr.ref, { author: MONA, body: "This leaks." }),
  ],
  ["a long wait", "merge-waited", (s) => s.h.clock.advance(mergeWaitLimit(0) + 1)],
];

describe("a merge that waits for its turn", () => {
  for (const mode of ["direct", "queue"] as const) {
    for (const [name, reason, change] of CHANGES) {
      it(`${mode}: is not sent after ${name}, and the head can be merged later`, async () => {
        const s = waiting({ mode });
        s.whileWaiting(() => change(s));
        const { job } = await s.merge();
        assert.equal(job.outcome?.reason, reason);
        assert.equal(s.sent(), 0);
        assert.equal(await s.row(), null, "nothing was sent, so nothing has to be settled");
      });
    }

    for (const stricter of ["off", "shadow"] as const) {
      it(`${mode}: is not sent when the mode turns ${stricter}`, async () => {
        const s = waiting({ mode });
        s.whileWaiting(() => (s.h.mode = stricter));
        const { result } = await s.merge();
        assert.equal(s.sent(), 0);
        assert.equal(result, "retry", "the job plans again in the mode that holds now");
        assert.equal(await s.row(), null);
      });
    }
  }

  it("looks again later each time a condition changes, and after five times says once which", async () => {
    const s = waiting();
    const flips = async () => {
      s.h.world.checks = "green";
      s.whileWaiting(() => (s.h.world.checks = "red"));
      return s.merge();
    };
    const delays: number[] = [];
    for (let time = 1; time < 5; time += 1) {
      const { job, queued } = await flips();
      assert.equal(job.outcome?.reason, "facts-changed");
      assert.deepEqual(
        queued.map(({ kind }) => kind),
        ["run.merge"],
      );
      delays.push(((queued[0]?.availableAt.getTime() ?? 0) - s.h.clock.now().getTime()) / 60_000);
    }
    assert.deepEqual(
      delays.map((minutes) => Math.max(0, Math.round(minutes))),
      [0, 1, 2, 3],
    );
    const { job, queued } = await flips();
    assert.equal(job.outcome?.reason, "facts-changed-often");
    assert.deepEqual(
      queued.map(({ kind }) => kind),
      ["run.notice"],
    );
    assert.match(JSON.stringify(queued[0]?.payload), /checks-/u, "it names what kept changing");
    assert.equal(s.sent(), 0);

    // A person's retry starts the count again.
    await voidStops(s.h.deps, s.key, s.pr.headSha, false);
    assert.equal((await flips()).job.outcome?.reason, "facts-changed");
  });

  it("is sent although Hail and others wrote comments that decide nothing meanwhile", async () => {
    const s = waiting();
    s.whileWaiting(() => {
      s.h.host.addComment({ kind: "pr", ...s.pr.ref }, BOT, "The review passed.");
      s.h.host.addComment({ kind: "pr", ...s.pr.ref }, MONA, "Nice.");
    });
    assert.equal((await s.merge()).job.outcome?.reason, "merged");
  });

  it("is not sent when the ownership changes or cannot be told", async () => {
    const s = waiting();
    s.whileWaiting(() => (s.h.epoch += 1));
    await s.merge();
    assert.deepEqual([s.sent(), await s.row()], [0, null]);
  });

  it("reads nothing further when the ownership is already lost at the start of the last look", async () => {
    const s = waiting();
    let listed = 0;
    s.whileWaiting(() => {
      listed = s.h.host.callsTo("comments.list").length;
      s.h.epoch += 1;
    });
    await s.merge();
    assert.deepEqual([s.sent(), await s.row()], [0, null]);
    assert.equal(s.h.host.callsTo("comments.list").length, listed);
  });

  it("is not sent when the look fails, and is tried again", async () => {
    const s = waiting();
    s.whileWaiting(() => {
      s.h.host.fail("comments.list", "transient", { times: 1 });
    });
    const { result } = await s.merge();
    assert.deepEqual([result, s.sent(), await s.row()], ["retry", 0, null]);
    assert.equal((await s.merge()).job.outcome?.reason, "merged");
  });

  for (const mode of ["direct", "queue"] as const) {
    it(`${mode}: is tried again when something fails before the request left`, async () => {
      const s = waiting({ mode });
      // The first read of the queue's entry, or the credential of the request.
      s.whileWaiting(() => {
        throw new HostError("transient", "bad gateway", 502);
      });
      const { result } = await s.merge();
      assert.deepEqual([result, s.sent(), await s.row()], ["retry", 0, null]);
      await s.merge();
      assert.equal(s.sent(), 1, "sent exactly once");
    });
  }

  it("is not sent when the look takes too long, or ends too late", async () => {
    for (const [ms, reason] of [
      [LAST_LOOK_MS, undefined],
      [LAST_LOOK_MS - 1, "merge-waited"],
    ] as const) {
      const s = waiting();
      s.whileWaiting(() => {
        s.h.clock.advance(mergeWaitLimit(0) - LAST_LOOK_MS + 2);
        duringLook(s, () => {
          s.h.clock.advance(ms);
        });
      });
      const { result, job } = await s.merge();
      assert.deepEqual([s.sent(), await s.row()], [0, null]);
      if (reason === undefined) assert.equal(result, "retry");
      else assert.equal(job.outcome?.reason, reason);
    }
  });

  it("asks for the claim and the owner after the look, not only before it", async () => {
    for (const lose of [
      (s: Waiting) => (s.h.store.heartbeat = () => Promise.resolve(false)),
      (s: Waiting) => (s.h.epoch += 1),
    ]) {
      const s = waiting();
      s.whileWaiting(() => {
        duringLook(s, () => lose(s));
      });
      await s.merge();
      assert.equal(s.sent(), 0);
    }
  });

  it("looks up no history again: neither a commit this head has nor one it does not", async () => {
    const s = waiting();
    s.h.stages = { internal: "required", external: "off" };
    s.h.gateConfig = { ...s.h.gateConfig, internalReview: "required" };
    await s.h.verdicts.record({
      ...{ threadKey: s.key, headSha: s.pr.headSha, source: "internal" },
      ...{ verdict: "pass", cycle: 1, detail: ON_MAIN },
    });
    const [lost, kept] = ["b".repeat(40), "c".repeat(40)] as const;
    const thread = s.h.host.addThread(s.pr.ref, {
      resolved: true,
      replies: [lost, kept].map((sha) => ({
        ...{ author: BOT, body: `Fixed in ${sha}.\nTest: test/a.test.ts`, published: true },
      })),
    });
    for (const commit of [lost, kept]) {
      await s.h.effects.record(s.key, "fix-verified", `${thread.id}:${commit}`, {
        ...{ commit, test: "test/a.test.ts", head: "d".repeat(40) },
      });
    }
    const { checkouts } = s.h.agent;
    checkouts.history = [kept];
    let before = -1;
    s.whileWaiting(() => {
      before = checkouts.acquired.length;
    });
    assert.equal((await s.merge()).job.outcome?.reason, "merged");
    assert.equal(before, 2, "each commit once, before the merge waits");
    assert.equal(checkouts.acquired.length, before, "other writes wait for the last look");
  });

  it("logs each last look with its result and how long it took, also one that took too long", async () => {
    const looks = async (change: (s: Waiting) => unknown) => {
      const s = waiting();
      s.whileWaiting(() => {
        duringLook(s, () => change(s));
      });
      await s.merge();
      // A look that took too long ends after its job.
      await new Promise((resolve) => setImmediate(resolve));
      return s.h.log.events.flatMap(({ name, fields }) =>
        name === "merge.last-look" ? [[fields?.["result"], fields?.["ms"]]] : [],
      );
    };
    assert.deepEqual(await looks((s) => s.h.clock.advance(700)), [["holds", 700]]);
    assert.deepEqual(await looks((s) => (s.h.world.checks = "red")), [["facts-changed", 0]]);
    const late = LAST_LOOK_MS + 500;
    assert.deepEqual(await looks((s) => s.h.clock.advance(late)), [["holds", late]]);
  });

  it("is sent after a short wait in which nothing changed", async () => {
    const s = waiting();
    s.whileWaiting(() => {
      s.h.clock.advance(1_000);
    });
    assert.equal((await s.merge()).job.outcome?.reason, "merged");
    assert.equal(s.sent(), 1);
  });

  for (const [name, change] of [
    ["the spacing in force", () => undefined],
    ["a spacing that narrows meanwhile", (s: Waiting) => (s.h.host.spacing = 1_000)],
  ] as const) {
    it(`may wait for ${name}, and not much longer`, async () => {
      for (const [ms, reason] of [
        [60_000, "merged"],
        [mergeWaitLimit(60_000) + 1, "merge-waited"],
      ] as const) {
        const s = waiting();
        s.h.host.spacing = 60_000;
        s.whileWaiting(() => {
          s.h.clock.advance(ms);
          change(s);
        });
        assert.equal((await s.merge()).job.outcome?.reason, reason);
      }
    });
  }

  it("is planned again a little later, and ends in one notice when it always waits too long", async () => {
    const s = waiting();
    const late = async () => {
      s.whileWaiting(() => s.h.clock.advance(mergeWaitLimit(0) + 1));
      return (await s.merge()).queued;
    };
    for (let time = 1; time < 5; time += 1) {
      const next = await late();
      assert.deepEqual(
        next.map(({ kind }) => kind),
        ["run.merge"],
      );
      assert.equal(next[0]?.availableAt.getTime(), s.h.clock.now().getTime() + 60_000);
    }
    const last = await late();
    assert.deepEqual(
      last.map(({ kind }) => kind),
      ["run.notice"],
    );
    assert.deepEqual([s.sent(), await s.row()], [0, null]);
  });

  it("is settled by reading when the code host merged and the answer never came", async () => {
    const s = waiting();
    s.h.host.fail("prs.merge", "transient", { times: 1 });
    assert.equal((await s.merge()).job.outcome?.reason, "merge-unconfirmed");
    await s.h.host.prs.merge(s.pr.ref, { method: "squash", expectedHead: s.pr.headSha });
    const sent = s.sent();
    assert.equal((await s.merge()).job.outcome?.reason, "merged");
    assert.equal(s.sent(), sent, "nothing is sent a second time");
  });
});

describe("a comment that waits for its turn", () => {
  const post = async (change: (s: Waiting) => unknown): Promise<[PostResult, number, unknown]> => {
    const s = waiting();
    s.h.host.whileWaiting("comments.post", () => change(s));
    const { repo } = s.pr.ref;
    const settings = s.h.settings;
    assert.ok(settings);
    const known = { permissions: undefined, roles: new Map(), settings, epoch: s.h.epoch };
    const scope = { host: s.h.deps.forges.get(repo.forgeId), repo, pr: s.pr.ref, ...known };
    const at = s.h.clock.now();
    const lease = { jobId: "1", workerId: "host-a:1:g1", attempt: 1 };
    const ctx: HandlerContext = {
      job: {
        id: lease.jobId,
        kind: "run.notice",
        dedupeKey: `${s.key}:test`,
        threadKey: s.key,
        payload: {},
        state: "claimed",
        attempts: 1,
        availableAt: at,
        claimedBy: lease.workerId,
        claimedAt: at,
        heartbeatAt: at,
        lastActivityAt: null,
        finishedAt: null,
        error: null,
        outcome: null,
        deliveryId: null,
        createdAt: at,
      },
      lease,
      heartbeat: () => Promise.resolve(),
      activity: () => undefined,
      log: s.h.log,
      signal: new AbortController().signal,
      clock: s.h.clock,
    };
    const result = await postOnce(s.h.deps, ctx, scope, {
      ...{ threadKey: s.key, effectKind: "test-post", effectKey: "one", body: "A notice" },
      isThisPost: ({ body }) => body === "A notice",
    });
    const posted = s.h.host.writes().filter(({ op }) => op === "comments.post").length;
    return [result, posted, await s.h.effects.get(s.key, "test-post", "one")];
  };

  it("is not posted after a full stop, the end of the opt-in or a change of owner", async () => {
    const stop = (s: Waiting) => s.h.holds.place(s.key, "stop:9", "off by command", by);
    assert.deepEqual(await post(stop), ["no-consent", 0, null]);
    assert.deepEqual(await post((s) => s.h.host.editPr(s.pr.ref, { labels: [] })), [
      "no-consent",
      0,
      null,
    ]);
    assert.deepEqual(await post((s) => (s.h.epoch += 1)), ["not-owned", 0, null]);
    assert.equal((await post(() => undefined))[0], "posted");
  });
});
