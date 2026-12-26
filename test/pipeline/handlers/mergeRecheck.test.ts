import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { Job } from "../../../src/core/types.js";
import type { PullRequest } from "../../../src/forge/types.js";
import { UNIVERSAL_PREDICATES } from "../../../src/pipeline/gate/index.js";
import { MERGE_EFFECT } from "../../../src/pipeline/handlers/mergeIo.js";
import { composeGate } from "../../../src/policy/compose.js";
import { toRulePredicates } from "../../../src/policy/rules/index.js";
import type { RuleFacts } from "../../../src/policy/rules/index.js";
import { createAgentReviewer } from "../../../src/reviewers/agent.js";
import { createReviewerRegistry } from "../../../src/reviewers/registry.js";
import type { AgentReviewRecord } from "../../../src/reviewers/types.js";
import { FakeAgentReviewLauncher } from "../../fakes/agentReviewLauncher.js";
import { BOB, BOT, MONA } from "./harness.js";
import type { RunReport } from "./harness.js";
import { createStageHarness } from "./stageHarness.js";
import type { StageHarness } from "./stageHarness.js";
import { ON_MAIN } from "../../fakes/reviewedBase.js";

const MINUTE = 60_000;

interface Scene {
  readonly h: StageHarness;
  readonly pr: PullRequest;
  readonly key: string;
  merge(): Promise<RunReport>;
}

/** What the agent reviewer "second" answered. It is on no code host, so only the external verdict sees it. */
function answer(s: Scene, result: AgentReviewRecord["result"], id: string): void {
  s.h.reviewsByAgents = [
    {
      reviewerId: "second",
      head: s.pr.headSha,
      at: s.h.clock.now().toISOString(),
      id,
      runner: "runner-b",
      author: { kind: "not-hail" },
      result,
    },
  ];
}

function internal(s: Scene, verdict: "pass" | "changes"): Promise<unknown> {
  const { key: threadKey, pr } = s;
  return s.h.verdicts.record({
    threadKey,
    headSha: pr.headSha,
    source: "internal",
    verdict,
    cycle: 1,
    detail: ON_MAIN,
  });
}

/** A pull request that every condition lets through: both reviews passed and a person approved, as a rule demands. */
async function passing(): Promise<Scene> {
  const h = createStageHarness({ stages: { internal: "required", external: "required" } });
  const pr = h.addOptedInPr();
  const s: Scene = {
    h,
    pr,
    key: h.threadKey(pr.ref),
    merge: () =>
      h.run(h.jobFor("run.merge", pr.ref, { headSha: pr.headSha, execute: true }, "execute")),
  };
  const policy = {
    maxSummonsPerHead: 1,
    silenceMinutes: 20,
    summonIdentity: "bot",
    autoReviewsOnPush: false,
    allowTimeBoundApproval: false,
  } as const;
  const second = createAgentReviewer(
    { kind: "agent", id: "second", independence: "allow", policy },
    new FakeAgentReviewLauncher(),
  );
  h.setup = {
    chain: { mode: "all", reviewers: ["second"] },
    reviewers: createReviewerRegistry([second]),
    waitMs: 60 * MINUTE,
  };
  h.gateConfig = {
    ...h.gateConfig,
    internalReview: "required",
    externalReview: "required",
    allowUnreviewed: false,
  };
  h.composeRules = (facts) => {
    const { required } = toRulePredicates({ "human-approvals": "required" }, {
      ...facts,
      bots: { ids: [BOT.id ?? ""], logins: [BOT.login] },
    } as RuleFacts);
    const invariantIds = UNIVERSAL_PREDICATES.map((predicate) => predicate.id);
    return {
      predicates: composeGate([...UNIVERSAL_PREDICATES, ...required], [], { invariantIds }),
      advisories: () => [],
      notice: (notice) => notice,
    };
  };
  h.host.addReview(pr.ref, { author: MONA, state: "approved", commit: pr.headSha });
  answer(s, { kind: "approved" }, "run-1");
  await internal(s, "pass");
  return s;
}

/** Runs `change` right after the merge was reserved, so after it was planned and before the last look. */
function betweenPlanAndCall(s: Scene, change: () => unknown): void {
  const reserve = s.h.effects.reserve.bind(s.h.effects);
  s.h.effects.reserve = async (threadKey, kind, key, head) => {
    const held = await reserve(threadKey, kind, key, head);
    if (kind === MERGE_EFFECT) await change();
    return held;
  };
}

const sent = (s: Scene): number => s.h.host.callsTo("prs.merge").length;
const followUps = (queued: readonly Job[]): unknown[] =>
  queued.map((job) => [job.kind, job.payload["execute"]]);

/** Each change touches one read of the pull request and no other. */
const CHANGES: Readonly<Record<string, (s: Scene) => unknown>> = {
  "the head moved": (s) => s.h.host.pushHead(s.pr.ref),
  "a check turned red": (s) => (s.h.world.checks = "red"),
  "a thread was opened": (s) => s.h.host.addThread(s.pr.ref, { author: BOB, body: "please look" }),
  "a person's approval was withdrawn": (s) =>
    s.h.host.addReview(s.pr.ref, { author: MONA, state: "dismissed" }),
  "a person asked for changes": (s) => {
    s.h.permissions.setPermission("u-bob", "write");
    s.h.host.addReview(s.pr.ref, { author: BOB, state: "changes_requested" });
  },
  "a hold was written into the description": (s) =>
    s.h.host.editPr(s.pr.ref, { body: "Adds a widget.\n\nbot:hold-merge until Friday" }),
  "a hold was written in a comment that no job has handled": (s) =>
    s.h.host.addComment({ kind: "pr", ...s.pr.ref }, MONA, "bot:hold"),
  "the external verdict changed": (s) => {
    s.h.clock.advance(MINUTE);
    const finding = { source: "review", id: "f-1", body: "Off by one" } as const;
    answer(s, { kind: "changes", findings: [finding] }, "run-2");
  },
  "the internal verdict changed": (s) => internal(s, "changes"),
};

describe("merge executor: the last look at the pull request", () => {
  it("merges when nothing changed", async () => {
    const s = await passing();
    assert.equal((await s.merge()).job.outcome?.reason, "merged");
    assert.equal(sent(s), 1);
  });

  for (const [what, change] of Object.entries(CHANGES)) {
    it(`sends nothing when, before the job ran, ${what}`, async () => {
      const s = await passing();
      await change(s);
      const { queued } = await s.merge();
      assert.equal(sent(s), 0);
      assert.deepEqual(followUps(queued), [["run.merge", undefined]], "the gate decides again");
    });

    it(`sends nothing when, between planning and the call, ${what}`, async () => {
      const s = await passing();
      betweenPlanAndCall(s, () => change(s));
      const { queued } = await s.merge();
      assert.equal(sent(s), 0);
      assert.equal(await s.h.effects.get(s.key, MERGE_EFFECT, s.pr.headSha), null);
      assert.deepEqual(followUps(queued), [["run.merge", undefined]], "the gate decides again");
    });
  }

  it("sends nothing when one of the last reads fails, and leaves a job that looks again", async () => {
    const reads = [
      "prs.get",
      "checks.atCommit",
      "threads.list",
      "reviews.approvals",
      "reviews.list",
      "comments.list",
    ] as const;
    for (const read of reads) {
      for (const failure of ["transient", "forbidden"] as const) {
        const s = await passing();
        betweenPlanAndCall(s, () => s.h.host.fail(read, failure));
        const { job, queued } = await s.merge();
        assert.equal(sent(s), 0, `${read} ${failure}`);
        const again = job.state === "queued" || queued.some((next) => next.kind === "run.merge");
        assert.ok(again, `${read} ${failure}: ${job.outcome?.reason ?? job.state}`);
      }
    }
  });

  it("tells people about a request that does not block and came after planning, before it merges", async () => {
    const said = (s: Scene): string[] =>
      s.h.host
        .peekComments({ kind: "pr", ...s.pr.ref })
        .map(({ body }) => body)
        .filter((body) => body.includes("does NOT block"));
    const ask = (s: Scene) =>
      s.h.host.addReview(s.pr.ref, { author: BOB, state: "changes_requested" });
    const s = await passing();
    betweenPlanAndCall(s, () => ask(s));
    await s.merge();
    assert.deepEqual([sent(s), said(s).length], [1, 1]);

    const silent = await passing();
    betweenPlanAndCall(silent, () => {
      ask(silent);
      silent.h.host.fail("comments.post", "transient");
    });
    await silent.merge();
    assert.deepEqual([sent(silent), said(silent).length], [0, 0], "untold is not merged");
  });

  it("scans nothing itself", async () => {
    const s = await passing();
    await s.merge();
    assert.deepEqual(s.h.scanJobs, []);
  });

  it("shadow mode takes the same last look", async () => {
    const s = await passing();
    s.h.mode = "shadow";
    const get = s.h.host.prs.get.bind(s.h.host.prs);
    let reads = 0;
    s.h.host.prs.get = (ref) => {
      reads += 1;
      if (reads === 2) s.h.world.checks = "red";
      return get(ref);
    };
    const { job } = await s.merge();
    assert.notEqual(job.outcome?.reason, "merge-shadowed");
    assert.equal(await s.h.effects.get(s.key, MERGE_EFFECT, s.pr.headSha), null);
  });
});
