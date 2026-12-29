import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { BreakerStore } from "../../src/core/types.js";
import { assign } from "../../src/runners/assignment.js";
import { barsFor } from "../../src/runners/independence.js";
import { decideExhaustion } from "../../src/pipeline/exhaustion.js";
import {
  assignmentForLabels,
  chooseFromStore,
  chooseRole,
  loggedChoice,
} from "../../src/runners/choice.js";
import type {
  AssignmentInput,
  Breaker,
  Enforcement,
  RoleAssignment,
} from "../../src/runners/types.js";

const ALL: Record<string, Enforcement> = {
  alpha: "sandboxed",
  beta: "sandboxed",
  gamma: "sandboxed",
  delta: "sandboxed",
};

function role(overrides: Partial<RoleAssignment> = {}): RoleAssignment {
  return {
    role: "review",
    profile: "read-only",
    runners: ["alpha"],
    failover: [],
    ...overrides,
  };
}

function breaker(scopeId: string): Breaker {
  return {
    scope: "runner",
    scopeId,
    reason: "usage-exhausted",
    openedAt: new Date("2026-01-01T00:00:00Z"),
    until: null,
    nextProbeAt: null,
    detail: {},
  };
}

function input(
  assignment: RoleAssignment,
  extra: Partial<Omit<AssignmentInput, "assignment">> & { labels?: readonly string[] | null } = {},
) {
  return {
    assignment,
    turns: [] as readonly string[],
    bars: [],
    breakers: [],
    enforcement: ALL,
    labels: [] as readonly string[] | null,
    ...extra,
  };
}

describe("chooseRole", () => {
  it("names the first agent, its model and its effort", () => {
    const choice = chooseRole(
      input(role({ model: "example-large", effort: "high" }), { labels: [] }),
    );
    assert.equal(choice.agent, "alpha");
    assert.equal(choice.model, "example-large");
    assert.equal(choice.effort, "high");
    assert.equal(
      choice.reason,
      "alpha takes review with model example-large and effort high, because that agent is first",
    );
  });

  it("says the agent uses its own model when the role names none", () => {
    const choice = chooseRole(input(role()));
    assert.equal(
      choice.reason,
      "alpha takes review with its own model, because that agent is first",
    );
  });

  it("uses the first matching label and keeps what the rule leaves out", () => {
    const assignment = role({
      runners: ["alpha"],
      effort: "high",
      model: "example-large",
      when: [
        { labels: ["docs"], model: "example-small" },
        { labels: ["bug"], agents: ["gamma"] },
      ],
    });
    const missed = chooseRole(input(assignment, { labels: ["Bug"] }));
    assert.equal(missed.agent, "gamma");
    assert.equal(missed.model, undefined);
    assert.equal(missed.effort, "high");
    assert.match(missed.reason, /because the pull request has the label bug$/u);
    assert.doesNotMatch(missed.reason, /Bug/u);
    const first = chooseRole(input(assignment, { labels: ["docs", "bug"] }));
    assert.equal(first.agent, "alpha");
    assert.equal(first.model, "example-small");
    const logged = loggedChoice("review", missed);
    assert.deepEqual(logged, {
      event: "assignment.chosen",
      fields: { role: "review", runner: "gamma", reason: missed.reason },
    });
  });

  it("keeps the role model when a rule names no agents and no model", () => {
    const choice = chooseRole(
      input(
        role({
          model: "example-large",
          effort: "high",
          when: [{ labels: ["bug"], effort: "low" }],
        }),
        { labels: ["bug"] },
      ),
    );
    assert.equal(choice.agent, "alpha");
    assert.equal(choice.model, "example-large");
    assert.equal(choice.effort, "low");
  });

  it("uses the assignment's own list unless a trusted label selects its rule", () => {
    const assignment = role({
      runners: ["alpha"],
      when: [{ labels: ["special"], agents: ["beta"] }],
    });
    assert.deepEqual(assignmentForLabels(assignment, []).runners, ["alpha"]);
    assert.deepEqual(assignmentForLabels(assignment, ["special"]).runners, ["beta"]);
    const state = (roleFailover: readonly string[]) => ({
      now: new Date("2026-01-01T00:00:00Z"),
      threadKey: "octo-org/widgets#7",
      runner: "alpha",
      roleFailover,
      runners: [
        {
          id: "alpha",
          paused: true,
          meetsMinEnforcement: true,
          hasBudget: false,
          meetsModelFloor: true,
        },
        {
          id: "beta",
          paused: false,
          meetsMinEnforcement: true,
          hasBudget: true,
          meetsModelFloor: true,
        },
      ],
      downgraded: false,
      downgradeAllowed: false,
      interrupted: true,
      resultValid: false,
      probeAttempts: 0,
    });
    const policy = {
      policies: {
        "provider.usage-exhausted": [{ do: "failover" as const }, { do: "stop" as const }],
      },
    };
    const event = {
      kind: "provider" as const,
      runner: "alpha",
      reason: "usage-exhausted" as const,
    };
    assert.equal(
      decideExhaustion(event, state(assignmentForLabels(assignment, []).runners), policy).action
        .kind,
      "stop",
    );
    assert.equal(
      decideExhaustion(event, state(assignmentForLabels(assignment, ["special"]).runners), policy)
        .action.kind,
      "failover",
    );
  });

  it("keeps the role failover when a rule names agents and no failover", () => {
    const choice = chooseRole(
      input(
        role({
          model: "example-large",
          effort: "high",
          failover: ["beta"],
          failoverSpecs: { beta: { model: "example-small", effort: "low" } },
          when: [{ labels: ["bug"], agents: ["gamma"] }],
        }),
        { labels: ["bug"], breakers: [breaker("gamma")] },
      ),
    );
    assert.equal(choice.agent, "beta");
    assert.equal(choice.model, "example-small");
    assert.equal(choice.effort, "low");
    const logged = loggedChoice("review", choice);
    assert.equal(logged.event, "assignment.failover");
    assert.equal(logged.fields["from"], "gamma");
    assert.equal(logged.fields["to"], "beta");
    assert.equal(logged.fields["reason"], choice.reason);
    assert.match(choice.reason, /label bug and gamma is paused/u);
  });

  it("drops the role model for a plain failover id and keeps the effort", () => {
    const choice = chooseRole(
      input(
        role({
          failover: ["beta"],
          model: "example-large",
          effort: "high",
        }),
        { breakers: [breaker("alpha")] },
      ),
    );
    assert.equal(choice.agent, "beta");
    assert.equal(choice.model, undefined);
    assert.equal(choice.effort, "high");
    assert.match(choice.reason, /because alpha is paused$/u);
  });

  it("uses the model and effort written on a failover object", () => {
    const choice = chooseRole(
      input(
        role({
          runners: ["alpha", "beta"],
          failover: ["beta"],
          failoverSpecs: { beta: { model: "example-small", effort: "low" } },
          model: "example-large",
          effort: "high",
        }),
        { breakers: [breaker("alpha")] },
      ),
    );
    assert.equal(choice.agent, "beta");
    assert.equal(choice.model, "example-small");
    assert.equal(choice.effort, "low");
    assert.match(choice.reason, /model example-small and effort low, because alpha is paused/u);
  });

  it("keeps role settings when a rotation member replaces a barred first choice", () => {
    const choice = chooseRole(
      input(
        role({
          runners: ["alpha", "beta"],
          rotateEveryRounds: 1,
          model: "opus",
          effort: "high",
          failover: ["beta"],
          failoverSpecs: { beta: { model: "haiku", effort: "low" } },
        }),
        {
          turns: [],
          bars: [
            { setting: "require", strength: "require", did: "changed the code", agents: ["alpha"] },
          ],
        },
      ),
    );
    assert.equal(choice.agent, "beta");
    assert.equal(choice.model, "opus");
    assert.equal(choice.effort, "high");
  });

  it("sets aside a self-reviewing label rule for review, plan and build when an own agent is free", () => {
    for (const roleName of ["review", "plan", "build"]) {
      const assignment = role({
        role: roleName,
        runners: ["alpha"],
        failover: ["beta"],
        failoverSpecs: { beta: { model: "haiku", effort: "low" } },
        model: "opus",
        effort: "high",
        when: [{ labels: ["special"], agents: ["alpha"] }],
      });
      const bars = [
        {
          setting: `${roleName}.distinct_from_fixer`,
          strength: "prefer" as const,
          did: "wrote the change under review",
          agents: ["alpha"],
        },
      ];
      const choice = chooseRole(input(assignment, { labels: ["special"], bars }));
      assert.equal(choice.agent, "beta", roleName);
      assert.equal(choice.model, "haiku", roleName);
      assert.equal(choice.effort, "low", roleName);
      assert.deepEqual(choice.assignment.failover, ["beta"], roleName);
      assert.match(
        choice.reason,
        /label rule was set aside: it left only an agent that wrote the change/u,
      );
    }
  });

  it("gives a backup its own settings, and an own agent the role's, when a label rule is set aside", () => {
    const bars = [
      {
        setting: "review.distinct_from_fixer",
        strength: "prefer" as const,
        did: "wrote the change under review",
        agents: ["alpha"],
      },
    ];
    const rule = { labels: ["special"], agents: ["alpha"] };
    const plain = chooseRole(
      input(role({ runners: ["alpha"], failover: ["beta"], model: "opus", when: [rule] }), {
        labels: ["special"],
        bars,
      }),
    );
    assert.deepEqual([plain.agent, plain.model], ["beta", undefined]);
    const own = chooseRole(
      input(role({ runners: ["beta"], model: "opus", effort: "high", when: [rule] }), {
        labels: ["special"],
        bars,
      }),
    );
    assert.deepEqual([own.agent, own.model, own.effort], ["beta", "opus", "high"]);
  });

  it("uses the role's own free agent when the rule's only free agent wrote the change", () => {
    const assignment = role({
      runners: ["beta"],
      when: [{ labels: ["hard"], agents: ["alpha", "gamma"] }],
    });
    const bars = [
      {
        setting: "review.distinct_from_fixer",
        strength: "prefer" as const,
        did: "wrote the change under review",
        agents: ["alpha"],
      },
    ];
    const paused = [breaker("gamma")];
    const choice = chooseRole(input(assignment, { labels: ["hard"], bars, breakers: paused }));
    assert.equal(choice.agent, "beta");
    const free = chooseRole(input(assignment, { labels: ["hard"], bars }));
    assert.equal(free.agent, "gamma");
    const alone = role({ ...assignment, runners: ["alpha"] });
    const last = chooseRole(input(alone, { labels: ["hard"], bars, breakers: paused }));
    assert.equal(last.agent, "alpha");
  });

  it("keeps the rule when it names a backup that did not write the change", () => {
    const choice = chooseRole(
      input(
        role({
          runners: ["gamma"],
          when: [
            {
              labels: ["special"],
              agents: ["alpha"],
              failover: ["beta"],
              failoverSpecs: { beta: { model: "haiku" } },
            },
          ],
        }),
        {
          labels: ["special"],
          bars: [
            {
              setting: "review.distinct_from_fixer",
              strength: "prefer",
              did: "wrote the change under review",
              agents: ["alpha"],
            },
          ],
        },
      ),
    );
    assert.deepEqual([choice.agent, choice.model], ["beta", "haiku"]);
  });

  it("keeps require strict when a self-reviewing label rule has no other agent", () => {
    const assignment = role({
      runners: ["alpha"],
      when: [{ labels: ["special"], agents: ["alpha"] }],
    });
    const bars = [
      {
        setting: "review.distinct_from_fixer",
        strength: "require" as const,
        did: "wrote the change under review",
        agents: ["alpha"],
      },
    ];
    const choice = chooseRole(input(assignment, { labels: ["special"], bars }));
    assert.equal(choice.decision.kind, "halt");
    assert.equal(choice.agent, undefined);
  });

  it("does not keep a role's failover object when a rule sets its own list", () => {
    const choice = chooseRole(
      input(
        role({
          model: "example-large",
          failover: ["beta"],
          failoverSpecs: { beta: { model: "example-small" } },
          when: [{ labels: ["bug"], failover: ["gamma"] }],
        }),
        { labels: ["bug"], breakers: [breaker("alpha")] },
      ),
    );
    assert.equal(choice.agent, "gamma");
    assert.equal(choice.model, undefined);
    assert.match(choice.reason, /label bug and alpha is paused/u);
  });

  it("uses the role's list when who set the labels cannot be read", () => {
    const choice = chooseRole(
      input(role({ when: [{ labels: ["bug"], agents: ["gamma"] }] }), { labels: null }),
    );
    assert.equal(choice.agent, "alpha");
    assert.match(choice.reason, /who set the labels could not be read/u);
  });

  it("does not mention labels when the role has no rule", () => {
    const choice = chooseRole(input(role(), { labels: null }));
    assert.doesNotMatch(choice.reason, /label/u);
  });

  it("drops the pin when a rule names agents, and keeps it when the rule does not", () => {
    const dropped = chooseRole(
      input(
        role({
          runners: ["alpha", "beta"],
          pinned: "alpha",
          model: "example-large",
          when: [{ labels: ["bug"], agents: ["gamma"] }],
        }),
        { labels: ["Bug"] },
      ),
    );
    assert.equal(dropped.agent, "gamma");
    assert.equal(dropped.model, undefined);
    assert.match(dropped.reason, /label bug/u);
    assert.doesNotMatch(dropped.reason, /pinned/u);
    assert.doesNotMatch(dropped.reason, /Bug/u);
    const kept = chooseRole(
      input(
        role({
          runners: ["alpha", "beta"],
          pinned: "alpha",
          model: "example-large",
          when: [{ labels: ["bug"], effort: "low" }],
        }),
        { labels: ["Bug"] },
      ),
    );
    assert.equal(kept.agent, "alpha");
    assert.equal(kept.model, "example-large");
    assert.match(kept.reason, /label bug, and the role is pinned to that agent/u);
    assert.doesNotMatch(kept.reason, /Bug/u);
  });

  it("rotates inside a rule's agents, and bars the agent that would have run", () => {
    const assignment = role({
      runners: ["alpha"],
      pinned: "alpha",
      rotateEveryRounds: 1,
      failover: ["beta"],
      model: "example-large",
      effort: "high",
      when: [{ labels: ["bug"], agents: ["gamma", "delta"] }],
    });
    const first = chooseRole(input(assignment, { labels: ["bug"] }));
    assert.equal(first.agent, "gamma");
    const next = chooseRole(input(assignment, { labels: ["bug"], turns: ["gamma"] }));
    assert.equal(next.agent, "delta");
    assert.match(next.reason, /label bug, and it is that agent's turn/u);
    const barred = barsFor("review.distinct_from_fixer", "require", ["gamma", "delta"]);
    const stood = chooseRole(input(assignment, { labels: ["bug"], bars: barred }));
    assert.equal(stood.agent, "beta");
    assert.equal(stood.model, undefined);
    assert.equal(stood.effort, "high");
    assert.match(stood.reason, /label bug and gamma could not take this round/u);
  });

  it("follows rotation the same way assign does", () => {
    const assignment = role({ runners: ["alpha", "beta", "gamma"], rotateEveryRounds: 1 });
    const bars = barsFor("review.distinct_from_fixer", "require", ["alpha"]);
    const decided = assign({ assignment, turns: ["alpha"], breakers: [], enforcement: ALL, bars });
    const choice = chooseRole(input(assignment, { turns: ["alpha"], bars, labels: [] }));
    assert.equal(decided.kind, "run");
    if (decided.kind !== "run") return;
    assert.equal(choice.agent, decided.runnerId);
    assert.equal(choice.model, decided.model);
    assert.match(choice.reason, /that agent's turn/u);
  });

  it("says when a sign-in is in use", () => {
    const choice = chooseRole(input(role({ failover: ["beta"] }), { busy: ["alpha"] }));
    assert.equal(choice.agent, "beta");
    assert.match(choice.reason, /the sign-in of alpha is in use/u);
  });
});

describe("chooseFromStore", () => {
  it("pauses when the breakers cannot be read", async () => {
    const store = {
      listOpen: () => Promise.reject(new Error("down")),
    } as unknown as BreakerStore;
    const choice = await chooseFromStore(
      store,
      { threadKey: "octo-org/widgets#7", repo: "octo-org/widgets" },
      new Date("2026-01-01T00:00:00Z"),
      input(role()),
    );
    assert.equal(choice.decision.kind, "paused");
    assert.equal(
      choice.reason,
      "The breaker state could not be read, so agent work is treated as paused.",
    );
  });
});
