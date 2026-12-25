import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { MERGE_EFFECT, QUEUE_FAILURE_EFFECT } from "../../../src/pipeline/handlers/mergeIo.js";
import type { PullRequest } from "../../../src/forge/types.js";
import { createStageHarness } from "./stageHarness.js";
import type { StageHarness } from "./stageHarness.js";

const HELD = "Adds a widget.\n\nbot:hold-merge until Friday";

interface Scene {
  readonly h: StageHarness;
  readonly pr: PullRequest;
  readonly key: string;
  /** Runs one merge job, as the gate's pass or without it, and returns its reason. */
  look(execute?: boolean): Promise<string | undefined>;
}

/** Hail queued the head, and the queue threw it out before Hail looked again. */
async function thrownOut(): Promise<Scene> {
  const h = createStageHarness({ stages: { internal: "off", external: "off" } });
  h.mergeConfig = { ...h.mergeConfig, mode: "queue" };
  const pr = h.addOptedInPr();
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
  assert.equal(await look(), "merge-enqueued");
  h.host.setQueueState(pr.ref, null);
  return { h, pr, key, look };
}

/** How a stop begins, and how it ends. */
const STOPS: Readonly<Record<string, (s: Scene, on: boolean) => void>> = {
  "a hold": ({ h, pr }, on) => h.host.editPr(pr.ref, { body: on ? HELD : "Adds a widget." }),
  "the kill switch": ({ h }, on) => {
    h.world.killSwitch = on;
  },
  "shadow mode": ({ h }, on) => {
    h.mode = on ? "shadow" : "live";
  },
};

describe("a head the merge queue threw out just before a stop", () => {
  for (const [what, set] of Object.entries(STOPS)) {
    it(`${what}: is not queued again when the stop is over`, async () => {
      const s = await thrownOut();
      set(s, true);
      await s.look();
      set(s, false);
      for (let round = 0; round < 3; round += 1) {
        await s.look(false);
        await s.look();
      }
      const queued = s.h.host.writes().filter(({ op }) => op === "mergeQueue.enqueue").length;
      assert.equal(queued, 1, "only a new commit or a person queues it again");
      assert.notEqual(await s.h.effects.get(s.key, QUEUE_FAILURE_EFFECT, s.pr.headSha), null);
      const row = await s.h.effects.get(s.key, MERGE_EFFECT, s.pr.headSha);
      assert.notEqual(row?.detail?.["state"], "requested");
    });
  }
});
