import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { MERGE_EFFECT, mergeWaitLimit } from "../../../src/pipeline/handlers/mergeIo.js";
import { postOnce } from "../../../src/pipeline/handlers/post.js";
import type { PostResult } from "../../../src/pipeline/handlers/post.js";
import type { MergeConfig } from "../../../src/pipeline/merge/types.js";
import type { FakeOp } from "../../fakes/fakeCodeHost.js";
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

  it("is not sent when the ownership changes or cannot be told", async () => {
    const s = waiting();
    s.whileWaiting(() => (s.h.epoch += 1));
    await s.merge();
    assert.deepEqual([s.sent(), await s.row()], [0, null]);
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
    const lease = { jobId: "1", workerId: "host-a:1:g1", attempt: 1 };
    const result = await postOnce(s.h.deps, { lease }, scope, {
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
