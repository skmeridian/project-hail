import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type {
  MergeCapabilities,
  MergeConfig,
  MergeDecision,
  MergeFacts,
  MergeRefusal,
} from "../../../src/pipeline/merge/index.js";
import {
  decideBranchDeletion,
  MERGE_PRECONDITIONS,
  mergeEffectKey,
  mergeEligibility as MERGE_ELIGIBILITY,
  planMerge,
} from "../../../src/pipeline/merge/index.js";
import { refusal } from "../../../src/pipeline/merge/refusal.js";
import * as contract from "../../../src/pipeline/types.js";
import type { StopKind } from "../../../src/pipeline/types.js";
import {
  CAPS,
  checks,
  CONFIG,
  GOOD,
  HEAD,
  NOW,
  ok,
  OTHER_HEAD,
  PR,
  RATE_LIMITED,
  THREAD,
  TRANSIENT,
  UNREADABLE,
  WITH_EXTERNAL,
} from "./fixtures.js";

function plan(
  facts: Partial<MergeFacts> = {},
  config: Partial<MergeConfig> = {},
  caps: Partial<MergeCapabilities> = {},
): MergeDecision {
  // A case that supplies the external reviewers' answer is about a repository that has a chain.
  const external = { externalReviewRequired: facts.external !== undefined };
  return planMerge(
    { ...GOOD, ...facts },
    { ...CONFIG, ...external, ...config },
    { ...CAPS, ...caps },
    NOW,
  );
}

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
  if (decision.onExpiry !== undefined) {
    assert.equal(decision.stop, "park");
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
    assert.equal(plan({ external: ok({ kind: "approved", at: HEAD }) }).kind, "plan");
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
    facts: Partial<MergeFacts>,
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
      "consent",
      "author-not-trusted",
      "skip",
      false,
    ],
    ["no expected head", { expectedHead: "" }, "pull-request", "head-unknown", "refuse", true],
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
      "head moved",
      { pr: ok({ ...PR, headSha: OTHER_HEAD }) },
      "pull-request",
      "head-moved",
      "skip",
      false,
    ],
    ["kill switch on", { killSwitch: ok(true) }, "kill-switch", "kill-switch", "refuse", true],
    ["a hold", { holds: ok(["waiting for the release"]) }, "hold", "hold", "refuse", true],
    [
      "no review recorded",
      { review: ok(null) },
      "review",
      "review-missing",
      "route",
      false,
      "run.internal-review",
    ],
    [
      "review of another head",
      { review: ok({ verdict: "pass", headSha: OTHER_HEAD }) },
      "review",
      "review-stale",
      "route",
      false,
      "run.internal-review",
    ],
    [
      "review asked for changes",
      { review: ok({ verdict: "changes", headSha: HEAD }) },
      "review",
      "review-changes",
      "refuse",
      true,
    ],
    [
      "external reviewers still to answer",
      { external: ok({ kind: "waiting" }) },
      "external-review",
      "external-waiting",
      "park",
      false,
    ],
    [
      "external review stalled",
      { external: ok({ kind: "stalled" }) },
      "external-review",
      "external-stalled",
      "refuse",
      true,
    ],
    [
      "external approval of another head",
      { external: ok({ kind: "approved", at: OTHER_HEAD }) },
      "external-review",
      "external-stale",
      "route",
      false,
      "run.external-review",
    ],
    [
      "external changes at this head",
      { external: ok({ kind: "changes", at: HEAD }) },
      "external-review",
      "external-changes",
      "refuse",
      true,
    ],
    [
      "external changes at another head",
      { external: ok({ kind: "changes", at: OTHER_HEAD }) },
      "external-review",
      "external-stale",
      "route",
      false,
      "run.external-review",
    ],
    [
      "unresolved threads",
      { unresolvedThreads: ok(2) },
      "threads",
      "threads-unresolved",
      "refuse",
      true,
    ],
    [
      "a nonsense thread count",
      { unresolvedThreads: ok(Number.NaN) },
      "threads",
      "threads-unresolved",
      "refuse",
      true,
    ],
    [
      "a negative thread count",
      { unresolvedThreads: ok(-1) },
      "threads",
      "threads-unresolved",
      "refuse",
      true,
    ],
    ["checks pending", { checks: checks("pending") }, "checks", "checks-pending", "park", false],
    ["checks missing", { checks: checks("missing") }, "checks", "checks-missing", "park", false],
    ["checks red", { checks: checks("red") }, "checks", "checks-red", "refuse", true],
    [
      "checks unreadable",
      { checks: checks("unreadable") },
      "checks",
      "checks-unreadable",
      "refuse",
      true,
    ],
    [
      "green checks for another head",
      { checks: checks("green", OTHER_HEAD) },
      "checks",
      "checks-wrong-head",
      "retry",
      false,
    ],
    [
      "security scan of another head",
      { security: ok({ headSha: OTHER_HEAD, secretsClean: true, vulnsWithinPolicy: true }) },
      "security",
      "security-stale",
      "retry",
      false,
    ],
    [
      "a secret in the change",
      { security: ok({ headSha: HEAD, secretsClean: false, vulnsWithinPolicy: true }) },
      "security",
      "secrets-found",
      "refuse",
      true,
    ],
    [
      "a vulnerability above policy",
      { security: ok({ headSha: HEAD, secretsClean: true, vulnsWithinPolicy: false }) },
      "security",
      "vulnerabilities",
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
    ["a draft", { pr: ok({ ...PR, draft: true }) }, "draft", "draft", "park", true],
    [
      "budget stopped",
      { budget: ok({ stopped: true }) },
      "budget",
      "budget-stopped",
      "refuse",
      true,
    ],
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
  const facts: readonly (readonly [field: keyof MergeFacts, predicate: string])[] = [
    ["consent", "consent"],
    ["pr", "pull-request"],
    ["killSwitch", "kill-switch"],
    ["holds", "hold"],
    ["review", "review"],
    ["external", "external-review"],
    ["unresolvedThreads", "threads"],
    ["security", "security"],
    ["mergeability", "mergeable"],
    ["budget", "budget"],
  ];
  for (const [field, predicate] of facts) {
    it(`${field} unreadable`, () => {
      const r = refused(plan({ [field]: UNREADABLE }));
      assert.equal(r.predicate, predicate);
      assert.equal(r.reason, `${predicate}-unreadable`);
      if (field === "consent") {
        // Unreadable consent is absent consent: nothing happens, not even a notice.
        assert.equal(r.stop, "skip");
      } else {
        assert.equal(r.stop, "refuse");
        assert.ok(r.notice);
      }
    });

    it(`${field} rate-limited`, () => {
      const r = refused(plan({ [field]: RATE_LIMITED }));
      assert.equal(r.predicate, predicate);
      if (field === "consent") {
        assert.equal(r.stop, "skip");
      } else {
        assert.equal(r.stop, "retry");
        assert.equal(r.reason, `${predicate}-rate-limited`);
        assert.equal(r.notice, null);
      }
    });
  }

  it("the checks verdict being unreadable is a refusal", () => {
    assert.equal(refused(plan({ checks: checks("unreadable") })).stop, "refuse");
  });

  it("the queue history being unreadable refuses in queue mode", () => {
    const r = refused(plan({ queueFailure: UNREADABLE }, { mode: "queue" }));
    assert.equal(r.reason, "queue-unreadable");
    assert.equal(r.stop, "refuse");
  });

  it("covers every readable fact a precondition uses", () => {
    // If a fact is added to MergeFacts, it must be added to one of the tables here.
    const covered = new Set<string>([...facts.map(([f]) => f), "checks", "queueFailure"]);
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
    const all: Partial<MergeFacts> = Object.fromEntries(facts.map(([f]) => [f, UNREADABLE]));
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
        "consent",
        "pull-request",
        "kill-switch",
        "hold",
        "review",
        "external-review",
        "threads",
        "checks",
        "security",
        "mergeable",
        "draft",
        "up-to-date",
        "budget",
        "window",
        "strategy",
        "queue",
        "already-requested",
      ],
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
    const r = refused(
      plan({ holds: ok(["x"]), checks: checks("red"), budget: ok({ stopped: true }) }),
    );
    assert.equal(r.reason, "hold");
  });

  it("a hold's text is not repeated in the notice", () => {
    const r = refused(plan({ holds: ok(["@alice please run bot:fix now"]) }));
    assert.equal(JSON.stringify(r.notice).includes("alice"), false);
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

describe("planMerge: a silent park always ends", () => {
  const parks: readonly (readonly [string, Partial<MergeFacts>, string, number])[] = [
    ["checks pending", { checks: checks("pending") }, "checks-pending", CONFIG.checksWaitMs],
    ["checks missing", { checks: checks("missing") }, "checks-missing", CONFIG.checksWaitMs],
    [
      "external reviewers waiting",
      { external: ok({ kind: "waiting" }) },
      "external-waiting",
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
    const ctx = { facts: GOOD, config: CONFIG, capabilities: CAPS, now: NOW };
    assert.throws(() => refusal(ctx, "checks", "checks-pending", "park"), /parkUntil/u);
  });

  it("an unbound required check is a configuration stop, not a wait", () => {
    const unbound = { ...checks("missing"), reason: "required-unbound" };
    const r = refused(plan({ checks: unbound }));
    assert.equal(r.stop, "refuse");
    assert.equal(r.reason, "required-unbound");
  });
});

describe("planMerge: a transient unreadable read is a retry, not a stop with a notice", () => {
  const fields: readonly (keyof MergeFacts)[] = [
    "pr",
    "killSwitch",
    "holds",
    "review",
    "external",
    "unresolvedThreads",
    "security",
    "mergeability",
    "budget",
  ];
  for (const field of fields) {
    it(`${field} transient`, () => {
      const r = refused(plan({ [field]: TRANSIENT }));
      assert.equal(r.stop, "retry");
      assert.equal(r.notice, null);
      assert.match(r.reason, /-transient$/u);
    });
  }

  it("transient consent is still absent consent", () => {
    assert.equal(refused(plan({ consent: TRANSIENT })).stop, "skip");
  });

  it("checks that could not be read for a passing reason are retried; a lasting one stops", () => {
    const passing = refused(plan({ checks: { ...checks("unreadable"), transient: true } }));
    assert.equal(passing.stop, "retry");
    assert.equal(passing.reason, "checks-transient");
    assert.equal(passing.notice, null);
    assert.equal(refused(plan({ checks: checks("unreadable") })).stop, "refuse");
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
    assert.equal(plan({ external: ok({ kind: "changes", at: HEAD }) }, off).kind, "plan");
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
    assert.equal(open.reason, "author-not-trusted");
    assert.equal(open.notice, null);
  });
});
