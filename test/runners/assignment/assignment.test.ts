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
import { barsFor } from "../../../src/runners/independence.js";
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

/** Alpha wrote the change under review. */
const AUTHOR = barsFor("review.distinct_from_fixer", "require", ["alpha"]);

function decide(
  assignment: RoleAssignment,
  extra: Partial<Omit<AssignmentInput, "assignment">> = {},
): AssignmentDecision {
  return assign({ assignment, turns: [], breakers: [], enforcement: ALL, ...extra });
}

/** The turns of `rounds` rounds in which nobody was barred or paused. */
function turnsOf(assignment: RoleAssignment, rounds: number): string[] {
  const turns: string[] = [];
  while (turns.length < rounds) turns.push(preferenceOrder(assignment, turns)[0] ?? "");
  return turns;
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
      assert.deepEqual(
        preferenceOrder(role(overrides), turnsOf(role(overrides), round - 1)),
        expected,
      );
    });
  }
});

describe("assign", () => {
  it("runs the first choice with the role's model and effort", () => {
    assert.deepEqual(decide(role({ model: "example-model", effort: "high" })), {
      kind: "run",
      runnerId: "alpha",
      turnOf: "alpha",
      model: "example-model",
      effort: "high",
    });
  });

  it("rotates by round", () => {
    const decision = decide(role({ rotateEveryRounds: 3 }), { turns: ["alpha", "alpha", "alpha"] });
    assert.deepEqual(decision, { kind: "run", runnerId: "beta", turnOf: "beta" });
  });

  it("fails over when the first choice is paused, dropping the role's model", () => {
    const decision = decide(role({ failover: ["local"], model: "example-model", effort: "low" }), {
      breakers: [breaker("alpha")],
    });
    assert.deepEqual(decision, {
      kind: "run",
      runnerId: "local",
      turnOf: "alpha",
      effort: "low",
      failoverFrom: "alpha",
      source: "failover",
    });
  });

  it("skips paused and repeated failover entries in order", () => {
    const decision = decide(role({ failover: ["alpha", "beta", "gamma"] }), {
      breakers: [breaker("alpha"), breaker("beta", { reason: "auth" })],
    });
    assert.deepEqual(decision, {
      kind: "run",
      runnerId: "gamma",
      turnOf: "alpha",
      failoverFrom: "alpha",
      source: "failover",
    });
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
    assert.deepEqual(decision, {
      kind: "run",
      runnerId: "gamma",
      turnOf: "beta",
      failoverFrom: "beta",
      source: "failover",
    });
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
    assert.deepEqual(decision, {
      kind: "run",
      runnerId: "gamma",
      turnOf: "gamma",
      model: "example-model",
      failoverFrom: "alpha",
    });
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
    assert.deepEqual(decision, {
      kind: "run",
      runnerId: "beta",
      turnOf: "beta",
      failoverFrom: "alpha",
    });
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
      turnOf: "alpha",
    });
    // A fork or an author off the allowlist: the next runner stands in.
    assert.deepEqual(decide(staffed, { requiresTrustedRepoConfig, repoConfigTrusted: false }), {
      kind: "run",
      runnerId: "beta",
      turnOf: "beta",
      failoverFrom: "alpha",
      source: "failover",
    });
    // Not knowing is not trusting.
    assert.deepEqual(decide(staffed, { requiresTrustedRepoConfig }), {
      kind: "run",
      runnerId: "beta",
      turnOf: "beta",
      failoverFrom: "alpha",
      source: "failover",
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
      turnOf: "alpha",
    });
  });

  it("never chooses a runner under a require bar", () => {
    const next = decide(role(), { bars: AUTHOR });
    assert.deepEqual(next, {
      kind: "run",
      runnerId: "beta",
      turnOf: "beta",
      failoverFrom: "alpha",
    });
    const viaFailover = decide(role({ pinned: "alpha", failover: ["alpha", "beta"] }), {
      bars: AUTHOR,
    });
    assert.deepEqual(viaFailover, {
      kind: "run",
      runnerId: "beta",
      turnOf: "beta",
      failoverFrom: "alpha",
      source: "failover",
    });
    const none = decide(role({ pinned: "alpha" }), { bars: AUTHOR });
    assert.equal(none.kind, "halt");
    assert.equal(none.barred, true);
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
      turns: ["alpha", "alpha"],
      breakers: [breaker("beta")],
      enforcement: ALL,
    };
    const snapshot = structuredClone(input);
    assert.deepEqual(assign(input), assign(input));
    assert.deepEqual(input, snapshot);
  });
});

describe("rotation together with independence", () => {
  const list = (...runners: string[]): Partial<RoleAssignment> => ({
    runners,
    rotateEveryRounds: 1,
  });
  const run = (
    assignment: Partial<RoleAssignment>,
    extra: Partial<Omit<AssignmentInput, "assignment">>,
  ) => {
    const decision = decide(role(assignment), extra);
    assert.equal(decision.kind, "run", decision.kind === "run" ? "" : decision.reason);
    return decision.kind === "run" ? decision : assert.fail();
  };

  it("a barred agent keeps its turn and goes as soon as it is allowed", () => {
    const abc = list("alpha", "beta", "gamma");
    const second = run(abc, { bars: AUTHOR });
    assert.deepEqual([second.runnerId, second.turnOf], ["beta", "beta"]);
    assert.equal(run(abc, { turns: ["beta"] }).runnerId, "alpha");
    assert.equal(run(abc, { turns: ["beta", "alpha"] }).runnerId, "gamma");
  });

  it("an overdue agent does not wait for another one's turns in a row to end", () => {
    const two = { ...list("alpha", "beta", "gamma"), rotateEveryRounds: 2 };
    const turns = ["beta", "beta", "gamma", "gamma"];
    assert.equal(run(two, { turns, bars: AUTHOR }).runnerId, "beta");
    assert.equal(run(two, { turns: [...turns, "beta"] }).runnerId, "alpha");
  });

  it("a paused agent's turn is used up by its failover; without one the role waits", () => {
    const ab = { ...list("alpha", "beta"), failover: ["local"] };
    const stoodIn = run(ab, { breakers: [breaker("alpha")] });
    assert.deepEqual([stoodIn.runnerId, stoodIn.turnOf], ["local", "alpha"]);
    assert.equal(
      run(ab, { turns: [stoodIn.turnOf], breakers: [breaker("alpha")] }).runnerId,
      "beta",
    );
    assert.equal(
      decide(role(list("alpha", "beta")), { breakers: [breaker("alpha")] }).kind,
      "paused",
    );
  });

  it("when the first choice is barred, a pause of the next one moves on in the list", () => {
    const breakers = [breaker("beta")];
    const third = run(list("alpha", "beta", "gamma"), { bars: AUTHOR, breakers });
    assert.deepEqual([third.runnerId, third.turnOf], ["gamma", "gamma"]);
    const waits = decide(role(list("alpha", "beta")), { bars: AUTHOR, breakers });
    assert.equal(waits.kind, "paused", "require waits for the other agent");
  });

  it("prefer gives way when nobody else can run now, and says which setting did", () => {
    const bars = barsFor("fix.distinct_from_reviewer", "prefer", ["alpha"]);
    assert.equal(run(list("alpha", "beta"), { bars }).waived, undefined);
    for (const [who, breakers] of [
      [list("alpha", "beta"), [breaker("beta")]],
      [{ pinned: "alpha" }, []],
    ] as const) {
      const same = run(who, { bars, breakers });
      assert.deepEqual([same.runnerId, same.waived], ["alpha", "fix.distinct_from_reviewer"]);
    }
  });

  it("does not blame a bar when the agents it leaves cannot take the role", () => {
    for (const why of [{ enforcement: {} }, { requiresTrustedRepoConfig: { beta: true } }]) {
      const halted = decide(role({ runners: ["alpha", "beta"] }), { bars: AUTHOR, ...why });
      assert.equal(halted.kind, "halt");
      assert.equal(halted.barred, undefined);
    }
  });

  it("gives up the last prefer bar first and never a require bar", () => {
    const setting = "fix.distinct_from_reviewer";
    const bars = [
      ...barsFor(setting, "prefer", ["alpha"]),
      ...barsFor(setting, "prefer", ["beta"]),
      ...AUTHOR,
    ];
    assert.equal(run(list("alpha", "beta"), { bars }).runnerId, "beta");
    assert.equal(decide(role(list("alpha")), { bars }).kind, "halt");
    assert.deepEqual(barsFor(setting, "off", ["alpha"]), []);
  });

  it("an agent that can never take the role does not disturb the pace of the others", () => {
    const some = { ...list("local", "alpha", "beta"), rotateEveryRounds: 2 };
    const strict: Partial<RoleAssignment> = { ...some, minEnforcement: "tool-policy" };
    const turns: string[] = [];
    while (turns.length < 6) turns.push(run(strict, { turns }).turnOf);
    assert.deepEqual(turns, ["alpha", "alpha", "beta", "beta", "alpha", "alpha"]);
  });

  /** Rounds of review and fix, each kept apart from the other, as the handlers ask. */
  function play(review: RoleAssignment, fix: RoleAssignment, rounds: number) {
    const reviewed: string[] = [];
    const fixed: string[] = [];
    while (fixed.length < rounds) {
      const author = barsFor("review.distinct_from_fixer", "require", fixed.slice(-1));
      reviewed.push(run(review, { turns: reviewed, bars: author }).runnerId);
      const raised = barsFor("fix.distinct_from_reviewer", "prefer", reviewed.slice(-1));
      fixed.push(run(fix, { turns: fixed, bars: raised }).runnerId);
    }
    return { reviewed, fixed };
  }
  const apart = ({ reviewed, fixed }: ReturnType<typeof play>): void => {
    fixed.forEach((id, round) => {
      assert.notEqual(id, reviewed[round], "nobody answers its own findings");
      assert.notEqual(id, reviewed[round + 1], "nobody reviews its own change");
    });
  };

  it("three agents: in every order and pace the roles stay apart and nobody waits for ever", () => {
    const abc = ["alpha", "beta", "gamma"];
    const orders = abc.flatMap((a) =>
      abc.flatMap((b) => abc.filter((c) => new Set([a, b, c]).size === 3).map((c) => [a, b, c])),
    );
    assert.equal(orders.length, 6);
    for (const runners of orders) {
      for (const [slow, fast] of [1, 2, 3].flatMap((x) => [1, 2, 3].map((y) => [x, y]))) {
        const review = role({ runners: abc, rotateEveryRounds: slow ?? 1 });
        const played = play(review, role({ runners, rotateEveryRounds: fast ?? 1 }), 60);
        apart(played);
        for (const seats of [played.reviewed, played.fixed]) {
          for (let from = 0; from + 20 <= seats.length; from += 20) {
            const window = new Set(seats.slice(from, from + 20));
            assert.equal(window.size, 3, `${runners.join()} at ${String(slow)}/${String(fast)}`);
          }
        }
      }
    }
  });

  it("two agents: each keeps the seat it started in, because independence wins", () => {
    const same = role(list("alpha", "beta"));
    const played = play(same, same, 10);
    apart(played);
    assert.deepEqual([...new Set(played.reviewed)], ["alpha"]);
    assert.deepEqual([...new Set(played.fixed)], ["beta"]);
  });

  it("a pinned reviewer stays while the fixers rotate around it", () => {
    const fix = role(list("alpha", "beta", "gamma"));
    const played = play(role({ pinned: "alpha" }), fix, 6);
    apart(played);
    assert.deepEqual(played.fixed, ["beta", "gamma", "beta", "gamma", "beta", "gamma"]);
  });
});

describe("applyDowngrade", () => {
  const run: AssignmentDecision = {
    kind: "run",
    runnerId: "alpha",
    turnOf: "alpha",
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
    const failedOver: AssignmentDecision = {
      kind: "run",
      runnerId: "beta",
      turnOf: "beta",
      failoverFrom: "alpha",
      source: "failover",
    };
    assert.deepEqual(applyDowngrade(failedOver, { model: "cheaper-model", effort: "low" }), {
      ...failedOver,
      effort: "low",
    });
  });

  it("puts a downgrade model on an own agent that takes a barred one's turn", () => {
    const stoodIn: AssignmentDecision = { ...run, runnerId: "beta", failoverFrom: "alpha" };
    assert.deepEqual(applyDowngrade(stoodIn, { model: "cheaper-model" }), {
      ...stoodIn,
      model: "cheaper-model",
    });
  });

  it("leaves paused and halt decisions alone", () => {
    const paused: AssignmentDecision = { kind: "paused", reason: "all paused" };
    assert.equal(applyDowngrade(paused, { effort: "low" }), paused);
  });
});

describe("assignFromStore", () => {
  const subject = { threadKey: "octo-org/widgets#7", repo: "octo-org/widgets" };
  const input = { assignment: role({ failover: ["beta"] }), turns: [], enforcement: ALL };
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
    assert.deepEqual(decision, {
      kind: "run",
      runnerId: "beta",
      turnOf: "alpha",
      failoverFrom: "alpha",
      source: "failover",
    });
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
    assert.equal(
      assignmentLogEvent("review", { kind: "run", runnerId: "alpha", turnOf: "alpha" }),
      null,
    );
  });

  it("names failover, pause and halt with stable event names", () => {
    assert.deepEqual(
      assignmentLogEvent("review", {
        kind: "run",
        runnerId: "beta",
        turnOf: "beta",
        failoverFrom: "alpha",
      }),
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
