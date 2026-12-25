import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { FINISHED_EFFECT } from "../../../src/pipeline/handlers/finished.js";
import { gateHandler } from "../../../src/pipeline/handlers/gate.js";
import type { MergeMode } from "../../../src/pipeline/merge/types.js";
import { MONA } from "./harness.js";
import { createStageHarness } from "./stageHarness.js";
import type { StageHarness } from "./stageHarness.js";

// A gate that passed where Hail does not merge used to leave no trace, so the
// next event reviewed the same commit again.

type End =
  "a person merges" | "dry run" | "shadow mode" | "no merge executor" | "auto-merge is armed";
const ENDS: readonly End[] = [
  "a person merges",
  "dry run",
  "shadow mode",
  "no merge executor",
  "auto-merge is armed",
];

function scene(end: End) {
  const h: StageHarness = createStageHarness(
    { stages: { internal: "required", external: "off" } },
    (own) => ({ verdicts: own.agent.verdicts }),
    end === "no merge executor"
      ? (stage) => ({ "run.merge": () => gateHandler(stage()) })
      : undefined,
  );
  h.gateConfig = { ...h.gateConfig, internalReview: "required", allowUnreviewed: false };
  const modes: Readonly<Record<End, MergeMode>> = {
    "a person merges": "manual",
    "dry run": "dry-run",
    "shadow mode": "direct",
    "no merge executor": "manual",
    "auto-merge is armed": "auto-merge",
  };
  const mode = modes[end];
  h.mergeConfig = { ...h.mergeConfig, mode, allowUnreviewed: false };
  if (end === "shadow mode") h.mode = "shadow";
  const pr = h.addOptedInPr(end === "auto-merge is armed" ? { autoMerge: true } : {});
  const key = h.threadKey(pr.ref);
  let events = 0;
  const reviewed = (headSha: string) =>
    h.agent.verdicts.record({
      ...{ threadKey: key, headSha, source: "internal", cycle: 1, verdict: "pass" },
      detail: { summary: "Read it.", findings: [] },
    });
  /** Delivers one event and runs every job until none is due. Returns the kinds that ran after it. */
  const event = async (kind: "pr.edited" | "pr.synchronize" | "check_suite" = "pr.edited") => {
    events += 1;
    await h.store.enqueue(h.jobFor(kind, pr.ref, {}, `event-${String(events)}`));
    const ran: string[] = [];
    for (;;) {
      const [job] = await h.store.list({ threadKey: key, states: ["queued"] });
      if (job === undefined) return ran.slice(1);
      assert.ok(ran.length < 12, ran.join(" > "));
      const { dedupeKey, payload } = job;
      await h.run({ kind: job.kind, threadKey: key, dedupeKey, payload });
      ran.push(job.kind);
    }
  };
  const posts = () =>
    h.host
      .writes()
      .filter(({ op, args }) => op === "comments.post" && String(args[1]).includes("merge-ready"))
      .length;
  return { h, pr, key, event, reviewed, posts };
}

describe("a head whose gate passed and that Hail does not merge is finished", () => {
  for (const end of ENDS) {
    it(`${end}: the same event again starts no second review, and a new commit does`, async () => {
      const s = scene(end);
      await s.reviewed(s.pr.headSha);
      const first = await s.event();
      assert.equal(first[0], "run.internal-review");
      const told = end === "a person merges" || end === "no merge executor" ? 1 : 0;
      assert.equal(s.posts(), told, "a person is told only when they are to merge");
      const row = await s.h.effects.get(s.key, FINISHED_EFFECT, s.pr.headSha);
      assert.equal(row?.state, "confirmed");
      assert.equal(row.detail?.["shadow"] === true, end === "shadow mode");

      for (const kind of ["pr.edited", "check_suite"] as const) {
        const again = await s.event(kind);
        assert.ok(again.length > 0 && again.every((ran) => ran === "run.merge"), again.join());
      }
      assert.equal(s.posts(), told, "nobody is told twice");

      await s.reviewed(s.h.host.pushHead(s.pr.ref));
      const next = await s.event("pr.synchronize");
      assert.equal(next[0], "run.internal-review");
      assert.equal(s.posts(), told * 2, "the new commit is handed over on its own");
    });
  }

  it("a blocker that appears afterwards is acted on, without a review", async () => {
    const s = scene("a person merges");
    await s.reviewed(s.pr.headSha);
    await s.event();
    s.h.world.secrets = "blocked";
    assert.deepEqual(await s.event("check_suite"), ["run.merge", "run.notice"]);
    assert.equal(s.posts(), 1);
  });

  it("a command and a repeated opt-in are honoured at a finished head", async () => {
    const s = scene("a person merges");
    await s.reviewed(s.pr.headSha);
    await s.event();
    s.h.clock.advance(60_000); // a command counts only after the opt-in
    const comment = s.h.host.addComment({ kind: "pr", ...s.pr.ref }, MONA, "bot:retry");
    const told = await s.h.run(
      s.h.jobFor("comment", s.pr.ref, { commentId: comment.id }, comment.id),
    );
    assert.deepEqual(
      told.queued.map((job) => job.kind),
      ["run.internal-review"],
      "a person who asks gets the first stage",
    );
    await s.h.store.supersedeQueued(s.key, "test");

    s.h.host.editPr(s.pr.ref, { labels: [] }, MONA);
    assert.deepEqual(await s.event(), [], "opted out");
    s.h.host.editPr(s.pr.ref, { labels: ["bot"] }, MONA);
    assert.deepEqual(await s.event(), ["run.merge", "run.merge"], "nothing changed at this commit");
    assert.equal(s.posts(), 1);
  });

  it("a finish seen in shadow mode does not count once the repository is live", async () => {
    const s = scene("shadow mode");
    await s.reviewed(s.pr.headSha);
    await s.event();
    s.h.mode = "live";
    assert.equal((await s.event())[0], "run.internal-review");
    assert.equal(s.h.host.peekPr(s.pr.ref).state, "merged");
  });

  it("nothing is recorded or posted when consent is withdrawn before the hand-over", async () => {
    const s = scene("no merge executor");
    await s.reviewed(s.pr.headSha);
    const list = s.h.waits.clear.bind(s.h.waits);
    // The gate clears the waits of a pass right before it hands the head over.
    s.h.waits.clear = (threadKey) => {
      s.h.host.editPr(s.pr.ref, { labels: [] }, MONA);
      return list(threadKey);
    };
    await s.event();
    assert.equal(s.posts(), 0);
    assert.equal(await s.h.effects.get(s.key, FINISHED_EFFECT, s.pr.headSha), null);
  });
});
