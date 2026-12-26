import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { PullRequest, QueueRemoval } from "../../../src/forge/types.js";
import { thrownOutByQueue } from "../../../src/pipeline/handlers/queueGone.js";
import { BOB, MONA } from "./harness.js";
import { createStageHarness } from "./stageHarness.js";
import type { StageHarness } from "./stageHarness.js";

const BY = { id: "u-mona", login: "mona" };
const HELD = "Adds a widget.\n\nbot:hold-merge until Friday";

interface Scene {
  readonly h: StageHarness;
  readonly pr: PullRequest;
  readonly labels: PullRequest["labels"];
  /** Runs one merge job, as the gate's pass or without it, and returns its reason. */
  look(execute?: boolean): Promise<string | undefined>;
}

/** Hail queued the head, and (with `gone`) the queue threw it out before Hail looked again. */
async function thrownOut(gone = true): Promise<Scene> {
  const h = createStageHarness({ stages: { internal: "off", external: "off" } });
  h.permissions.setPermission("u-bob", "write");
  h.mergeConfig = { ...h.mergeConfig, mode: "queue" };
  const pr = h.addOptedInPr();
  const labels = [...pr.labels];
  h.host.enableMergeQueue(pr.ref.repo, pr.baseBranch);
  const key = h.threadKey(pr.ref);
  const look = async (execute = true): Promise<string | undefined> => {
    await h.store.supersedeQueued(key, "test", ["run.merge", "run.notice"]);
    const payload = { headSha: pr.headSha, ...(execute ? { execute } : {}) };
    const { job } = await h.run(
      h.jobFor("run.merge", pr.ref, payload, execute ? "execute" : "gate"),
    );
    return job.outcome?.reason;
  };
  await h.run(h.jobFor("pr.labeled", pr.ref));
  assert.equal(await look(), "merge-enqueued");
  h.clock.advance(60_000);
  if (gone) h.host.setQueueState(pr.ref, null);
  return { h, pr, labels, look };
}

/** How a stop begins, and how it ends. */
const STOPS: Readonly<Record<string, (s: Scene, on: boolean) => unknown>> = {
  "a hold": async ({ h, pr }, on) => {
    h.host.editPr(pr.ref, { body: on ? HELD : "Adds a widget." });
    const key = h.threadKey(pr.ref);
    if (!on) for (const { id } of await h.holds.active(key)) await h.holds.lift(key, id, BY);
  },
  "a request for changes": ({ h, pr }, on) =>
    h.host.addReview(pr.ref, { author: BOB, state: on ? "changes_requested" : "approved" }),
  "the kill switch": ({ h }, on) => {
    h.world.killSwitch = on;
  },
  "a removed label": ({ h, pr, labels }, on) =>
    h.host.editPr(pr.ref, { labels: on ? [] : labels }, MONA),
  "shadow mode": ({ h }, on) => {
    h.mode = on ? "shadow" : "live";
  },
};

const sent = ({ h }: Scene, op: string): number =>
  h.host.writes().filter((call) => call.op === op).length;

describe("a head the merge queue threw out just before a stop", () => {
  for (const [what, set] of Object.entries(STOPS)) {
    it(`${what}: is not queued again when the stop is over, until a person asks`, async () => {
      const s = await thrownOut();
      await set(s, true);
      await s.look();
      await set(s, false);
      const reasons: unknown[] = [];
      for (let round = 0; round < 3; round += 1) {
        await s.look(false);
        reasons.push(await s.look());
      }
      assert.deepEqual(reasons, Array(3).fill("queue-failed-at-head"), "with its notice");
      assert.equal(sent(s, "mergeQueue.enqueue"), 1);
      assert.equal(sent(s, "mergeQueue.dequeue"), 0);

      const { id } = s.h.host.addComment({ kind: "pr", ...s.pr.ref }, MONA, "bot:retry");
      await s.h.run(s.h.jobFor("comment", s.pr.ref, { commentId: id }, id));
      assert.equal(await s.look(), "merge-enqueued");
    });

    it(`${what}: an entry Hail took out itself is queued again`, async () => {
      const s = await thrownOut(false);
      await set(s, true);
      await s.look();
      assert.equal(sent(s, "mergeQueue.dequeue"), 1);
      await set(s, false);
      await s.look(false);
      assert.equal(await s.look(), "merge-enqueued");
    });
  }

  it("pointed at another base branch meanwhile, it is queued there", async () => {
    const s = await thrownOut();
    s.h.world.baseBranches = ["release"];
    s.h.host.enableMergeQueue(s.pr.ref.repo, "release");
    s.h.host.editPr(s.pr.ref, { baseBranch: "release" });
    assert.equal(await s.look(), "base-changed");
    await s.look(false);
    assert.equal(await s.look(), "merge-enqueued");
  });

  for (const [reason, enqueued] of [
    ["checks-failed", 1],
    ["manual", 2],
  ] as const) {
    it(`closed during a stop, removed as "${reason}", and opened again: sent ${String(enqueued)}x`, async () => {
      const s = await thrownOut();
      const at = s.h.clock.now().toISOString();
      s.h.host.setQueueRemoval(s.pr.ref, { at, reason });
      s.h.host.editPr(s.pr.ref, { state: "closed" });
      s.h.world.killSwitch = true;
      await s.look();
      s.h.world.killSwitch = false;
      s.h.host.editPr(s.pr.ref, { state: "open" });
      await s.look(false);
      await s.look();
      assert.equal(sent(s, "mergeQueue.enqueue"), enqueued);
    });
  }

  it("the code host's record decides when something else explains that the entry is gone", () => {
    const at = "2026-01-01T12:00:00Z";
    const removal = (reason: QueueRemoval["reason"], when = "2026-01-01T12:05:00Z") =>
      ({ at: when, reason }) as const;
    for (const [explained, found, thrown] of [
      [true, null, false],
      [true, removal("manual"), false],
      [true, removal("checks-failed", "2026-01-01T11:00:00Z"), false],
      [true, removal("checks-failed"), true],
      [true, removal("checks-timed-out"), true],
      [true, removal("conflict"), true],
      [true, removal("unknown"), true],
      [true, "unreadable", true],
      [false, null, true],
      [false, removal("manual"), true],
    ] as const) {
      assert.equal(
        thrownOutByQueue(explained, found, at),
        thrown,
        JSON.stringify([explained, found]),
      );
    }
  });
});
