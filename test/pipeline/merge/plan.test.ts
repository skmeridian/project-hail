import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { decideStop, UNIVERSAL_PREDICATES } from "../../../src/pipeline/gate/index.js";
import type {
  MergeCapabilities,
  MergeConfig,
  MergeDecision,
  MergeRefusal,
} from "../../../src/pipeline/merge/index.js";
import {
  decideBranchDeletion,
  MERGE_PRECONDITIONS,
  mergeEffectKey,
  planMerge,
} from "../../../src/pipeline/merge/index.js";
import type { StopKind } from "../../../src/pipeline/types.js";
import {
  CAPS,
  checks,
  CONFIG,
  factsFor,
  gateResult,
  GOOD,
  HEAD,
  NOW,
  ok,
  OTHER_HEAD,
  PR,
  RATE_LIMITED,
  THREAD,
  UNREADABLE,
} from "./fixtures.js";
import type { Scenario } from "./fixtures.js";

/** Plans from the gate's result for the scenario: `planMerge` never sees the gate's inputs. */
function plan(
  facts: Partial<Scenario> = {},
  config: Partial<MergeConfig> = {},
  caps: Partial<MergeCapabilities> = {},
): MergeDecision {
  const merged = { ...CONFIG, ...config };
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
      deleteBranch: { delete: true, reason: "safe" },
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
    ["already merged", { pr: ok({ ...PR, state: "merged" }) }, "open", "not-open", "skip", false],
    ["closed", { pr: ok({ ...PR, state: "closed" }) }, "open", "not-open", "skip", false],
    [
      "a new head nobody reviewed",
      { pr: ok({ ...PR, headSha: OTHER_HEAD }) },
      "approval-at-head",
      "no-review-at-head",
      "route",
      false,
      "run.internal-review",
    ],
    ["a gate pass for another head", AT_OTHER_HEAD, "gate", "head-moved", "skip", false],
    ["kill switch on", { killSwitch: ok(true) }, "kill-switch", "kill-switch", "refuse", true],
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
      { unresolvedThreads: ok(2) },
      "threads-resolved",
      "threads-unresolved",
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
      "checks-unreadable",
      "wait",
      false,
    ],
    [
      "security scan of another head",
      { security: ok({ headSha: OTHER_HEAD, secretsClean: true, vulnsWithinPolicy: true }) },
      "secrets-clean",
      "secrets-clean-unreadable",
      "wait",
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

describe("planMerge: every unreadable precondition is a refusal, never a plan", () => {
  /** Facts the gate reads. Unreadable is a wait there, never a pass and never a guess. */
  const facts: readonly (readonly [field: keyof Scenario, predicate: string])[] = [
    ["consent", "trusted-author"],
    ["pr", "open"],
    ["holds", "hold"],
    ["review", "approval-at-head"],
    ["external", "external-review"],
    ["unresolvedThreads", "threads-resolved"],
    ["mergeability", "mergeable"],
    ["security", "secrets-clean"],
    ["killSwitch", "kill-switch"],
  ];
  for (const [field, predicate] of facts) {
    it(`${field} unreadable`, () => {
      const r = refused(plan({ [field]: UNREADABLE }));
      assert.equal(r.predicate, predicate);
      if (field === "killSwitch") {
        // The merge's own fact: a person is told.
        assert.equal(r.reason, "kill-switch-unreadable");
        assert.equal(r.stop, "refuse");
        assert.ok(r.notice);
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

  it("the queue history being unreadable refuses in queue mode", () => {
    const r = refused(plan({ queueFailure: UNREADABLE }, { mode: "queue" }));
    assert.equal(r.reason, "queue-unreadable");
    assert.equal(r.stop, "refuse");
  });

  it("covers every readable fact a precondition uses", () => {
    // If a fact is added to the scenario, it must be added to one of the tables here.
    // `budget` and `checks` are other modules' decisions, not reads; their rows are above.
    const covered = new Set<string>([...facts.map(([f]) => f), "checks", "budget", "queueFailure"]);
    const informational = new Set([
      "threadKey",
      "expectedHead",
      "headSince",
      "openPrsTargetingHead",
      "title",
    ]);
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
      ["gate", "pull-request", "kill-switch", "window", "strategy", "queue", "already-requested"],
    );
  });

  it("keeps no condition the gate evaluates", () => {
    const gateIds = new Set(UNIVERSAL_PREDICATES.map((p) => p.id));
    for (const precondition of MERGE_PRECONDITIONS) {
      assert.equal(gateIds.has(precondition.id), false, precondition.id);
    }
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

describe("the gate and the merge cannot disagree", () => {
  const scenarios: readonly Partial<Scenario>[] = [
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
    { unresolvedThreads: ok(1) },
    { unresolvedThreads: UNREADABLE },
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
        if (gate.kind === "pass") {
          // The gate passed for a head the merge was not asked to merge.
          assert.notEqual(gate.head, scenario.expectedHead, label);
          assert.equal(decision.reason, "head-moved", label);
          continue;
        }
        blocks += 1;
        const stop = decideStop(gate);
        assert.ok(stop.kind !== "merge");
        assert.equal(decision.predicate, stop.blocker.predicate, label);
        // The one adjustment: an old "mergeability unknown" is reported instead of waited on in silence.
        if (stop.blocker.reason === "mergeability-unknown") {
          assert.match(decision.reason, /^mergeability-(?:unknown|stuck)$/u, label);
          continue;
        }
        assert.equal(decision.reason, stop.blocker.reason, label);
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
      eligibility: { kind: "blocked" as const, blockers: [] },
    };
    assert.throws(() => planMerge(facts, CONFIG, CAPS, NOW), TypeError);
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
  });

  it("tells a person once it has gone on too long, and keeps waiting rather than refusing", () => {
    const headSince = new Date(NOW.getTime() - CONFIG.mergeabilityWaitMs);
    const r = refused(plan({ mergeability: unknown, headSince }));
    assert.equal(r.reason, "mergeability-stuck");
    assert.equal(r.stop, "park");
    assert.ok(r.notice);
  });

  it("an unknown age cannot wait unbounded", () => {
    for (const headSince of [null, new Date(Number.NaN)]) {
      assert.equal(
        refused(plan({ mergeability: unknown, headSince })).reason,
        "mergeability-stuck",
      );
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

  it("refuses when up-to-date is required and cannot be established", () => {
    const r = refused(plan({ mergeability: ok({ conflicts: "none" }) }, sync("merge-base")));
    assert.equal(r.reason, "base-drift-unknown");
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

describe("decideBranchDeletion", () => {
  const cfg = { deleteBranch: true, protectedBranches: ["main", "release/*"] };
  const rows: readonly (readonly [
    string,
    Parameters<typeof decideBranchDeletion>,
    boolean,
    string,
  ])[] = [
    ["safe", [PR, ok(0), cfg], true, "safe"],
    ["not configured", [PR, ok(0), { ...cfg, deleteBranch: false }], false, "not-configured"],
    ["a fork's branch", [{ ...PR, headIsFork: true }, ok(0), cfg], false, "fork-branch"],
    [
      "the base branch itself",
      [{ ...PR, headBranch: "main" }, ok(0), { ...cfg, protectedBranches: [] }],
      false,
      "is-base-branch",
    ],
    [
      "a protected branch",
      [{ ...PR, headBranch: "release/2.0" }, ok(0), cfg],
      false,
      "protected-branch",
    ],
    [
      "another open pull request targets it",
      [PR, ok(1), cfg],
      false,
      "has-dependent-pull-requests",
    ],
    ["dependents could not be read", [PR, UNREADABLE, cfg], false, "dependents-unreadable"],
    ["dependents rate-limited", [PR, RATE_LIMITED, cfg], false, "dependents-unreadable"],
    ["a nonsense dependent count", [PR, ok(Number.NaN), cfg], false, "has-dependent-pull-requests"],
  ];
  for (const [title, args, del, reason] of rows) {
    it(`${title}: ${del ? "delete" : "keep"}`, () => {
      assert.deepEqual(decideBranchDeletion(...args), { delete: del, reason });
    });
  }

  it("the merge is still planned when the branch is kept", () => {
    const decision = plan({ openPrsTargetingHead: UNREADABLE });
    assert.ok(decision.kind === "plan");
    assert.deepEqual(decision.deleteBranch, { delete: false, reason: "dependents-unreadable" });
  });
});
