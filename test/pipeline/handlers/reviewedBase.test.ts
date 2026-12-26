import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { JsonObject } from "../../../src/core/types.js";
import { createReviewHandler } from "../../../src/pipeline/handlers/review.js";
import { countsOnBase, diffHash } from "../../../src/pipeline/handlers/reviewedBase.js";

import { createStageHarness } from "./stageHarness.js";
import { answer, followUpKinds, THREAD, world } from "./support.js";
import type { ScriptedStep, World } from "./support.js";

const FILES = [
  { path: "src/widget.ts", status: "modified", additions: 1, deletions: 0, patch: "+const b = 2;" },
] as const;

const review = (verdict: "pass" | "changes"): ScriptedStep =>
  answer((request) => ({
    ...{ verdict, head: request.headSha, summary: `Says ${verdict}.` },
    findings:
      verdict === "pass"
        ? []
        : [{ id: "F1", severity: "MAJOR", title: "Off by one", body: "Stops early." }],
  }));

const run = (w: World) => createReviewHandler(w.deps)(w.context("run.internal-review"));
const bases = (w: World): unknown[] => w.verdicts.rows.map((row) => row.detail["base"]);

/** The text of a diff that adds these lines. */
const adds = (...lines: readonly string[]): string =>
  [
    "diff --git a/src/widget.ts b/src/widget.ts",
    "--- a/src/widget.ts",
    "+++ b/src/widget.ts",
    `@@ -1,1 +1,${String(lines.length + 1)} @@`,
    " const a = 1;",
    ...lines.map((line) => `+${line}`),
    "",
  ].join("\n");
const OWN = adds("const own = 1;");
const WITH_PARENT = adds("const parent = 1;", "const own = 1;");

/** Points the pull request at `branch`, where it would change `diff`. */
function retarget(w: World, branch: string, diff: string): void {
  w.host.editPr(w.pr, { baseBranch: branch });
  w.host.setFiles(w.pr, FILES, { diff });
}

describe("a review counts for its base as well as for its commit", () => {
  it("the same branch or the very same diff, and nothing else", () => {
    const counts = (base: unknown, diff: string | null = null): boolean =>
      countsOnBase(
        { detail: (base === undefined ? {} : { base }) as JsonObject },
        {
          branch: "main",
          diff,
        },
      );
    assert.equal(counts({ branch: "main", diff: "d1", tip: null }), true);
    assert.equal(counts({ branch: "main", diff: "d1", tip: null }, "d2"), true);
    assert.equal(counts({ branch: "topic", diff: "d1", tip: null }, "d1"), true);
    assert.equal(counts({ branch: null, diff: "d1", tip: null }, "d1"), true);
    assert.equal(counts({ branch: "topic", diff: "d1", tip: null }, "d2"), false);
    assert.equal(counts({ branch: "topic", diff: "d1", tip: null }), false, "not read");
    assert.equal(
      counts({ branch: "topic", diff: null, tip: null }),
      false,
      "unknown on both sides",
    );
    for (const nothing of [undefined, null, "main", ["main"], {}, { branch: 1, diff: 2 }]) {
      assert.equal(counts(nothing), false, JSON.stringify(nothing));
    }
    assert.notEqual(
      diffHash(" a\n+b\n"),
      diffHash(" c\n+b\n"),
      "a moved context line is another diff",
    );
  });

  it("another base with another diff: reviewed again at the same commit, and posted again", async () => {
    const w = world();
    w.host.setFiles(w.pr, FILES, { diff: OWN });
    w.agents.script(review("pass"), review("changes"));
    assert.equal((await run(w)).reason, "review-pass");
    retarget(w, "release", WITH_PARENT);
    const again = await run(w);
    assert.equal(again.reason, "review-changes");
    assert.deepEqual(followUpKinds(again), ["run.fixer"]);
    assert.equal(w.agents.calls.length, 2);
    assert.equal(w.posted().length, 2);
    assert.match(w.posted()[0] ?? "", /against `main`: passed/u);
    assert.match(w.posted()[1] ?? "", /against `release`: changes requested/u);

    // Back on the first base the first review counts again, although it is not the newest.
    retarget(w, "main", OWN);
    assert.equal((await run(w)).reason, "review-pass");
    assert.equal(w.agents.calls.length, 2);
    assert.equal(w.posted().length, 2);
  });

  it("another base with the very same diff costs no second review and no second post", async () => {
    const w = world();
    w.host.setFiles(w.pr, FILES, { diff: OWN });
    w.agents.script(review("pass"));
    await run(w);
    retarget(w, "release", OWN);
    assert.equal((await run(w)).reason, "review-pass");
    assert.equal(w.agents.calls.length, 1);
    assert.equal(w.posted().length, 1);
  });

  it("a change found superseded: that counts on its own branch only, also for the same diff", async () => {
    const superseded = answer((request) => ({
      ...{ verdict: "changes", head: request.headSha, summary: "The base does it." },
      findings: [
        {
          ...{ id: "F1", severity: "MAJOR", title: "Done already", body: "See the base." },
          category: "superseded",
        },
      ],
    }));
    const w = world();
    w.host.setFiles(w.pr, FILES, { diff: OWN });
    const file = { path: "src/widget.ts", blob: null, diff: null, partial: false };
    w.checkouts.baseChanges = {
      ...{ mergeBase: "a".repeat(40), baseTip: "b".repeat(40), files: [file] },
    };
    w.agents.script(superseded, review("pass"));
    assert.equal((await run(w)).reason, "change-superseded");

    retarget(w, "release", OWN);
    assert.equal((await run(w)).reason, "review-pass");
    assert.equal(w.agents.calls.length, 2);
    assert.equal(w.posted().length, 2, "the second review is posted too");
    assert.equal((await run(w)).reason, "review-pass");

    retarget(w, "main", OWN);
    assert.equal((await run(w)).reason, "change-superseded", "the pass is not about this branch");
    assert.equal(w.agents.calls.length, 2, "nothing is reviewed twice on one branch");
    assert.equal(w.posted().length, 2);
  });

  it("a base that changes during the review: the result counts for the reviewed diff only", async () => {
    const w = world();
    w.host.setFiles(w.pr, FILES, { diff: OWN });
    // The review is asked whether the change is still needed, about a base that is gone afterwards.
    const file = { path: "src/widget.ts", blob: null, diff: null, partial: false };
    w.checkouts.baseChanges = {
      ...{ mergeBase: "a".repeat(40), baseTip: "b".repeat(40), files: [file] },
    };
    w.agents.script((runner, request) => {
      retarget(w, "release", WITH_PARENT);
      return review("pass")(runner, request);
    }, review("changes"));
    const outcome = await run(w);
    assert.deepEqual([outcome.kind, outcome.reason], ["superseded", "base-changed"]);
    assert.deepEqual(followUpKinds(outcome), ["run.internal-review"]);
    assert.deepEqual(w.posted(), []);
    assert.equal(w.log.events.filter(({ name }) => name === "review.retargeted").length, 1);
    assert.equal(w.verdicts.rows[0]?.detail["stillNeededGiven"], undefined, "asked again");
    const tip = await w.host.repo.branchHead(w.pr.repo, "main");
    assert.deepEqual(bases(w), [{ branch: null, diff: diffHash(OWN), tip }]);

    assert.equal((await run(w)).reason, "review-changes");
    assert.equal(w.agents.calls.length, 2);
  });

  it("a base that went to another branch and back during the run is noticed by the diff", async () => {
    const w = world();
    w.host.setFiles(w.pr, FILES, { diff: OWN });
    const history = w.verdicts.history.bind(w.verdicts);
    w.verdicts.history = (threadKey) => {
      // After the pull request was read, and before its diff is.
      w.verdicts.history = history;
      w.clock.advance(1_000);
      retarget(w, "release", WITH_PARENT);
      return history(threadKey);
    };
    w.agents.script((runner, request) => {
      retarget(w, "main", OWN);
      return review("pass")(runner, request);
    }, review("changes"));
    assert.equal((await run(w)).reason, "base-changed");
    assert.deepEqual(w.posted(), []);
    const tip = await w.host.repo.branchHead(w.pr.repo, "main");
    assert.deepEqual(bases(w), [{ branch: null, diff: diffHash(WITH_PARENT), tip }]);
    assert.equal((await run(w)).reason, "review-changes");
  });

  it("an edit during the run costs one read of the diff, and no second review when that fails", async () => {
    for (const unread of [false, true]) {
      const w = world();
      w.host.setFiles(w.pr, FILES, { diff: OWN });
      w.agents.script((runner, request) => {
        w.clock.advance(1_000);
        w.host.editPr(w.pr, { title: "Another title" });
        if (unread) w.host.fail("prs.diff", "transient", { times: 1 });
        return review("pass")(runner, request);
      });
      assert.equal((await run(w)).reason, unread ? "base-changed" : "review-pass");
      if (unread) await run(w);
      assert.equal(w.agents.calls.length, 1);
      assert.equal(w.posted().length, 1);
    }
  });

  it("a run without a usable result spends no retry when the base changed meanwhile", async () => {
    const w = world();
    const useless: ScriptedStep = () => {
      retarget(w, "release", WITH_PARENT);
      return { finalMessage: "It is fine." };
    };
    w.agents.script(useless, useless);
    assert.equal((await run(w)).reason, "base-changed");
    const { headSha } = w.pull();
    assert.equal(
      await w.deps.agentStep.steps.read({ threadKey: THREAD, headSha, step: "review" }),
      0,
    );
  });
});

describe("the gate and the base of a review", () => {
  const passed = async (diff: string) => {
    const h = createStageHarness({ stages: { internal: "required", external: "off" } });
    h.world.baseBranches = ["release"];
    h.gateConfig = { ...h.gateConfig, internalReview: "required" };
    const pr = h.addOptedInPr();
    h.host.setFiles(pr.ref, FILES, { diff });
    const base = { branch: "main", diff: diffHash(OWN), tip: null };
    await h.verdicts.record({
      ...{ threadKey: h.threadKey(pr.ref), headSha: pr.headSha, source: "internal" },
      ...{ verdict: "pass", cycle: 1, detail: { base } },
    });
    const gate = async () => {
      await h.store.supersedeQueued(h.threadKey(pr.ref), "test");
      const { job, queued } = await h.run(h.jobFor("run.merge", pr.ref, { headSha: pr.headSha }));
      return { reason: job.outcome?.reason, queued: queued.map(({ kind }) => kind) };
    };
    return { h, pr, gate };
  };

  it("a pass from the old base merges nothing on the new one", async () => {
    const s = await passed(WITH_PARENT);
    assert.equal((await s.gate()).reason, "gate-pass");
    s.h.host.editPr(s.pr.ref, { baseBranch: "release" });
    assert.ok((await s.gate()).queued.includes("run.internal-review"));
  });

  it("a pass for the very same diff still counts, unless that diff cannot be read", async () => {
    const s = await passed(OWN);
    s.h.host.editPr(s.pr.ref, { baseBranch: "release" });
    assert.equal((await s.gate()).reason, "gate-pass");
    s.h.host.fail("prs.diff", "transient");
    const unread = await s.gate();
    assert.notEqual(unread.reason, "gate-pass");
    assert.ok(
      !unread.queued.includes("run.internal-review"),
      "not known is not the same as missing",
    );
  });
});
