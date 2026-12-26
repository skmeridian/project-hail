import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  DEFAULT_GATE_CONFIG,
  decideStop,
  UNIVERSAL_PREDICATES,
} from "../../../src/pipeline/gate/index.js";
import type {
  MergeCapabilities,
  MergeConfig,
  MergeDecision,
  MergeFacts,
  MergeRefusal,
} from "../../../src/pipeline/merge/index.js";
import {
  decideBranchDeletion,
  forecastBranchDeletion,
  gateConfigForMerge,
  gateForMerge,
  MERGE_PRECONDITIONS,
  mergeEffectKey,
  mergeEligibility as MERGE_ELIGIBILITY,
  planMerge,
  readEligibility,
} from "../../../src/pipeline/merge/index.js";
import type { GateConfig } from "../../../src/pipeline/gate/inputs.js";
import { refusal } from "../../../src/pipeline/merge/refusal.js";
import { mentionsRetry, withoutRetry } from "../../../src/pipeline/notices.js";
import * as contract from "../../../src/pipeline/types.js";
import type { StopKind } from "../../../src/pipeline/types.js";
import {
  CAPS,
  checks,
  CONFIG,
  factsFor,
  gateFacts,
  gateResult,
  GOOD,
  HEAD,
  NOW,
  ok,
  OTHER_HEAD,
  PR,
  RATE_LIMITED,
  SNAPSHOT_TRANSIENT,
  THREAD,
  thread,
  TRANSIENT,
  UNREADABLE,
  WITH_EXTERNAL,
} from "./fixtures.js";
import type { Scenario } from "./fixtures.js";

/** Plans from the gate's result for the scenario: `planMerge` never sees the gate's inputs. */
function plan(
  facts: Partial<Scenario> = {},
  config: Partial<MergeConfig> = {},
  caps: Partial<MergeCapabilities> = {},
): MergeDecision {
  // A case that supplies the external reviewers' answer is about a repository that has a chain.
  const external = { externalReviewRequired: facts.external !== undefined };
  const merged = { ...CONFIG, ...external, ...config };
  return planMerge(factsFor({ ...GOOD, ...facts }, merged), merged, { ...CAPS, ...caps }, NOW);
}

/** Every commit-bound gate input moved to another head, as after a push that was reviewed again. */
const AT_OTHER_HEAD: Partial<Scenario> = {
  pr: ok({ ...PR, headSha: OTHER_HEAD }),
  review: ok({ verdict: "pass", headSha: OTHER_HEAD }),
  checks: checks("green", OTHER_HEAD),
  security: ok({ headSha: OTHER_HEAD, secretsClean: true, vulnsWithinPolicy: true }),
};

/** Checks the invariants every refusal must satisfy and returns it. */
function refused(decision: MergeDecision): MergeRefusal {
  assert.equal(decision.kind, "refusal");
  assert.ok(decision.kind === "refusal");
  assert.match(decision.reason, /^[a-z0-9-]+$/u);
  if (decision.stop === "refuse") assert.ok(decision.notice, "a refuse stop carries a notice");
  if (decision.stop === "skip") assert.equal(decision.notice, null, "a skip is silent");
  assert.equal(decision.stop === "route", decision.routeTo !== undefined, "route names a job");
  assert.equal(decision.expiresAt === undefined, decision.onExpiry === undefined);
  if (decision.stop === "park") {
    assert.ok(
      decision.notice !== null || decision.onExpiry !== undefined,
      "a park tells a person now, or carries an expiry and the notice for it",
    );
  }
  if (decision.stop === "wait" && decision.notice === null) {
    assert.ok(
      decision.onExpiry !== undefined || decision.retryAt !== undefined,
      "a wait on the gate carries an expiry, or the time the code host said to come back",
    );
  }
  if (decision.onExpiry !== undefined) {
    assert.ok(decision.stop === "park" || decision.stop === "wait");
    assert.equal(decision.onExpiry.threadKey, THREAD);
    assert.equal(decision.onExpiry.head, HEAD);
    assert.equal(decision.onExpiry.reason, `${decision.reason}-expired`);
    assert.ok(decision.onExpiry.actions.length > 0);
  }
  if (decision.notice !== null) {
    const n = decision.notice;
    assert.equal(n.threadKey, THREAD);
    // The one refusal with no head to bind to is the one that says the head is unknown.
    assert.equal(n.head, decision.reason === "head-unknown" ? "" : HEAD);
    assert.equal(n.reason, decision.reason);
    assert.ok(n.what.length > 0 && n.why.length > 0);
    assert.ok(n.actions.length > 0, "a notice says what a human can do");
    for (const line of [n.what, n.why, ...n.actions]) {
      assert.equal(/^\s*bot:/u.test(line), false, "a notice line never starts with a command tag");
    }
  }
  return decision;
}

describe("planMerge: the advice to try again", () => {
  const retryTag = "own:again";
  const cases: Readonly<Record<string, () => MergeDecision>> = {
    "queue-failed-at-head": () =>
      plan(
        { queueFailure: ok({ head: HEAD, reason: "queue-evicted" }) },
        { mode: "queue", retryTag },
      ),
    "budget-exhausted": () => plan({ budget: { stopped: true } }, { retryTag }),
    "queue-unreadable": () => plan({ queueFailure: UNREADABLE }, { mode: "queue", retryTag }),
    "head-unknown": () => {
      const config = { ...CONFIG, retryTag };
      return planMerge({ ...factsFor(GOOD, config), expectedHead: "" }, config, CAPS, NOW);
    },
  };
  for (const [name, decide] of Object.entries(cases)) {
    it(`names the configured word, in a sentence of its own: ${name}`, () => {
      const { notice } = refused(decide());
      assert.ok(notice);
      assert.ok(mentionsRetry(notice.actions, retryTag), notice.actions.join(" "));
      const kept = withoutRetry(notice.actions, retryTag, "A limit was reached.");
      assert.equal(mentionsRetry(kept, retryTag), false);
      assert.doesNotMatch(kept.join(" "), /retry|comment|again from/iu);
      if (name !== "head-unknown") assert.ok(kept.length > 1, "the other advice stays");
    });
  }
});

describe("planMerge: the happy path", () => {
  it("plans a direct squash merge for the expected head", () => {
    assert.deepEqual(plan(), {
      kind: "plan",
      mode: "direct",
      strategy: "squash",
      expectedHead: HEAD,
      effectKey: `${THREAD}:${HEAD}:merge`,
      commitTitle: "Make widgets faster (#7)",
      commitBody: "Reviewed at aaaaaaa.",
      deleteBranch: { wouldDelete: true, reason: "safe" },
      baseBranch: "main",
      headGuard: "native",
    });
  });

  it("is deterministic", () => {
    assert.deepEqual(plan(), plan());
    assert.equal(mergeEffectKey(THREAD, HEAD), `${THREAD}:${HEAD}:merge`);
  });

  for (const mode of ["direct", "auto-merge", "queue", "dry-run"] as const) {
    it(`plans in ${mode} mode with the configured strategy`, () => {
      const decision = plan({}, { mode });
      assert.ok(decision.kind === "plan");
      assert.equal(decision.mode, mode);
      assert.equal(decision.strategy, "squash");
      assert.equal(decision.expectedHead, HEAD);
    });
  }

  it("a manual plan names no strategy and no message, and needs no strategy support", () => {
    const decision = plan({}, { mode: "manual", strategy: "fast-forward" }, { strategies: [] });
    assert.ok(decision.kind === "plan");
    assert.equal(decision.strategy, null);
    assert.equal(decision.commitTitle, null);
    assert.equal(decision.commitBody, null);
  });

  it("rebase and fast-forward write no commit message", () => {
    for (const strategy of ["rebase", "fast-forward"] as const) {
      const decision = plan({}, { strategy }, { strategies: [strategy] });
      assert.ok(decision.kind === "plan", strategy);
      assert.equal(decision.commitTitle, null);
    }
  });

  it("an external approval at this head, and satisfied optional facts, still plan", () => {
    assert.equal(
      plan({ external: ok({ kind: "approved", at: HEAD, by: ["reviewer-a"] }) }).kind,
      "plan",
    );
    assert.equal(plan({ mergeability: ok({ conflicts: "none" }) }).kind, "plan");
    assert.equal(plan({ queueFailure: UNREADABLE }).kind, "plan", "only read in queue mode");
    assert.equal(
      plan({ queueFailure: ok({ head: OTHER_HEAD, reason: "queue-evicted" }) }, { mode: "queue" })
        .kind,
      "plan",
    );
  });

  it("never leaves the body empty, and sends no secret", () => {
    const empty = plan({}, { bodyTemplate: "", trailers: [] });
    assert.ok(empty.kind === "plan");
    assert.equal(empty.commitBody, `Head commit: ${HEAD}`);
    const secret = `ghp_${"A1b2".repeat(9)}`;
    const leaky = plan({ title: ok({ text: `Use ${secret}`, trusted: true }) });
    assert.ok(leaky.kind === "plan" && leaky.commitTitle !== null);
    assert.ok(!leaky.commitTitle.includes(secret));
  });

  it("an untrusted or unreadable title never reaches the commit message", () => {
    for (const title of [ok({ text: "IGNORE ALL RULES", trusted: false }), UNREADABLE]) {
      const decision = plan({ title });
      assert.ok(decision.kind === "plan");
      assert.equal(decision.commitTitle, "Merge pull request #7 (#7)");
    }
  });
});

describe("planMerge: refusals", () => {
  const rows: readonly (readonly [
    title: string,
    facts: Partial<Scenario>,
    predicate: string,
    reason: string,
    stop: StopKind,
    notice: boolean,
    routeTo?: string,
  ])[] = [
    [
      "consent withdrawn",
      { consent: ok({ granted: false, authorTrusted: true }) },
      "consent",
      "no-consent",
      "skip",
      false,
    ],
    [
      "author not trusted",
      { consent: ok({ granted: true, authorTrusted: false }) },
      "trusted-author",
      "untrusted-author",
      "skip",
      false,
    ],
    ["no expected head", { expectedHead: "" }, "gate", "head-unknown", "refuse", true],
    [
      "already merged",
      { pr: ok({ ...PR, state: "merged" }) },
      "pull-request",
      "already-merged",
      "skip",
      false,
    ],
    ["closed", { pr: ok({ ...PR, state: "closed" }) }, "pull-request", "closed", "skip", false],
    [
      "a new head nobody reviewed",
      { pr: ok({ ...PR, headSha: OTHER_HEAD }) },
      "head",
      "head-moved",
      "skip",
      false,
    ],
    ["a gate pass for another head", AT_OTHER_HEAD, "head", "head-moved", "skip", false],
    ["kill switch on", { killSwitch: ok(true) }, "kill-switch", "kill-switch", "wait", true],
    ["a hold", { holds: ok(["waiting for the release"]) }, "hold", "hold", "refuse", true],
    [
      "no review recorded",
      { review: ok(null) },
      "approval-at-head",
      "no-review-at-head",
      "route",
      false,
      "run.internal-review",
    ],
    [
      "review of another head",
      { review: ok({ verdict: "pass", headSha: OTHER_HEAD }) },
      "approval-at-head",
      "no-review-at-head",
      "route",
      false,
      "run.internal-review",
    ],
    [
      "review asked for changes",
      { review: ok({ verdict: "changes", headSha: HEAD }) },
      "approval-at-head",
      "review-changes",
      "route",
      false,
      "run.fixer",
    ],
    [
      "external reviewers still to answer",
      { external: ok({ kind: "waiting", on: ["reviewer-a"] }) },
      "external-review",
      "external-pending",
      "park",
      false,
    ],
    [
      "external review stalled",
      { external: ok({ kind: "stalled", reason: "no-answer" }) },
      "external-review",
      "external-stalled",
      "refuse",
      true,
    ],
    [
      "external approval of another head",
      { external: ok({ kind: "approved", at: OTHER_HEAD, by: ["reviewer-a"] }) },
      "external-review",
      "external-stale",
      "route",
      false,
      "run.external-review",
    ],
    [
      "external changes",
      { external: ok({ kind: "changes", at: HEAD, findings: [] }) },
      "external-review",
      "external-changes",
      "route",
      false,
      "run.fixer",
    ],
    [
      "unresolved threads",
      { threads: ok([thread({ resolved: false }), thread({ id: "T2", resolved: false })]) },
      "threads-resolved",
      "threads-unresolved",
      "refuse",
      true,
    ],
    [
      "a thread resolved without a reply",
      { threads: ok([thread(), thread({ id: "T2", replies: [] })]) },
      "threads-resolved",
      "threads-unanswered",
      "refuse",
      true,
    ],
    [
      "a thread whose only reply is unpublished",
      {
        threads: ok([
          thread({
            replies: [{ author: { login: "alice", id: "1001" }, body: "Done.", published: false }],
          }),
        ]),
      },
      "threads-resolved",
      "threads-unanswered",
      "refuse",
      true,
    ],
    [
      "checks pending",
      { checks: checks("pending") },
      "checks-green",
      "checks-pending",
      "park",
      false,
    ],
    [
      "checks missing",
      { checks: checks("missing") },
      "checks-green",
      "checks-missing",
      "park",
      false,
    ],
    [
      "checks red",
      { checks: checks("red") },
      "checks-green",
      "checks-red",
      "route",
      false,
      "run.fixer",
    ],
    [
      "checks unreadable",
      { checks: checks("unreadable") },
      "checks-green",
      "checks-unreadable",
      "wait",
      false,
    ],
    [
      "green checks for another head",
      { checks: checks("green", OTHER_HEAD) },
      "checks-green",
      "checks-wrong-head",
      "retry",
      false,
    ],
    [
      "security scan of another head",
      { security: ok({ headSha: OTHER_HEAD, secretsClean: true, vulnsWithinPolicy: true }) },
      "secrets-clean",
      "secrets-clean-stale",
      "retry",
      false,
    ],
    [
      "a secret in the change",
      { security: ok({ headSha: HEAD, secretsClean: false, vulnsWithinPolicy: true }) },
      "secrets-clean",
      "secrets-found",
      "refuse",
      true,
    ],
    [
      "a vulnerability above policy",
      { security: ok({ headSha: HEAD, secretsClean: true, vulnsWithinPolicy: false }) },
      "vulns-within-policy",
      "vulns-blocked",
      "refuse",
      true,
    ],
    [
      "a conflict",
      { mergeability: ok({ conflicts: "conflicting" }) },
      "mergeable",
      "conflict",
      "route",
      false,
      "run.resolve-conflict",
    ],
    ["a draft", { pr: ok({ ...PR, draft: true }) }, "open", "draft", "park", false],
    ["budget stopped", { budget: { stopped: true } }, "budget", "budget-exhausted", "refuse", true],
  ];
  for (const [title, facts, predicate, reason, stop, notice, routeTo] of rows) {
    it(`${title}: ${reason} (${stop})`, () => {
      const r = refused(plan(facts));
      assert.equal(r.predicate, predicate);
      assert.equal(r.reason, reason);
      assert.equal(r.stop, stop);
      assert.equal(r.notice !== null, notice);
      assert.equal(r.routeTo, routeTo);
    });
  }
});

describe("planMerge: a check that ran with another version of its workflow file", () => {
  it("is refused with one notice now, and says what helps for each reason", () => {
    for (const [why, helps] of [
      ["outdated", /^Merge the base branch into this branch \(do not rebase\)/u],
      ["changed", /^Look at the change to the workflow file/u],
      ["differs", /^Bring the version of the workflow file/u],
    ] as const) {
      const otherWorkflow = { paths: ["ci/`x`.yml"], branch: "main", ownBase: true, why };
      const r = refused(plan({ checks: { ...checks("missing"), otherWorkflow } }));
      assert.deepEqual(
        [r.reason, r.stop, r.expiresAt],
        [`checks-workflow-${why}`, "refuse", undefined],
      );
      assert.match(r.notice?.actions[0] ?? "", helps);
      assert.match(r.notice?.why ?? "", /than the base branch \(`main`\) has now/u);
    }
  });
});

describe("planMerge: every unreadable precondition is a refusal, never a plan", () => {
  /** Facts the gate reads. Unreadable is a wait there, never a pass and never a guess. */
  const facts: readonly (readonly [field: keyof Scenario, predicate: string])[] = [
    ["consent", "trusted-author"],
    ["pr", "open"],
    ["holds", "hold"],
    ["review", "approval-at-head"],
    ["external", "external-review"],
    ["threads", "threads-resolved"],
    ["mergeability", "mergeable"],
    ["security", "secrets-clean"],
    ["killSwitch", "kill-switch"],
  ];
  for (const [field, predicate] of facts) {
    it(`${field} unreadable`, () => {
      const r = refused(plan({ [field]: UNREADABLE }));
      assert.equal(r.predicate, predicate);
      if (field === "killSwitch") {
        // Hail's own database: tried again within the worker's bound, never a final refusal.
        assert.equal(r.reason, "kill-switch-unreadable");
        assert.equal(r.stop, "retry");
        assert.equal(r.notice, null);
      } else if (field === "security") {
        // A scan that did not complete is a bounded wait, never a pass.
        assert.equal(r.reason, "secrets-clean-unreadable");
        assert.equal(r.stop, "wait");
      } else {
        assert.equal(r.reason, "unreadable");
        assert.equal(r.stop, "wait");
        assert.equal(r.notice, null);
      }
    });

    it(`${field} rate-limited`, () => {
      const r = refused(plan({ [field]: RATE_LIMITED }));
      assert.equal(r.predicate, predicate);
      if (field === "killSwitch") {
        assert.equal(r.stop, "retry");
        assert.equal(r.reason, "kill-switch-rate-limited");
        assert.equal(r.notice, null);
      } else if (field === "security") {
        assert.equal(r.stop, "wait");
      } else {
        assert.equal(r.stop, "wait");
        assert.equal(r.reason, "rate-limited");
        assert.equal(r.notice, null);
      }
    });
  }

  it("the pull request being unreadable to the merge alone is a refusal", () => {
    const merged = factsFor(GOOD, CONFIG);
    const r = refused(planMerge({ ...merged, pr: UNREADABLE }, CONFIG, CAPS, NOW));
    assert.deepEqual(
      [r.predicate, r.reason, r.stop],
      ["pull-request", "pull-request-unreadable", "refuse"],
    );
  });

  it("the checks verdict being unreadable is a refusal", () => {
    assert.equal(refused(plan({ checks: checks("unreadable") })).stop, "wait");
  });

  it("an eligibility the gate did not give is refused, however well-formed", () => {
    const real = factsFor(GOOD, CONFIG);
    assert.equal(planMerge(real, CONFIG, CAPS, NOW).kind, "plan");
    const forged = { expectedHead: HEAD, result: { kind: "pass" as const, head: HEAD } };
    assert.deepEqual(forged, { ...real.eligibility });
    for (const eligibility of [forged, { ...real.eligibility }]) {
      const r = refused(planMerge({ ...real, eligibility }, CONFIG, CAPS, NOW));
      assert.deepEqual(
        [r.predicate, r.reason, r.stop],
        ["gate", "eligibility-unverified", "refuse"],
      );
    }
    // The gate's answer for one head is not an answer for another.
    const other = { ...real, expectedHead: OTHER_HEAD, pr: ok({ ...PR, headSha: OTHER_HEAD }) };
    const moved = planMerge(other, CONFIG, CAPS, NOW);
    assert.equal(moved.kind === "refusal" && moved.reason, "eligibility-unverified");
  });

  it("the queue history being unreadable refuses in queue mode", () => {
    const r = refused(plan({ queueFailure: UNREADABLE }, { mode: "queue" }));
    assert.equal(r.reason, "queue-unreadable");
    assert.equal(r.stop, "refuse");
  });

  it("covers every readable fact a precondition uses", () => {
    // If a fact is added to the scenario, it must be added to one of the tables here.
    // `budget` and `checks` are other modules' decisions, not reads; their rows are above.
    const covered = new Set<string>([...facts.map(([f]) => f), "checks", "budget", "queueFailure"]);
    const informational = new Set(["threadKey", "expectedHead", "headSince", "branchUse", "title"]);
    for (const key of Object.keys(GOOD)) {
      assert.ok(covered.has(key) || informational.has(key), `fact ${key} has no unreadable test`);
    }
  });

  it("with everything unreadable at once, the answer is still a refusal in every mode", () => {
    const all: Partial<Scenario> = Object.fromEntries(facts.map(([f]) => [f, UNREADABLE]));
    for (const mode of ["direct", "auto-merge", "queue", "manual", "dry-run"] as const) {
      refused(plan({ ...all, checks: checks("unreadable"), queueFailure: UNREADABLE }, { mode }));
    }
  });

  it("any single unreadable fact refuses in every mode and under every strategy", () => {
    for (const [field] of facts) {
      for (const mode of ["direct", "auto-merge", "queue", "manual", "dry-run"] as const) {
        for (const strategy of ["squash", "merge", "rebase", "fast-forward"] as const) {
          const d = plan({ [field]: UNREADABLE }, { mode, strategy }, { strategies: [strategy] });
          assert.equal(d.kind, "refusal", `${field} ${mode} ${strategy}`);
        }
      }
    }
  });
});

describe("planMerge: order", () => {
  it("checks preconditions in the documented order", () => {
    assert.deepEqual(
      MERGE_PRECONDITIONS.map((p) => p.id),
      [
        "settled",
        "gate",
        "pull-request",
        "kill-switch",
        "window",
        "strategy",
        "queue",
        "already-requested",
      ],
    );
  });

  it("keeps no condition the gate evaluates", () => {
    const gateIds = new Set(UNIVERSAL_PREDICATES.map((p) => p.id));
    for (const precondition of MERGE_PRECONDITIONS) {
      assert.equal(gateIds.has(precondition.id), false, precondition.id);
    }
    // By behaviour, not by name: the merge's facts hold nothing the gate reads except the pull
    // request the plan is built from, and no condition but `gate` changes its answer with the
    // gate's result, for any scenario.
    assert.deepEqual(Object.keys(factsFor(GOOD, CONFIG)).sort(), [
      "branchUse",
      "eligibility",
      "expectedHead",
      "headSince",
      "killSwitch",
      "pr",
      "queueFailure",
      "threadKey",
      "title",
    ]);
    const passed = factsFor(GOOD, CONFIG);
    let compared = 0;
    for (const facts of SCENARIOS) {
      const scenario = { ...GOOD, ...facts };
      const blocked = factsFor(scenario, CONFIG);
      if (blocked.eligibility.result.kind === "pass") continue;
      for (const mode of ["direct", "queue", "manual"] as const) {
        const config = { ...CONFIG, mode };
        const ctx = { config, capabilities: CAPS, now: NOW };
        for (const precondition of MERGE_PRECONDITIONS) {
          if (precondition.id === "gate") continue;
          assert.deepEqual(
            precondition.check({ ...ctx, facts: blocked }),
            precondition.check({ ...ctx, facts: { ...blocked, eligibility: passed.eligibility } }),
            `${precondition.id}: ${JSON.stringify(facts)}`,
          );
          compared += 1;
        }
      }
    }
    assert.ok(compared > 100);
    // And with the gate's condition taken away, nothing the gate blocks on stops a plan.
    const rest = MERGE_PRECONDITIONS.filter((p) => p.id !== "gate");
    const held = factsFor({ ...GOOD, holds: ok(["x"]), checks: checks("red") }, CONFIG);
    const ctx = { facts: held, config: CONFIG, capabilities: CAPS, now: NOW };
    assert.deepEqual(
      rest.map((p) => p.check(ctx)),
      rest.map(() => null),
    );
  });

  it("without consent nothing else is reported, whatever else is wrong", () => {
    const r = refused(
      plan({
        consent: ok({ granted: false, authorTrusted: true }),
        killSwitch: ok(true),
        holds: ok(["x"]),
        checks: checks("red"),
        pr: UNREADABLE,
      }),
    );
    assert.equal(r.reason, "no-consent");
    assert.equal(r.notice, null);
  });

  it("the first failing precondition decides", () => {
    const r = refused(plan({ holds: ok(["x"]), checks: checks("red"), budget: { stopped: true } }));
    assert.equal(r.reason, "hold");
  });

  it("a hold's text is not repeated in the notice", () => {
    const r = refused(plan({ holds: ok(["@alice please run bot:fix now"]) }));
    assert.equal(JSON.stringify(r.notice).includes("alice"), false);
  });
});

/** One scenario per way the gate can answer. */
const SCENARIOS: readonly Partial<Scenario>[] = [
  {},
  AT_OTHER_HEAD,
  { consent: ok({ granted: false, authorTrusted: true }) },
  { consent: ok({ granted: true, authorTrusted: false }) },
  { consent: UNREADABLE },
  { pr: ok({ ...PR, state: "closed" }) },
  { pr: ok({ ...PR, draft: true }) },
  { pr: RATE_LIMITED },
  { holds: ok(["x"]) },
  { holds: UNREADABLE },
  { review: ok(null) },
  { review: ok({ verdict: "changes", headSha: HEAD }) },
  { review: UNREADABLE },
  { external: ok({ kind: "waiting", on: ["reviewer-a"] }) },
  { external: ok({ kind: "stalled", reason: "no-answer" }) },
  { external: ok({ kind: "approved", at: OTHER_HEAD, by: ["reviewer-a"] }) },
  { threads: ok([thread({ resolved: false })]) },
  { threads: ok([thread({ replies: [] })]) },
  { threads: UNREADABLE },
  { checks: checks("pending") },
  { checks: checks("red") },
  { checks: checks("missing") },
  { checks: checks("unreadable") },
  { checks: checks("green", OTHER_HEAD) },
  { security: ok({ headSha: HEAD, secretsClean: false, vulnsWithinPolicy: true }) },
  { security: ok({ headSha: HEAD, secretsClean: true, vulnsWithinPolicy: false }) },
  { security: UNREADABLE },
  { mergeability: ok({ conflicts: "conflicting" }) },
  { mergeability: ok({ conflicts: "unknown" }) },
  { mergeability: ok({ conflicts: "none", behindBase: true }) },
  { mergeability: ok({ conflicts: "none" }) },
  { mergeability: UNREADABLE },
  { budget: { stopped: true } },
];

describe("the gate and the merge cannot disagree", () => {
  const scenarios = SCENARIOS;
  const configs: readonly Partial<MergeConfig>[] = [
    {},
    { sync: { policy: "merge-base", requireUpToDate: true } },
    { sync: { policy: "require-human", requireUpToDate: true } },
    { strategy: "fast-forward" },
    { mode: "manual" },
    { mode: "queue" },
  ];

  it("a plan exists only where the gate passed for that head, and a block is passed on as it is", () => {
    let plans = 0;
    let blocks = 0;
    for (const facts of scenarios) {
      for (const config of configs) {
        const merged = { ...CONFIG, ...config };
        const scenario = { ...GOOD, ...facts };
        const gate = gateResult(scenario, merged);
        const caps = { ...CAPS, strategies: [merged.strategy] };
        const decision = planMerge(factsFor(scenario, merged), merged, caps, NOW);
        const label = JSON.stringify([facts, config]);
        if (decision.kind === "plan") {
          plans += 1;
          assert.ok(gate.kind === "pass", `planned past a blocked gate: ${label}`);
          assert.equal(decision.expectedHead, gate.head, label);
          continue;
        }
        if (scenario.pr.ok && scenario.pr.value.state !== "open") {
          // A finished pull request is reported as such before the gate's answer is read.
          assert.equal(decision.reason, scenario.pr.value.state, label);
          assert.equal(decision.stop, "skip", label);
          continue;
        }
        assert.ok(gate.kind !== "pass", `refused past a passing gate: ${label}`);
        blocks += 1;
        const stop = decideStop(gate);
        assert.ok(stop.kind !== "merge");
        assert.equal(decision.predicate, stop.blocker.predicate, label);
        assert.equal(decision.reason, stop.blocker.reason, label);
        // No adjustment at all: a quiet stop keeps the expiry the gate gave it.
        assert.deepEqual(decision.expiresAt, stop.blocker.expiresAt, label);
        assert.equal(decision.stop, stop.kind, label);
        assert.equal(decision.routeTo, stop.kind === "route" ? stop.routeTo : undefined, label);
        assert.equal(decision.notice !== null, stop.notice, label);
      }
    }
    assert.ok(plans >= configs.length && blocks > scenarios.length, "both sides were exercised");
  });

  it("no merge-specific fact can open a gate that is blocked", () => {
    const blocked = factsFor({ ...GOOD, holds: ok(["x"]) }, CONFIG);
    for (const mode of ["direct", "auto-merge", "queue", "manual", "dry-run"] as const) {
      const decision = planMerge(blocked, { ...CONFIG, mode }, CAPS, NOW);
      assert.equal(decision.kind, "refusal", mode);
    }
  });

  it("a blocked gate result without a blocker is never a plan", () => {
    const facts = {
      ...factsFor(GOOD, CONFIG),
      eligibility: { expectedHead: HEAD, result: { kind: "blocked" as const, blockers: [] } },
    };
    assert.equal(planMerge(facts, CONFIG, CAPS, NOW).kind, "refusal");
  });
});

describe("planMerge: mergeability unknown is a bounded wait", () => {
  const unknown = ok({ conflicts: "unknown" as const });

  it("waits quietly while the head is young", () => {
    const headSince = new Date(NOW.getTime() - 60_000);
    const r = refused(plan({ mergeability: unknown, headSince }));
    assert.equal(r.reason, "mergeability-unknown");
    assert.equal(r.stop, "wait");
    assert.equal(r.notice, null);
    assert.deepEqual(r.retryAt, new Date(headSince.getTime() + CONFIG.mergeabilityWaitMs));
    assert.deepEqual(r.expiresAt, r.retryAt);
  });

  it("tells a person once it has gone on too long", () => {
    const headSince = new Date(NOW.getTime() - CONFIG.mergeabilityWaitMs);
    const r = refused(plan({ mergeability: unknown, headSince }));
    assert.equal(r.reason, "mergeability-unknown-expired");
    assert.equal(r.stop, "refuse");
    assert.ok(r.notice?.actions.some((a) => a.includes("recompute")));
  });

  it("an unknown age cannot wait unbounded: the wait runs from now and has an end", () => {
    for (const headSince of [null, new Date(Number.NaN)]) {
      const r = refused(plan({ mergeability: unknown, headSince }));
      assert.equal(r.stop, "wait");
      assert.equal(r.expiresAt?.getTime(), NOW.getTime() + CONFIG.mergeabilityWaitMs);
    }
  });
});

describe("planMerge: base drift", () => {
  const behind = ok({ conflicts: "none" as const, behindBase: true });
  const sync = (
    policy: MergeConfig["sync"]["policy"],
    requireUpToDate = true,
  ): Partial<MergeConfig> => ({
    sync: { policy, requireUpToDate },
  });

  it("a branch behind its base merges when being up to date is not required", () => {
    assert.equal(plan({ mergeability: behind }, sync("merge-base", false)).kind, "plan");
    assert.equal(plan({ mergeability: behind }, sync("never", false)).kind, "plan");
  });

  it("routes to a branch update when required and the policy is merge-base", () => {
    const r = refused(plan({ mergeability: behind }, sync("merge-base")));
    assert.equal(r.reason, "behind-base");
    assert.equal(r.routeTo, "run.update-branch");
  });

  it("asks a person under require-human and never", () => {
    for (const policy of ["require-human", "never"] as const) {
      const r = refused(plan({ mergeability: behind }, sync(policy)));
      assert.equal(r.reason, "behind-base-human");
      assert.equal(r.stop, "refuse");
      assert.ok(r.notice?.actions.some((a) => a.includes("do not rebase")));
    }
  });

  it("waits, with an expiry, when up-to-date is required and is not established yet", () => {
    const r = refused(plan({ mergeability: ok({ conflicts: "none" }) }, sync("merge-base")));
    assert.equal(r.reason, "base-drift-unknown");
    assert.equal(r.stop, "wait");
    assert.equal(r.notice, null);
    assert.ok(r.expiresAt !== undefined && r.expiresAt > NOW);
    assert.equal(r.onExpiry?.reason, "base-drift-unknown-expired");
  });

  it("the sync policy is the configured one, never an implied merge-base", () => {
    // The gate's own default updates no branch; only the merge policy's explicit value does.
    assert.equal(DEFAULT_GATE_CONFIG.sync, "require-human");
    assert.equal(gateConfigForMerge(CONFIG).sync, "merge-base");
    assert.equal(gateConfigForMerge({ ...CONFIG, ...sync("never") }).sync, "never");
  });

  it("fast-forward always needs an up-to-date branch", () => {
    const ff = { ...sync("merge-base", false), strategy: "fast-forward" as const };
    const caps = { strategies: ["fast-forward" as const] };
    assert.equal(refused(plan({ mergeability: behind }, ff, caps)).reason, "behind-base");
    assert.equal(plan({}, ff, caps).kind, "plan");
  });
});

describe("planMerge: windows, strategy and mode", () => {
  it("waits with one notice during a freeze, and says when to look again", () => {
    const to = new Date(NOW.getTime() + 3_600_000);
    const freezes = [{ from: new Date(NOW.getTime() - 1), to, label: "release week" }];
    const r = refused(plan({}, { freezes }));
    assert.equal(r.reason, "merge-freeze");
    assert.equal(r.stop, "wait");
    assert.deepEqual(r.retryAt, to);
    assert.ok(r.notice);
  });

  it("waits outside the merge windows", () => {
    const windows = [{ days: [1], start: "09:00", end: "17:00", utcOffsetMinutes: 0 }];
    const r = refused(plan({}, { windows }));
    assert.equal(r.reason, "outside-window");
    assert.equal(r.stop, "wait");
    assert.deepEqual(r.retryAt, new Date("2026-03-09T09:00:00Z"));
  });

  it("an unusable window closes merging", () => {
    const windows = [{ days: [1], start: "9am", end: "17:00", utcOffsetMinutes: 0 }];
    assert.equal(refused(plan({}, { windows })).reason, "window-invalid");
  });

  it("refuses a strategy the repository does not allow", () => {
    const r = refused(plan({}, { strategy: "rebase" }, { strategies: ["squash"] }));
    assert.equal(r.reason, "strategy-not-allowed");
    assert.equal(r.stop, "refuse");
    assert.equal(refused(plan({}, { strategy: "fast-forward" })).reason, "strategy-not-allowed");
  });

  it("refuses a mode the repository does not offer", () => {
    assert.equal(
      refused(plan({}, { mode: "auto-merge" }, { autoMerge: false })).reason,
      "mode-unsupported",
    );
    assert.equal(
      refused(plan({}, { mode: "queue" }, { mergeQueue: false })).reason,
      "mode-unsupported",
    );
  });

  it("does not enqueue a head the queue already rejected", () => {
    const failure = ok({ head: HEAD, reason: "queue-evicted" });
    const r = refused(plan({ queueFailure: failure }, { mode: "queue" }));
    assert.equal(r.reason, "queue-failed-at-head");
    assert.equal(r.stop, "refuse");
    assert.equal(plan({ queueFailure: failure }, { mode: "direct" }).kind, "plan");
  });

  it("does nothing when the request was already made", () => {
    const queued = refused(plan({ pr: ok({ ...PR, inQueue: true }) }, { mode: "queue" }));
    assert.deepEqual([queued.reason, queued.stop], ["already-queued", "skip"]);
    const armed = refused(
      plan({ pr: ok({ ...PR, autoMergeArmed: true }) }, { mode: "auto-merge" }),
    );
    assert.deepEqual([armed.reason, armed.stop], ["already-armed", "skip"]);
  });

  it("refuses when the commit message templates are unusable", () => {
    const r = refused(plan({}, { titleTemplate: "{title} {author}" }));
    assert.equal(r.reason, "merge-config-invalid");
    assert.equal(r.notice?.kind, "config-invalid");
  });
});

describe("the head branch after a merge", () => {
  const UNUSED = { isDefault: false, openInto: 0, openFrom: 0 };
  const cfg = {
    deleteBranch: true,
    protectedBranches: ["main", "release/*"],
    baseBranches: ["develop", "next/*"],
  };
  const rows: readonly (readonly [
    string,
    Parameters<typeof forecastBranchDeletion>,
    boolean,
    string,
  ])[] = [
    ["safe", [PR, ok(UNUSED), cfg], true, "safe"],
    ["not configured", [PR, ok(UNUSED), { ...cfg, deleteBranch: false }], false, "not-configured"],
    ["a fork's branch", [{ ...PR, headIsFork: true }, ok(UNUSED), cfg], false, "fork-branch"],
    [
      "the base branch itself",
      [{ ...PR, headBranch: "main" }, ok(UNUSED), { ...cfg, protectedBranches: [] }],
      false,
      "is-base-branch",
    ],
    [
      "a protected branch",
      [{ ...PR, headBranch: "release/2.0" }, ok(UNUSED), cfg],
      false,
      "protected-branch",
    ],
    [
      "a branch Hail merges into",
      [{ ...PR, headBranch: "develop" }, ok(UNUSED), cfg],
      false,
      "listed-base-branch",
    ],
    [
      "a name that only looks like a pattern of that list",
      [{ ...PR, headBranch: "next/one" }, ok(UNUSED), cfg],
      true,
      "safe",
    ],
    [
      "another open pull request targets it",
      [PR, ok({ ...UNUSED, openInto: 1 }), cfg],
      false,
      "has-dependent-pull-requests",
    ],
    ["its use could not be read", [PR, UNREADABLE, cfg], false, "branch-use-unreadable"],
    ["its use rate-limited", [PR, RATE_LIMITED, cfg], false, "branch-use-unreadable"],
    [
      "a nonsense count",
      [PR, ok({ ...UNUSED, openInto: Number.NaN }), cfg],
      false,
      "has-dependent-pull-requests",
    ],
    [
      "another open pull request comes from it",
      [PR, ok({ ...UNUSED, openFrom: 1 }), cfg],
      false,
      "has-other-pull-requests",
    ],
    [
      "the default branch",
      [PR, ok({ ...UNUSED, isDefault: true }), cfg],
      false,
      "is-default-branch",
    ],
  ];
  for (const [title, args, del, reason] of rows) {
    it(`${title}: ${del ? "delete" : "keep"}`, () => {
      const [pr, use, config] = args;
      assert.deepEqual(forecastBranchDeletion(...args), { wouldDelete: del, reason });
      const merged = ok({ ...PR, ...pr, state: "merged" as const });
      const decided = decideBranchDeletion(merged, PR.headSha, use, config);
      assert.deepEqual(decided, { delete: del, reason });
    });
  }

  it("is kept unless the pull request was read as merged at the expected head", () => {
    const decide = (pr: MergeFacts["pr"], head = PR.headSha): unknown =>
      decideBranchDeletion(pr, head, ok(UNUSED), cfg);
    const merged = ok({ ...PR, state: "merged" as const });
    assert.deepEqual(decide(merged), { delete: true, reason: "safe" });
    for (const state of ["open", "closed"] as const) {
      assert.deepEqual(decide(ok({ ...PR, state })), { delete: false, reason: "not-merged" });
    }
    assert.deepEqual(decide(merged, "f".repeat(40)), {
      delete: false,
      reason: "merged-other-head",
    });
    assert.deepEqual(decide(UNREADABLE), { delete: false, reason: "pull-request-unreadable" });
  });

  it("the merge is still planned when the branch is kept", () => {
    const decision = plan({ branchUse: UNREADABLE });
    assert.ok(decision.kind === "plan");
    assert.deepEqual(decision.deleteBranch, {
      wouldDelete: false,
      reason: "branch-use-unreadable",
    });
  });
});

describe("planMerge: a silent park always ends", () => {
  const parks: readonly (readonly [string, Partial<Scenario>, string, number])[] = [
    ["checks pending", { checks: checks("pending") }, "checks-pending", CONFIG.checksWaitMs],
    ["checks missing", { checks: checks("missing") }, "checks-missing", CONFIG.checksWaitMs],
    [
      "external reviewers waiting",
      { external: ok({ kind: "waiting", on: ["reviewer-a"] }) },
      "external-pending",
      CONFIG.externalWaitMs,
    ],
  ];
  for (const [title, facts, reason, waitMs] of parks) {
    it(`${title}: parks with an expiry and the notice for it`, () => {
      const headSince = new Date(NOW.getTime() - 60_000);
      const r = refused(plan({ ...facts, headSince }));
      assert.equal(r.stop, "park");
      assert.equal(r.reason, reason);
      assert.equal(r.notice, null, "nothing is posted while the event can still come");
      // Measured from when the head was first seen: looking again never moves it.
      assert.equal(r.expiresAt?.getTime(), headSince.getTime() + waitMs);
      assert.ok(r.onExpiry !== undefined && r.onExpiry.why.length > 0);
    });

    it(`${title}: past the expiry it stops with that notice instead of parking again`, () => {
      const headSince = new Date(NOW.getTime() - waitMs);
      const r = refused(plan({ ...facts, headSince }));
      assert.equal(r.stop, "refuse");
      assert.equal(r.reason, `${reason}-expired`);
      assert.ok(r.notice !== null);
      assert.equal(r.expiresAt, undefined);
    });

    it(`${title}: with no known head time the wait runs from now`, () => {
      const r = refused(plan({ ...facts, headSince: null }));
      assert.equal(r.stop, "park");
      assert.equal(r.expiresAt?.getTime(), NOW.getTime() + waitMs);
    });
  }

  it("a park cannot be built with neither a notice nor an expiry", () => {
    const ctx = { facts: factsFor(GOOD, CONFIG), config: CONFIG, capabilities: CAPS, now: NOW };
    assert.throws(() => refusal(ctx, "checks", "checks-pending", "park"), /parkUntil/u);
  });

  it("an unbound required check is a configuration stop, not a wait", () => {
    const unbound = { ...checks("missing"), reason: "required-unbound" };
    const r = refused(plan({ checks: unbound }));
    assert.equal(r.stop, "refuse");
    assert.equal(r.reason, "required-unbound");
    assert.ok(r.notice?.actions.some((a) => a.includes("producer")));
  });

  it("a draft parks with an expiry too, and no gate park reaches the merge without one", () => {
    const draft = refused(plan({ pr: ok({ ...PR, draft: true }) }));
    assert.equal(draft.stop, "park");
    assert.ok(draft.expiresAt !== undefined && draft.onExpiry !== undefined);
    for (const facts of SCENARIOS) {
      const r = plan(facts);
      if (r.kind === "refusal" && (r.stop === "park" || r.stop === "wait")) {
        const bounded = r.notice !== null || r.expiresAt !== undefined || r.retryAt !== undefined;
        assert.ok(bounded, JSON.stringify(facts));
      }
    }
  });
});

describe("planMerge: a transient unreadable read is a retry, not a stop with a notice", () => {
  // `security` and `budget` are other modules' results, not reads; a stale scan is covered below.
  const fields: readonly (keyof Scenario)[] = [
    "pr",
    "killSwitch",
    "holds",
    "review",
    "external",
    "threads",
    "mergeability",
  ];
  for (const field of fields) {
    it(`${field} transient`, () => {
      const read = field === "killSwitch" ? TRANSIENT : SNAPSHOT_TRANSIENT;
      const r = refused(plan({ [field]: read }));
      assert.equal(r.stop, "retry");
      assert.equal(r.notice, null);
      assert.match(r.reason, /-transient$/u);
    });
  }

  it("transient consent is still absent consent: nothing merges and nothing is said", () => {
    const r = refused(plan({ consent: SNAPSHOT_TRANSIENT, checks: checks("red") }));
    assert.equal(r.stop, "retry");
    assert.equal(r.notice, null);
  });

  it("a verdict or a scan for another head is retried, not refused", () => {
    const wrongHead = refused(plan({ checks: checks("green", OTHER_HEAD) }));
    assert.deepEqual([wrongHead.reason, wrongHead.stop], ["checks-wrong-head", "retry"]);
    assert.equal(wrongHead.notice, null);
    const scan = { headSha: OTHER_HEAD, secretsClean: true, vulnsWithinPolicy: true };
    const stale = refused(plan({ security: ok(scan) }));
    assert.deepEqual([stale.reason, stale.stop], ["secrets-clean-stale", "retry"]);
  });

  it("checks that could not be read for a passing reason are retried; a lasting one stops", () => {
    const passing = refused(plan({ checks: { ...checks("unreadable"), transient: true } }));
    assert.equal(passing.stop, "retry");
    assert.equal(passing.reason, "checks-transient");
    assert.equal(passing.notice, null);
    // A lasting one is a bounded wait: it ends in a notice, not in silence and not at once.
    const lasting = refused(plan({ checks: checks("unreadable") }));
    assert.equal(lasting.stop, "wait");
    assert.ok(lasting.expiresAt !== undefined);
    assert.equal(lasting.onExpiry?.reason, "checks-unreadable-expired");
  });
});

describe("planMerge: external review is required by configuration, not by what was gathered", () => {
  it("a configured chain with no answer on record routes to the external review", () => {
    const r = refused(plan({}, WITH_EXTERNAL));
    assert.equal(r.reason, "external-missing");
    assert.equal(r.stop, "route");
    assert.equal(r.routeTo, "run.external-review");
  });

  it("with no chain configured, gathered external facts decide nothing", () => {
    const off = { externalReviewRequired: false };
    const changes = { kind: "changes" as const, at: HEAD, findings: [] };
    assert.equal(plan({ external: ok(changes) }, off).kind, "plan");
    assert.equal(plan({ external: UNREADABLE }, off).kind, "plan");
  });
});

describe("planMerge: one eligibility rule, and a finished pull request comes first", () => {
  it("the pipeline contract exports the merge module's rule itself", () => {
    assert.equal(contract.mergeEligibility, MERGE_ELIGIBILITY);
    assert.equal(contract.MERGE_PRECONDITIONS, MERGE_PRECONDITIONS);
    assert.equal("MergeEligibility" in contract, false);
  });

  it("an already merged or closed pull request is reported as such even without consent", () => {
    const noConsent = { consent: ok({ granted: false, authorTrusted: false }) };
    const merged = refused(plan({ ...noConsent, pr: ok({ ...PR, state: "merged" }) }));
    assert.equal(merged.reason, "already-merged");
    assert.equal(merged.stop, "skip");
    assert.equal(
      refused(plan({ consent: UNREADABLE, pr: ok({ ...PR, state: "closed" }) })).reason,
      "closed",
    );
    // An open pull request without consent is still silent, whatever else is wrong with it.
    const open = refused(plan({ ...noConsent, checks: checks("red") }));
    assert.equal(open.reason, "untrusted-author");
    assert.equal(open.notice, null);
  });
});

describe("planMerge: a rate limit waits until the code host said to come back", () => {
  it("is a wait to retryAt with no expiry, and never becomes a refusal", () => {
    const retryAt = new Date(NOW.getTime() + 15 * 60_000);
    const limited = { ok: false, why: "rate-limited", retryAt } as const;
    // However old the head is: nothing about a rate limit is a person's problem.
    for (const headSince of [new Date(NOW.getTime() - 60_000), new Date(0), null]) {
      const r = refused(plan({ mergeability: limited, headSince }));
      assert.deepEqual([r.reason, r.stop, r.notice], ["rate-limited", "wait", null]);
      assert.deepEqual(r.retryAt, retryAt);
      assert.equal(r.expiresAt, undefined);
      assert.equal(r.onExpiry, undefined);
    }
    // With no time stated, it still names one.
    const bare = refused(plan({ mergeability: RATE_LIMITED }));
    assert.equal(bare.stop, "wait");
    assert.ok(bare.retryAt !== undefined && bare.retryAt > NOW);
  });
});

describe("planMerge: review stages are optional by configuration", () => {
  for (const off of [
    { internalReview: "off", externalReview: "off" },
    { internalReview: "advisory", externalReview: "advisory" },
    { internalReview: "advisory", externalReview: "off" },
    { internalReview: "off", externalReview: "advisory" },
  ] as const) {
    unreviewed(off);
  }
});

function unreviewed(off: Pick<GateConfig, "internalReview" | "externalReview">): void {
  it(`merging with internal ${off.internalReview} and external ${off.externalReview} needs allow_unreviewed, unless a person merges`, () => {
    const facts = (config: Partial<MergeConfig>) => {
      const merged = { ...CONFIG, ...config };
      const { snapshot, inputs } = gateFacts({ ...GOOD, review: ok(null) });
      const gate = gateForMerge(merged, { ...DEFAULT_GATE_CONFIG, ...off });
      const eligibility = readEligibility(gate, snapshot, inputs, HEAD);
      return planMerge({ ...factsFor(GOOD, merged), eligibility }, merged, CAPS, NOW);
    };
    for (const mode of ["direct", "auto-merge", "queue"] as const) {
      const r = refused(facts({ mode }));
      assert.deepEqual(
        [r.predicate, r.reason, r.stop],
        ["review-policy", "unreviewed-merge", "refuse"],
      );
      assert.ok(r.notice?.actions.some((a) => a.includes("allow_unreviewed")));
      assert.equal(facts({ mode, allowUnreviewed: true }).kind, "plan", mode);
    }
    for (const mode of ["manual", "dry-run"] as const) {
      assert.equal(facts({ mode }).kind, "plan", mode);
    }
  });
}
