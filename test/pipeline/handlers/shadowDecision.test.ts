// The one list of what shadow mode would have done: written by the gate and by the merge.
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { describe, it } from "node:test";

import type { StoredShadowDecision } from "../../../src/core/shadowDecisions.js";
import type { PullRequest } from "../../../src/forge/types.js";
import type { AnyPredicate } from "../../../src/pipeline/gate/evaluate.js";
import { noticeJob } from "../../../src/pipeline/handlers/common.js";
import { gateHandler } from "../../../src/pipeline/handlers/gate.js";
import { MERGE_EFFECT } from "../../../src/pipeline/handlers/mergeIo.js";
import { judge, STOP_OUTCOME } from "../../../src/pipeline/handlers/shadowDecision.js";
import { INFORMATIONAL_NOTICES } from "../../../src/pipeline/notices.js";
import type { NoticeKind } from "../../../src/pipeline/types.js";
import type { FakeCodeHostOptions } from "../../fakes/fakeCodeHost.js";
import { BOT } from "./harness.js";
import type { StageHarness } from "./stageHarness.js";
import { createStageHarness, PUSH_LEFT_OPEN } from "./stageHarness.js";
import { ON_MAIN } from "../../fakes/reviewedBase.js";

interface Scene {
  readonly h: StageHarness;
  readonly pr: PullRequest;
  /** Runs the gate and, when it passes, the merge. Returns the reason the last job ended with. */
  run(): Promise<string | undefined>;
  row(): Promise<StoredShadowDecision | null>;
  logged(): Record<string, unknown>[];
}

function scene(
  change: (h: StageHarness) => void = () => undefined,
  host: FakeCodeHostOptions = {},
): Scene {
  const h = createStageHarness({ stages: { internal: "off", external: "off" }, host });
  h.mode = "shadow";
  change(h);
  const pr = h.addOptedInPr();
  const key = h.threadKey(pr.ref);
  const { headSha } = pr;
  return {
    ...{ h, pr },
    run: async () => {
      await h.store.supersedeQueued(key, "test");
      const gate = await h.run(h.jobFor("run.merge", pr.ref, { headSha }));
      if (gate.job.outcome?.reason !== "gate-pass") return gate.job.outcome?.reason;
      await h.store.supersedeQueued(key, "test");
      const execute = { headSha, execute: true };
      return (await h.run(h.jobFor("run.merge", pr.ref, execute, "execute"))).job.outcome?.reason;
    },
    row: () => h.shadowDecisions.read(key, headSha),
    logged: () =>
      h.log.events.filter(({ name }) => name === "shadow.gate-decided").map(({ fields }) => fields),
  };
}

describe("the record of a shadow decision", () => {
  it("would merge: every condition held, and nothing was sent", async () => {
    const s = scene((h) => {
      h.stages = { internal: "required", external: "off" };
      h.gateConfig = { ...h.gateConfig, internalReview: "required" };
    });
    const { headSha } = s.pr;
    const review = { threadKey: s.h.threadKey(s.pr.ref), headSha, source: "internal" };
    await s.h.verdicts.record({ ...review, verdict: "pass", cycle: 1, detail: ON_MAIN });
    assert.equal(await s.run(), "merge-shadowed");
    const row = await s.row();
    assert.equal(row?.outcome, "would-merge");
    assert.deepEqual([row.because, row.onlyIf, row.notice, row.external], [[], [], null, null]);
    assert.deepEqual(row.review, { source: "internal", commit: headSha, verdict: "pass" });
    assert.equal(row.commitSha, headSha);
    assert.equal(s.logged().length, 1);
    assert.deepEqual(s.h.host.writes(), []);
  });

  it("would merge if: what is not there yet is named, and never read as a pass", async () => {
    const s = scene((h) => (h.world.checks = "pending"));
    await s.run();
    const waiting = await s.row();
    assert.equal(waiting?.outcome, "would-merge-if");
    assert.deepEqual(waiting.onlyIf, [{ condition: "checks-green", reason: "checks-pending" }]);
    assert.equal(waiting.notice, null, "a live run waits here and says nothing");
    await s.run();
    assert.equal(s.logged().length, 1, "the same wait is said once");

    s.h.clock.advance(60_000);
    s.h.world.checks = "green";
    assert.equal(await s.run(), "merge-shadowed");
    const final = await s.row();
    assert.equal(final?.outcome, "would-merge");
    assert.deepEqual([final.firstAt, final.decisions], [waiting.firstAt, 2]);
    assert.ok(final.decidedAt > waiting.decidedAt);
  });

  it("is no clean yes on a code host that cannot tell its rules about a merge", async () => {
    const unchecked = { condition: "host-rules", reason: "unchecked-on-this-forge" };
    const other = { capabilities: { requiredChecks: false } };
    const s = scene((h) => (h.world.hostRules = { state: "not-asked" }), other);
    assert.equal(await s.run(), "merge-shadowed", "the gate itself has nothing to ask for");
    const row = await s.row();
    assert.deepEqual([row?.outcome, row?.onlyIf], ["would-merge-if", [unchecked]]);

    const waits = scene((h) => (h.world.checks = "pending"), other);
    await waits.run();
    const pending = { condition: "checks-green", reason: "checks-pending" };
    assert.deepEqual((await waits.row())?.onlyIf, [pending, unchecked]);

    const refused = scene((h) => (h.world.secrets = "blocked"), other);
    await refused.run();
    const no = await refused.row();
    assert.deepEqual([no?.outcome, no?.onlyIf], ["would-not-merge", []], "a no stays a no");
  });

  it("a wait that a notice announces stays an open condition, however late the notice job runs", async () => {
    const s = scene((h) => {
      const terms = {
        approvals: 1,
        extraForBotAuthor: false,
        codeOwners: false,
        methods: null,
        queue: false,
        signed: false,
      };
      h.world.hostRules = {
        ...{ state: "read", hidden: null, lastPusher: { ok: true, value: BOT }, unsigned: null },
        sources: [{ rules: [], terms, mayBypass: false, confirmable: true }],
      };
    });
    await s.run();
    const seen = async (when: string): Promise<void> => {
      const row = await s.row();
      const open = row?.onlyIf.map(({ condition, reason }) => `${condition}:${reason}`);
      const found = [row?.outcome, row?.because, open];
      assert.deepEqual(found, ["would-merge-if", [], ["host-rules:approvals-missing"]], when);
      assert.match(row?.onlyIf[0]?.missing ?? "", /requires an approval that commit/u);
    };
    await seen("told once, as a live run would after Hail's own push");
    assert.equal((await s.row())?.notice?.reason, "approvals-missing");
    const [told] = await s.h.store.list({ states: ["queued"], kinds: ["run.notice"] });
    assert.ok(told);
    const tell = async (): Promise<void> => {
      await s.h.store.supersedeQueued(s.h.threadKey(s.pr.ref), "test");
      await s.h.run(s.h.jobFor("run.notice", s.pr.ref, { ...told.payload }));
    };
    await tell();
    await seen("the notice job ran");
    await s.run();
    await seen("the gate looked again");
    await tell();
    await seen("the notice job ran again");
  });

  it("would not merge: every reason, and the notice a live run would have posted", async () => {
    const s = scene((h) => {
      h.world.secrets = "blocked";
      h.world.checks = "pending";
    });
    await s.h.holds.place(s.h.threadKey(s.pr.ref), "comment:1", "wait", {
      id: "u-mona",
      login: "mona",
    });
    assert.equal(await s.run(), "hold");
    const row = await s.row();
    assert.equal(row?.outcome, "would-not-merge");
    assert.deepEqual(
      row.because.map(({ reason }) => reason),
      ["hold", "secrets-found"],
    );
    assert.deepEqual(
      row.onlyIf.map(({ reason }) => reason),
      ["checks-pending"],
    );
    assert.equal(row.notice?.posted, false);
    assert.equal(row.notice.reason, "hold");
    assert.ok(row.notice.actions.length > 0);
    assert.deepEqual(s.h.host.writes(), []);
  });

  it("the loop's own limit is a reason too, and a next step of the loop is no decision", async () => {
    const s = scene((h) => {
      h.stages = { internal: "required", external: "off" };
      h.gateConfig = { ...h.gateConfig, internalReview: "required" };
    });
    await s.run();
    assert.equal(await s.row(), null, "the review comes first");
    s.h.governor = () => ({ action: "stop", reason: "limit-review", detail: "Enough." });
    await s.run();
    const row = await s.row();
    assert.equal(row?.outcome, "would-not-merge");
    assert.deepEqual(row.because.at(-1), { condition: "stop", reason: "limit-review" });
    assert.equal(row.notice?.reason, "limit-review");
  });

  it("a limit has one row with the limit and its notice, whether the loop waits there or stops", async () => {
    for (const action of ["park", "stop"] as const) {
      const s = scene((h) => {
        h.stages = { internal: "required", external: "off" };
        h.gateConfig = { ...h.gateConfig, internalReview: "required" };
        const until = new Date(h.clock.now().getTime() + 60_000);
        const limit = { reason: "limit-review", detail: "Enough." };
        h.governor = () => (action === "park" ? { action, until, ...limit } : { action, ...limit });
      });
      const key = s.h.threadKey(s.pr.ref);
      /** Runs the one notice job that is queued and says how it ended. */
      const tell = async (): Promise<string | undefined> => {
        const [queued, ...more] = await s.h.store.list({ states: ["queued"] });
        assert.deepEqual([queued?.kind, more.length], ["run.notice", 0]);
        assert.ok(queued);
        const { kind, dedupeKey, payload } = queued;
        const told = await s.h.run({ kind, threadKey: key, dedupeKey, payload });
        return told.job.outcome?.reason;
      };
      await s.run();
      const row = await s.row();
      assert.equal(row?.outcome, "would-not-merge");
      assert.deepEqual(row.because, [
        { condition: "approval-at-head", reason: "no-review-at-head" },
        { condition: "stop", reason: "limit-review" },
      ]);
      assert.deepEqual(row.onlyIf, [], "the limit is named once, and no wait ends it");
      const kind = action === "park" ? "limit-parked" : "limit-reached";
      assert.deepEqual([row.notice?.kind, row.notice?.reason], [kind, "limit-review"]);
      assert.match(row.notice?.why ?? "", /Enough\./u);
      assert.equal(await tell(), "shadowed");

      s.h.clock.advance(61_000);
      const expired = await s.h.waits.takeExpired(s.h.clock.now(), 10);
      assert.equal(expired.length, action === "park" ? 1 : 0);
      if (action === "park")
        assert.equal(await tell(), "already", "the end of the wait is no news");
      assert.deepEqual(await s.row(), row, "neither the notice nor the expiry replaces the row");
      assert.equal(s.logged().length, 1);
      assert.equal(s.h.events().filter((name) => name === "notice.shadowed").length, 1);
      assert.deepEqual(s.h.host.writes(), []);
    }
  });

  it("an older answer does not stand when the gate sends the pull request back to a step", async () => {
    const s = scene((h) => (h.world.checks = "pending"));
    await s.run();
    assert.equal((await s.row())?.outcome, "would-merge-if");
    s.h.stages = { internal: "required", external: "off" };
    s.h.gateConfig = { ...s.h.gateConfig, internalReview: "required" };
    s.h.world.checks = "green";
    await s.run();
    const row = await s.row();
    assert.equal(row?.outcome, "would-not-merge");
    assert.equal(row.because[0]?.reason, "no-review-at-head");
    assert.equal(row.decisions, 2);
  });

  it("the answer about a stored fix stands while the loop goes on from it", async () => {
    const s = scene((h) => {
      h.stages = { internal: "required", external: "off" };
      h.gateConfig = { ...h.gateConfig, internalReview: "required" };
    });
    const key = s.h.threadKey(s.pr.ref);
    const about = { threadKey: key, headSha: s.pr.headSha, commitSha: "c1".repeat(20) };
    const none = { because: [], onlyIf: [], review: null, external: null, notice: null };
    const decision = { ...about, ...none, outcome: "would-merge-if" as const, resolvedByFix: 0 };
    await s.h.shadowDecisions.record(decision, s.h.clock.now());
    await s.run();
    assert.deepEqual(
      [(await s.row())?.commitSha, (await s.row())?.decisions],
      ["c1".repeat(20), 1],
    );
  });

  it("a worker that is slower than the one that took its job over changes nothing", async () => {
    const s = scene();
    const about = { threadKey: s.h.threadKey(s.pr.ref), headSha: s.pr.headSha };
    const none = { because: [], onlyIf: [], review: null, external: null, notice: null };
    const newer = { ...about, ...none, commitSha: s.pr.headSha, resolvedByFix: 0 };
    s.h.world.budgetStopped = true;
    const facts = { ...s.h.stage.facts };
    Object.assign(s.h.stage.facts, {
      budget: async (...args: Parameters<typeof facts.budget>) => {
        s.h.clock.advance(60_000);
        const decision = { ...newer, outcome: "would-merge" as const };
        await s.h.shadowDecisions.record(decision, s.h.clock.now());
        s.h.clock.advance(60_000);
        return facts.budget(...args);
      },
    });
    assert.equal(await s.run(), "budget-exhausted");
    assert.equal((await s.row())?.outcome, "would-merge", "the answer of the job taken up later");
  });

  it("consent that is gone when the gate looks replaces an older answer and starts no row", async () => {
    const gone: AnyPredicate = {
      ...{ id: "consent", inputs: [], onUnreadable: "refuse", onFail: "skip" },
      recheckAtMerge: true,
      check: () => ({
        ...{ predicate: "consent", reason: "no-consent", message: "Withdrawn.", stop: "skip" },
      }),
    };
    const s = scene((h) => (h.predicates = [gone]));
    await s.run();
    assert.equal(await s.row(), null, "nothing new is kept");
    s.h.predicates = [];
    s.h.mergeConfig = { ...s.h.mergeConfig, mode: "manual" };
    await s.run();
    assert.equal((await s.row())?.outcome, "would-merge-if");
    s.h.predicates = [gone];
    await s.run();
    const row = await s.row();
    assert.equal(row?.outcome, "would-not-merge");
    assert.deepEqual(row.because, [{ condition: "consent", reason: "no-consent" }]);
  });

  it("a pass that nobody carries out is no would-merge", async () => {
    const h = createStageHarness(
      { stages: { internal: "off", external: "off" } },
      undefined,
      (stage) => ({
        "run.merge": () => gateHandler(stage()),
      }),
    );
    h.mode = "shadow";
    const pr = h.addOptedInPr();
    await h.run(h.jobFor("run.merge", pr.ref, { headSha: pr.headSha }));
    const row = await h.shadowDecisions.read(h.threadKey(pr.ref), pr.headSha);
    assert.equal(row?.outcome, "would-merge-if");
    assert.deepEqual(row.onlyIf, [{ condition: "merge-mode", reason: "no-merge-executor" }]);
  });

  it("what only the merge knows: the kill switch is a no, a person who merges is an if", async () => {
    const stopped = scene((h) => (h.world.killSwitch = true));
    await stopped.run();
    const row = await stopped.row();
    assert.equal(row?.outcome, "would-not-merge");
    assert.deepEqual(row.because, [{ condition: "kill-switch", reason: "kill-switch" }]);
    assert.equal(row.notice?.reason, "kill-switch");

    for (const mode of ["manual", "dry-run"] as const) {
      const s = scene((h) => (h.mergeConfig = { ...h.mergeConfig, mode }));
      await s.run();
      const handed = await s.row();
      assert.equal(handed?.outcome, "would-merge-if");
      assert.deepEqual(handed.onlyIf, [{ condition: "merge-mode", reason: mode }]);
    }
  });

  it("a right to push that nobody can know is an if, never a yes, and nothing is on record as merged", async () => {
    const push = { condition: "host-rules", reason: "push-permission-unknown" };
    const left = PUSH_LEFT_OPEN;
    for (const mode of ["direct", "manual"] as const) {
      const s = scene((h) => {
        h.world.hostRules = left;
        h.mergeConfig = { ...h.mergeConfig, mode };
      });
      for (let time = 0; time < 2; time += 1) {
        assert.equal(await s.run(), push.reason);
        const row = await s.row();
        assert.equal(row?.outcome, "would-merge-if");
        const byHand = mode === "manual" ? [{ condition: "merge-mode", reason: mode }] : [];
        assert.deepEqual([row.because, row.onlyIf, row.notice], [[], [push, ...byHand], null]);
      }
      assert.equal(s.logged().length, 1);
      const key = s.h.threadKey(s.pr.ref);
      assert.equal(await s.h.effects.get(key, MERGE_EFFECT, s.pr.headSha), null);
      assert.deepEqual(s.h.host.writes(), []);
      assert.deepEqual(await s.h.store.list({ states: ["queued"], kinds: ["run.merge"] }), []);
    }

    // A yes from before does not stand once it is open.
    const s = scene();
    assert.equal(await s.run(), "merge-shadowed");
    s.h.world.hostRules = left;
    await s.run();
    assert.deepEqual((await s.row())?.onlyIf, [push]);
  });

  it("facts read in shadow mode never merge once the repository is live", async () => {
    const s = scene((h) => {
      h.mode = "live";
      h.world.hostRules = PUSH_LEFT_OPEN;
    });
    await s.run();
    assert.deepEqual(
      s.h.host.writes().filter(({ op }) => op === "prs.merge"),
      [],
    );
    const again = await s.h.store.list({ states: ["queued"], kinds: ["run.merge"] });
    assert.equal(again.length, 1, "the gate looks again");
    assert.equal(again[0]?.payload["execute"], undefined);
  });

  it("a fact that cannot be read leaves an undecided row at once, and a later try replaces it", async () => {
    const s = scene();
    s.h.host.fail("prs.mergeability", "transient", { times: 1 });
    await s.run();
    const row = await s.row();
    assert.equal(row?.outcome, "undecided");
    assert.deepEqual(row.because, [{ condition: "facts", reason: "unreadable" }]);
    assert.equal(await s.run(), "merge-shadowed");
    assert.equal((await s.row())?.outcome, "would-merge");
  });

  it("a decision that cannot be stored does not hide why the job failed", async () => {
    const s = scene();
    s.h.shadowDecisions.broken = true;
    s.h.host.fail("prs.mergeability", "transient", { times: 1 });
    await s.run();
    assert.ok(s.h.events().includes("shadow.decision-lost"));
  });

  it("a worker that dies between the merge record and the decision: the next job writes it", async () => {
    const s = scene();
    s.h.shadowDecisions.broken = true;
    await s.run();
    assert.equal(await s.row(), null);
    s.h.shadowDecisions.broken = false;
    assert.equal(await s.run(), "merge-already-done");
    assert.equal((await s.row())?.outcome, "would-merge");
  });

  it("a live repository records nothing", async () => {
    const s = scene((h) => (h.mode = "live"));
    assert.equal(await s.run(), "merged");
    assert.equal(s.h.shadowDecisions.rows.size, 0);
    assert.deepEqual(s.logged(), []);
  });
});

describe("a stop before the gate", () => {
  const stop = (s: Scene, kind: NoticeKind, reason: string, more: Record<string, string> = {}) => {
    const { headSha: head, ref } = s.pr;
    const job = noticeJob(s.h.threadKey(ref), { kind, reason, head, detail: "It stopped." });
    return s.h.run({ ...job, payload: { ...job.payload, ...more } });
  };

  it("every kind of stop leaves a row with its notice; a notice that only informs leaves none", async () => {
    for (const kind of Object.keys(STOP_OUTCOME) as NoticeKind[]) {
      const s = scene();
      await stop(s, kind, "some-reason");
      const row = await s.row();
      // While its agents are paused, or an approval is missing, it waits: no stop, though a person has to act.
      const noStop = INFORMATIONAL_NOTICES.includes(kind) || STOP_OUTCOME[kind] === null;
      assert.equal(row === null, noStop, kind);
      if (row === null) continue;
      assert.equal(row.outcome, STOP_OUTCOME[kind]);
      assert.deepEqual([row.notice?.kind, row.notice?.reason], [kind, "some-reason"]);
      assert.equal(row.because.length, 1);
      assert.deepEqual(s.h.host.writes(), []);
    }
  });

  it("no notice of a stop is posted anywhere but in the handler that records it", () => {
    const dir = new URL("../../../src/pipeline/handlers/", import.meta.url);
    const callers = readdirSync(dir).filter((file) =>
      /(?<!function )\bpostNotice\(/u.test(readFileSync(new URL(file, dir), "utf8")),
    );
    // A missing approval, the recovery of a lost answer and a paused agent are told, and the pull
    // request goes on: no stop.
    const noStop = ["approvalNotice.ts", "fixRecovery.ts", "pausedNotice.ts"];
    assert.deepEqual(callers, [...noStop, "notice.ts"].sort());
  });

  it("keeps the row of the gate, which knows every reason", async () => {
    const s = scene((h) => {
      h.world.secrets = "blocked";
      h.world.vulnerabilities = "blocked";
    });
    await s.run();
    const row = await s.row();
    assert.equal(row?.because.length, 2);
    await stop(s, "gate-blocked", row.notice?.reason ?? "");
    assert.deepEqual(await s.row(), row);
  });

  it("a job that failed for good: undecided, with the fact that was missing and no error text", async () => {
    const s = scene();
    s.h.host.fail("prs.mergeability", "transient", { times: 1 });
    await s.run();
    const because = (await s.row())?.because;
    await stop(s, "job-failed", "exhausted", { failedKind: "run.merge", detail: "text of a pr" });
    const row = await s.row();
    assert.equal(row?.outcome, "undecided");
    assert.deepEqual(row.because, because);
    assert.equal(row.notice?.why, "The job run.merge failed: exhausted.");
  });

  it("what only shadow mode cannot do is no judgement about the pull request", async () => {
    const s = scene();
    await stop(s, "fix-failed", "shadow-commit-gone");
    assert.equal((await s.row())?.outcome, "undecided");
  });

  it("a row that can never be written does not keep the stop from ending", async () => {
    for (const kind of ["limit-reached", "wait-expired"] as const) {
      const s = scene();
      s.h.shadowDecisions.broken = true;
      const key = s.h.threadKey(s.pr.ref);
      const results: string[] = [];
      for (let i = 0; i < 3; i += 1) {
        const ended = await stop(s, kind, "some-reason");
        results.push(ended.job.state);
        assert.ok(await s.h.effects.has(key, "notice.terminal", s.pr.headSha), "it stands at once");
        s.h.clock.advance(10 * 60_000);
      }
      assert.deepEqual(results, ["queued", "queued", "done"], kind);
      assert.equal(s.h.events().filter((name) => name === "shadow.decision-lost").length, 3);
      assert.deepEqual(s.h.host.writes(), []);
    }
  });

  it("a row that can be written again is there after the next try", async () => {
    for (const kind of ["limit-reached", "wait-expired"] as const) {
      const s = scene();
      s.h.shadowDecisions.broken = true;
      await stop(s, kind, "some-reason");
      s.h.shadowDecisions.broken = false;
      s.h.clock.advance(10 * 60_000);
      assert.equal((await stop(s, kind, "some-reason")).job.state, "done");
      assert.equal((await s.row())?.notice?.reason, "some-reason", kind);
    }
  });

  it("a repeated notice writes the row that the first one did not get to write", async () => {
    const s = scene();
    s.h.shadowDecisions.broken = true;
    await stop(s, "limit-reached", "limit-rounds");
    assert.equal(await s.row(), null);
    s.h.shadowDecisions.broken = false;
    await s.h.store.supersedeQueued(s.h.threadKey(s.pr.ref), "test");
    await stop(s, "limit-reached", "limit-rounds");
    assert.equal((await s.row())?.notice?.reason, "limit-rounds");
  });
});

describe("judge", () => {
  const blocker = (reason: string, stop: "refuse" | "route" | "park" | "wait") => ({
    ...{ predicate: `p-${reason}`, reason, message: "Text.", stop },
  });

  it("says would-merge only when nothing at all stands in the way", () => {
    assert.equal(judge([]).outcome, "would-merge");
    assert.equal(judge([], { reason: "x" }).outcome, "would-not-merge");
    assert.equal(judge([blocker("a", "wait"), blocker("b", "park")]).outcome, "would-merge-if");
    const mixed = judge([blocker("a", "wait"), blocker("b", "route"), blocker("c", "refuse")]);
    assert.equal(mixed.outcome, "would-not-merge");
    assert.deepEqual(mixed.onlyIf, [{ condition: "p-a", reason: "a" }]);
    assert.equal(mixed.because.length, 2);
  });

  it("says of a wait for approvals what is missing, and of no other wait", () => {
    const wait = blocker("rule-human-approvals", "park");
    const { onlyIf } = judge([{ ...wait, message: "0 of 2 approvals." }, blocker("a", "park")]);
    assert.deepEqual(
      onlyIf.map(({ missing }) => missing),
      ["0 of 2 approvals.", undefined],
    );
  });
});
