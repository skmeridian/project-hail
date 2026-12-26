// Hail merges only into the default branch and the branches the operator listed.
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { PullRequest } from "../../../src/forge/types.js";
import { baseBranch, evaluateGate } from "../../../src/pipeline/gate/index.js";
import { readActivity } from "../../../src/pipeline/handlers/externalChain.js";
import type { GateDeps } from "../../../src/pipeline/handlers/gateFacts.js";
import { MERGE_EFFECT } from "../../../src/pipeline/handlers/mergeIo.js";
import { createReviewerRegistry } from "../../../src/reviewers/registry.js";
import { context, passingSnapshot } from "../gate/fixtures.js";
import { BOT } from "./harness.js";
import type { RunReport } from "./harness.js";
import { createStageHarness } from "./stageHarness.js";
import type { StageHarness } from "./stageHarness.js";

const DAY = 24 * 60 * 60_000;
const PARENT = "feature/parent";

interface Scene {
  readonly h: StageHarness;
  readonly pr: PullRequest;
  readonly parent: PullRequest;
  readonly key: string;
  gate(): Promise<RunReport>;
  merge(): Promise<RunReport>;
}

/** A pull request that every other condition lets through, on the branch of another open one. */
function stacked(baseBranch = PARENT, extra?: (h: StageHarness) => Partial<GateDeps>): Scene {
  const h = createStageHarness({ stages: { internal: "off", external: "off" } }, extra);
  const parent = h.host.addPr({ headBranch: PARENT });
  const pr = h.addOptedInPr({ baseBranch, headBranch: "feature/child" });
  const key = h.threadKey(pr.ref);
  const run = async (execute: boolean): Promise<RunReport> => {
    await h.store.supersedeQueued(key, "test");
    const payload = { headSha: pr.headSha, ...(execute ? { execute } : {}) };
    return h.run(h.jobFor("run.merge", pr.ref, payload, execute ? "execute" : "gate"));
  };
  return { h, pr, parent, key, gate: () => run(false), merge: () => run(true) };
}

const reason = ({ job }: RunReport): string | undefined => job.outcome?.reason;
const told = ({ queued }: RunReport) =>
  queued.filter(({ kind }) => kind === "run.notice").map(({ payload }) => payload);
const merged = (s: Scene): number => s.h.host.callsTo("prs.merge").length;

describe("the base branch of a pull request", () => {
  it("is the default branch or a listed one, by exact name, or there is no merge", async () => {
    const usual = stacked("main");
    assert.equal(reason(await usual.gate()), "gate-pass");
    assert.equal(reason(await usual.merge()), "merged");

    const listed = stacked();
    listed.h.world.baseBranches = [PARENT];
    assert.equal(reason(await listed.merge()), "merged");

    const near = stacked();
    near.h.world.baseBranches = ["feature", "Feature/Parent", "feature/*"];
    assert.equal(reason(await near.merge()), "base-stacked");
    assert.equal(merged(near), 0);
  });

  it("is the one the gate compares workflow files with only when it is listed", async () => {
    for (const [baseBranches, compared] of [
      [[PARENT], [PARENT]],
      [[], []],
    ] as const) {
      const s = stacked();
      s.h.world.baseBranches = baseBranches;
      await s.gate();
      const read = () => s.h.host.callsTo("checks.atCommit").map(({ args }) => args.slice(2));
      assert.deepEqual(read()[0], compared);
      // The reviewers see the same checks as the gate.
      const chain = { mode: "all", reviewers: [] } as const;
      s.h.setup = { chain, reviewers: createReviewerRegistry([]), waitMs: 0, baseBranches };
      s.h.host.clearCalls();
      await readActivity(s.h.stage, s.h.host, s.pr, s.key);
      assert.deepEqual(read(), [compared]);
    }
  });

  it("stacked: says once which base and which pull request, and waits as long as that one is open", async () => {
    const s = stacked();
    const first = await s.gate();
    assert.equal(reason(first), "base-stacked");
    const [notice, ...more] = told(first);
    assert.deepEqual(more, []);
    assert.equal(notice?.["reason"], "base-stacked");
    const text = JSON.stringify(notice);
    assert.ok(text.includes(`\`${PARENT}\``) && text.includes(String(s.parent.ref.number)), text);
    await s.h.store.supersedeQueued(s.key, "test");
    await s.h.run(s.h.jobFor("run.notice", s.pr.ref, { ...notice }));
    assert.equal(s.h.host.callsTo("comments.post").length, 1);

    // Far beyond every limit of a wait: still a wait, and nothing more is said.
    for (let day = 0; day < 40; day += 13) {
      s.h.clock.advance(13 * DAY);
      // The wait ran out long ago: the tick takes it and starts this look.
      await s.h.waits.clear(s.key);
      const later = await s.gate();
      assert.equal(reason(later), "base-stacked");
      assert.deepEqual(told(later), []);
      const [wait] = await s.h.waits.list(s.key);
      assert.ok(wait?.expiresAt && wait.expiresAt > s.h.clock.now(), "it looks again by itself");
      assert.ok(wait.resumeOn.includes("manual"), "a changed base wakes it");
    }
    s.h.host.editPr(s.pr.ref, { baseBranch: "main" });
    assert.equal(reason(await s.gate()), "gate-pass");
  });

  it("stacked: nobody is asked for an approval before the base is one Hail merges into", async () => {
    const s = stacked();
    // The code host wants an approval, and Hail pushed last: on another base that is told at once.
    const terms = { approvals: 1, extraForBotAuthor: false, codeOwners: false };
    s.h.world.hostRules = {
      ...{ state: "read", hidden: null, unsigned: null },
      sources: [
        {
          ...{ rules: [], mayBypass: false, confirmable: true },
          terms: { ...terms, methods: null, queue: false, signed: false },
        },
      ],
      lastPusher: { ok: true, value: BOT },
    };
    const waiting = told(await s.gate());
    assert.deepEqual(
      waiting.map((notice) => notice["reason"]),
      ["base-stacked"],
    );
    const text = JSON.stringify(waiting);
    assert.doesNotMatch(text, /requires an approval/u);
    assert.match(text, /goes on by itself\. It asks for approvals only after that/u);
    assert.match(text, /early approval is welcome, but it will not count after the change/u);

    s.h.host.editPr(s.pr.ref, { baseBranch: "main" });
    const after = told(await s.gate());
    assert.deepEqual(
      after.map((notice) => notice["reason"]),
      ["approvals-missing"],
    );
  });

  it("nothing waits for a pull request that is gone: closed or merged, it is a refusal with its notice", async () => {
    for (const state of ["closed", "merged"] as const) {
      const s = stacked();
      await s.gate();
      s.h.host.editPr(s.parent.ref, { state });
      const after = await s.gate();
      assert.equal(reason(after), "base-not-allowed");
      assert.deepEqual(
        told(after).map((notice) => notice["reason"]),
        ["base-not-allowed"],
      );
      const text = JSON.stringify(told(after)[0]);
      assert.doesNotMatch(text, /does not go on by itself/u);
      assert.match(text, /bot:retry/u);
      assert.deepEqual(await s.h.waits.list(s.key), []);
    }
  });

  it("a fork's branch of the same name is not the base branch", async () => {
    const s = stacked("release");
    s.h.host.addPr({ headBranch: "release", headIsFork: true });
    assert.equal(reason(await s.gate()), "base-not-allowed");
  });

  it("is read again right before the write, twice", async () => {
    // Before the last facts are read, and after them: at the ownership read, which follows them.
    for (const moment of ["planned", "judged"] as const) {
      let planned = false;
      const retarget = (): unknown => s.h.host.editPr(s.pr.ref, { baseBranch: PARENT });
      const s: Scene = stacked("main", (h) => ({
        mayAct: () => {
          if (planned && moment === "judged") retarget();
          return Promise.resolve({ allowed: true, epoch: h.epoch });
        },
      }));
      const reserve = s.h.effects.reserve.bind(s.h.effects);
      s.h.effects.reserve = async (...args) => {
        const held = await reserve(...args);
        if (args[1] === MERGE_EFFECT) {
          planned = true;
          if (moment === "planned") retarget();
        }
        return held;
      };
      const { job, queued } = await s.merge();
      assert.equal(job.outcome?.reason, "base-changed", moment);
      assert.equal(merged(s), 0, moment);
      const next = queued.map(({ kind }) => kind);
      assert.deepEqual(next, ["run.merge"], "the gate decides again");
      assert.equal(reason(await s.gate()), "base-stacked", moment);
    }
  });

  it("a base that cannot be judged is no merge", async () => {
    for (const op of ["repo.defaultBranch", "prs.list"] as const) {
      const s = stacked();
      s.h.host.fail(op, "forbidden");
      const { job } = await s.gate();
      assert.equal(job.outcome?.reason, "unreadable", op);
      assert.deepEqual(job.outcome.blockers, [{ id: "base-branch", detail: "unreadable" }]);
      assert.notEqual(reason(await s.merge()), "merged", op);
      assert.equal(merged(s), 0);
    }
  });

  it("shadow mode decides the same and keeps the base with it", async () => {
    const s = stacked();
    s.h.mode = "shadow";
    const row = () => s.h.shadowDecisions.read(s.key, s.pr.headSha);
    await s.gate();
    const base = { branch: PARENT, stackedOn: s.parent.ref.number };
    const waits = await row();
    assert.equal(waits?.outcome, "would-merge-if");
    assert.deepEqual(waits.onlyIf, [{ condition: "base-branch", reason: "base-stacked", base }]);
    s.h.host.editPr(s.parent.ref, { state: "closed" });
    await s.gate();
    const refused = await row();
    assert.equal(refused?.outcome, "would-not-merge");
    assert.deepEqual(refused.because, [
      {
        ...{ condition: "base-branch", reason: "base-not-allowed" },
        base: { branch: PARENT, stackedOn: null },
      },
    ]);
    assert.deepEqual(s.h.host.writes(), []);
  });

  it("puts no text of the branch name into a sentence", () => {
    const branch = "x`@mona](https://bad.example) <b>";
    for (const stackedOn of [7, null]) {
      const base = { ok: true, value: { branch, mergesInto: false, stackedOn } } as const;
      const result = evaluateGate([baseBranch], passingSnapshot(), context({ base }));
      assert.equal(result.kind, "blocked");
      const said = JSON.stringify(result.blockers);
      assert.ok(!/[@<>\][]mona|<b>|https:|x`/u.test(said), said);
    }
  });
});
