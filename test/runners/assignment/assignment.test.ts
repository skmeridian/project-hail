import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { BreakerStore } from "../../../src/core/types.js";
import {
  applyDowngrade,
  assign,
  assignFromStore,
  assignmentLogEvent,
  preferenceOrder,
} from "../../../src/runners/assignment.js";
import type {
  AssignmentDecision,
  AssignmentInput,
  Breaker,
  Enforcement,
  RoleAssignment,
} from "../../../src/runners/types.js";

const T0 = new Date("2026-12-24T12:00:00Z");
const later = (minutes: number): Date => new Date(T0.getTime() + minutes * 60_000);

function role(overrides: Partial<RoleAssignment> = {}): RoleAssignment {
  return {
    role: "review",
    profile: "read-only",
    runners: ["alpha", "beta", "gamma"],
    failover: [],
    ...overrides,
  };
}

function breaker(scopeId: string, overrides: Partial<Breaker> = {}): Breaker {
  return {
    scope: "runner",
    scopeId,
    reason: "usage-exhausted",
    openedAt: T0,
    until: null,
    nextProbeAt: null,
    detail: {},
    ...overrides,
  };
}

const ALL: Record<string, Enforcement> = {
  alpha: "tool-policy",
  beta: "tool-policy",
  gamma: "sandboxed",
  local: "prompt-only",
};

function decide(
  assignment: RoleAssignment,
  extra: Partial<Omit<AssignmentInput, "assignment">> = {},
): AssignmentDecision {
  return assign({ assignment, round: 1, breakers: [], enforcement: ALL, ...extra });
}

describe("preferenceOrder", () => {
  const cases: [string, Partial<RoleAssignment>, number, string[]][] = [
    ["no rotation uses the list as written", {}, 5, ["alpha", "beta", "gamma"]],
    ["rotation 0 is off", { rotateEveryRounds: 0 }, 9, ["alpha", "beta", "gamma"]],
    ["round 1 starts at the first", { rotateEveryRounds: 2 }, 1, ["alpha", "beta", "gamma"]],
    ["round 2 is still the first block", { rotateEveryRounds: 2 }, 2, ["alpha", "beta", "gamma"]],
    ["round 3 moves on", { rotateEveryRounds: 2 }, 3, ["beta", "gamma", "alpha"]],
    ["round 5 moves on again", { rotateEveryRounds: 2 }, 5, ["gamma", "alpha", "beta"]],
    ["round 7 wraps", { rotateEveryRounds: 2 }, 7, ["alpha", "beta", "gamma"]],
    ["every round", { rotateEveryRounds: 1 }, 2, ["beta", "gamma", "alpha"]],
    ["round 0 counts as round 1", { rotateEveryRounds: 1 }, 0, ["alpha", "beta", "gamma"]],
    [
      "a negative round counts as round 1",
      { rotateEveryRounds: 1 },
      -4,
      ["alpha", "beta", "gamma"],
    ],
    ["NaN counts as round 1", { rotateEveryRounds: 1 }, Number.NaN, ["alpha", "beta", "gamma"]],
    ["a fractional interval is off", { rotateEveryRounds: 1.5 }, 4, ["alpha", "beta", "gamma"]],
    ["pinned wins over rotation", { pinned: "gamma", rotateEveryRounds: 1 }, 2, ["gamma"]],
    [
      "duplicates collapse",
      { runners: ["alpha", "alpha", "beta"], rotateEveryRounds: 1 },
      2,
      ["beta", "alpha"],
    ],
    ["an empty list stays empty", { runners: [], rotateEveryRounds: 1 }, 3, []],
  ];
  for (const [name, overrides, round, expected] of cases) {
    it(name, () => {
      assert.deepEqual(preferenceOrder(role(overrides), round), expected);
    });
  }
});

describe("assign", () => {
  it("runs the first choice with the role's model and effort", () => {
    assert.deepEqual(decide(role({ model: "example-model", effort: "high" })), {
      kind: "run",
      runnerId: "alpha",
      model: "example-model",
      effort: "high",
    });
  });

  it("rotates by round", () => {
    const decision = decide(role({ rotateEveryRounds: 3 }), { round: 4 });
    assert.deepEqual(decision, { kind: "run", runnerId: "beta" });
  });

  it("fails over when the first choice is paused, dropping the role's model", () => {
    const decision = decide(role({ failover: ["local"], model: "example-model", effort: "low" }), {
      breakers: [breaker("alpha")],
    });
    assert.deepEqual(decision, {
      kind: "run",
      runnerId: "local",
      effort: "low",
      failoverFrom: "alpha",
    });
  });

  it("skips paused and repeated failover entries in order", () => {
    const decision = decide(role({ failover: ["alpha", "beta", "gamma"] }), {
      breakers: [breaker("alpha"), breaker("beta", { reason: "auth" })],
    });
    assert.deepEqual(decision, { kind: "run", runnerId: "gamma", failoverFrom: "alpha" });
  });

  it("does not move to the next rotation member on a pause without a failover list", () => {
    const decision = decide(role(), { breakers: [breaker("alpha", { until: later(30) })] });
    assert.deepEqual(decision, {
      kind: "paused",
      reason: 'Every runner for role "review" is paused (alpha: usage-exhausted).',
      held: [breaker("alpha", { until: later(30) })],
      retryAt: later(30),
    });
  });

  it("reports the earliest resume time, using the probe time for an open-ended pause", () => {
    const decision = decide(role({ failover: ["beta", "gamma"] }), {
      breakers: [
        breaker("alpha", { until: later(90) }),
        breaker("beta", { nextProbeAt: later(20) }),
        breaker("gamma"),
      ],
    });
    assert.equal(decision.kind, "paused");
    assert.deepEqual(decision.kind === "paused" ? decision.retryAt : null, later(20));
  });

  it("gives no resume time when only a human can resume", () => {
    const decision = decide(role({ pinned: "alpha" }), {
      breakers: [breaker("alpha", { reason: "manual" })],
    });
    assert.deepEqual(decision, {
      kind: "paused",
      reason: 'Every runner for role "review" is paused (alpha: manual).',
      held: [breaker("alpha", { reason: "manual" })],
    });
  });

  it("a pinned runner still fails over when paused", () => {
    const decision = decide(role({ pinned: "beta", failover: ["gamma"] }), {
      breakers: [breaker("beta")],
    });
    assert.deepEqual(decision, { kind: "run", runnerId: "gamma", failoverFrom: "beta" });
  });

  for (const scope of ["global", "repo", "thread"] as const) {
    it(`a ${scope} breaker pauses every runner, failover included`, () => {
      const decision = decide(role({ failover: ["local"] }), {
        breakers: [breaker("", { scope, reason: "budget", until: later(60) })],
      });
      assert.deepEqual(decision, {
        kind: "paused",
        reason: `Agent work is paused at ${scope} scope (budget).`,
        held: [breaker("", { scope, reason: "budget", until: later(60) })],
        retryAt: later(60),
      });
    });
  }

  it("swaps to the next runner that satisfies the minimum enforcement", () => {
    const decision = decide(role({ minEnforcement: "sandboxed", model: "example-model" }));
    assert.deepEqual(decision, { kind: "run", runnerId: "gamma", failoverFrom: "alpha" });
  });

  it("never fails over to a runner below the minimum, and halts when none satisfies it", () => {
    const weak = role({ runners: ["alpha"], failover: ["local"], minEnforcement: "tool-policy" });
    const paused = decide(weak, { breakers: [breaker("alpha")] });
    assert.equal(paused.kind, "paused");
    const halted = decide(role({ runners: ["local"], minEnforcement: "tool-policy" }));
    assert.deepEqual(halted, {
      kind: "halt",
      reason:
        'No configured runner enforces the "read-only" profile at "tool-policy" or stronger for role "review".',
    });
  });

  it("halts when a pinned runner is too weak rather than swapping silently", () => {
    const decision = decide(role({ pinned: "local", minEnforcement: "sandboxed" }));
    assert.equal(decision.kind, "halt");
  });

  it("treats a runner that does not offer the profile as unusable", () => {
    const enforcement = { beta: "tool-policy" } as const;
    const decision = decide(role(), { enforcement });
    assert.deepEqual(decision, { kind: "run", runnerId: "beta", failoverFrom: "alpha" });
    assert.deepEqual(decide(role(), { enforcement: {} }), {
      kind: "halt",
      reason: 'No configured runner offers the "read-only" profile for role "review".',
    });
  });

  it("never uses a runner that reads repository configuration on an untrusted pull request", () => {
    const requiresTrustedRepoConfig = { alpha: true, beta: false };
    const staffed = role({ runners: ["alpha"], failover: ["beta"] });
    // Trusted content: the configured first choice runs.
    assert.deepEqual(decide(staffed, { requiresTrustedRepoConfig, repoConfigTrusted: true }), {
      kind: "run",
      runnerId: "alpha",
    });
    // A fork or an author off the allowlist: the next runner stands in.
    assert.deepEqual(decide(staffed, { requiresTrustedRepoConfig, repoConfigTrusted: false }), {
      kind: "run",
      runnerId: "beta",
      failoverFrom: "alpha",
    });
    // Not knowing is not trusting.
    assert.deepEqual(decide(staffed, { requiresTrustedRepoConfig }), {
      kind: "run",
      runnerId: "beta",
      failoverFrom: "alpha",
    });
    // Never as a failover either.
    const asFailover = role({ runners: ["beta"], failover: ["alpha"] });
    const paused = decide(asFailover, { requiresTrustedRepoConfig, breakers: [breaker("beta")] });
    assert.equal(paused.kind, "paused");
    // Nothing else can serve the role: stop loudly, with the reason.
    const only = decide(role({ runners: ["alpha"] }), { requiresTrustedRepoConfig });
    assert.equal(only.kind, "halt");
    assert.match(
      only.kind === "halt" ? only.reason : "",
      /"alpha" would read configuration from the repository checkout.*not trusted/u,
    );
    // A runner without the flag is unaffected by an untrusted pull request.
    assert.deepEqual(decide(role(), { repoConfigTrusted: false }), {
      kind: "run",
      runnerId: "alpha",
    });
  });

  it("never chooses the excluded runner", () => {
    const next = decide(role(), { exclude: ["alpha"] });
    assert.deepEqual(next, { kind: "run", runnerId: "beta", failoverFrom: "alpha" });
    const viaFailover = decide(role({ pinned: "alpha", failover: ["alpha", "beta"] }), {
      exclude: ["alpha"],
    });
    assert.deepEqual(viaFailover, { kind: "run", runnerId: "beta", failoverFrom: "alpha" });
    const none = decide(role({ pinned: "alpha" }), { exclude: ["alpha"] });
    assert.equal(none.kind, "halt");
    assert.match(none.reason, /wrote the change under review \("alpha"\)/u);
    assert.match(none.reason, /distinct_from_fixer/u);
  });

  it("halts when no runner is configured", () => {
    assert.deepEqual(decide(role({ runners: [] })), {
      kind: "halt",
      reason: 'No runner is configured for role "review".',
    });
  });

  it("is deterministic and does not modify its input", () => {
    const input: AssignmentInput = {
      assignment: role({ failover: ["gamma"], rotateEveryRounds: 2 }),
      round: 3,
      breakers: [breaker("beta")],
      enforcement: ALL,
    };
    const snapshot = structuredClone(input);
    assert.deepEqual(assign(input), assign(input));
    assert.deepEqual(input, snapshot);
  });
});

describe("applyDowngrade", () => {
  const run: AssignmentDecision = {
    kind: "run",
    runnerId: "alpha",
    model: "example-model",
    effort: "high",
  };

  it("replaces only the settings the downgrade names", () => {
    assert.deepEqual(applyDowngrade(run, { effort: "low" }), { ...run, effort: "low" });
    assert.deepEqual(applyDowngrade(run, { model: "cheaper-model" }), {
      ...run,
      model: "cheaper-model",
    });
    assert.equal(applyDowngrade(run, undefined), run);
    assert.deepEqual(applyDowngrade(run, {}), run);
  });

  it("does not put a downgrade model on a failover runner", () => {
    const failedOver: AssignmentDecision = { kind: "run", runnerId: "beta", failoverFrom: "alpha" };
    assert.deepEqual(applyDowngrade(failedOver, { model: "cheaper-model", effort: "low" }), {
      ...failedOver,
      effort: "low",
    });
  });

  it("leaves paused and halt decisions alone", () => {
    const paused: AssignmentDecision = { kind: "paused", reason: "all paused" };
    assert.equal(applyDowngrade(paused, { effort: "low" }), paused);
  });
});

describe("assignFromStore", () => {
  const subject = { threadKey: "octo-org/widgets#7", repo: "octo-org/widgets" };
  const input = { assignment: role({ failover: ["beta"] }), round: 1, enforcement: ALL };
  const store = (listOpen: BreakerStore["listOpen"]): BreakerStore => ({
    listOpen,
    open: () => Promise.resolve(),
    close: () => Promise.resolve(false),
  });

  it("reads breakers fresh and ignores other threads' breakers", async () => {
    const records = [breaker("alpha"), breaker("octo-org/widgets#8", { scope: "thread" })];
    const decision = await assignFromStore(
      store(() => Promise.resolve(records)),
      subject,
      T0,
      input,
    );
    assert.deepEqual(decision, { kind: "run", runnerId: "beta", failoverFrom: "alpha" });
  });

  it("fails closed: an unreadable store means paused, never a run", async () => {
    const broken = store(() => Promise.reject(new Error("connection lost")));
    const decision = await assignFromStore(broken, subject, T0, input);
    assert.deepEqual(decision, {
      kind: "paused",
      reason: "The breaker state could not be read, so agent work is treated as paused.",
    });
  });
});

describe("assignmentLogEvent", () => {
  it("is silent for the configured first choice", () => {
    assert.equal(assignmentLogEvent("review", { kind: "run", runnerId: "alpha" }), null);
  });

  it("names failover, pause and halt with stable event names", () => {
    assert.deepEqual(
      assignmentLogEvent("review", { kind: "run", runnerId: "beta", failoverFrom: "alpha" }),
      { event: "assignment.failover", fields: { role: "review", from: "alpha", to: "beta" } },
    );
    assert.deepEqual(
      assignmentLogEvent("fix", { kind: "paused", reason: "all paused", retryAt: later(5) }),
      {
        event: "assignment.paused",
        fields: { role: "fix", reason: "all paused", retry_at: later(5).toISOString() },
      },
    );
    assert.deepEqual(assignmentLogEvent("fix", { kind: "halt", reason: "none" }), {
      event: "assignment.halt",
      fields: { role: "fix", reason: "none" },
    });
  });
});
