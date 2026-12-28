import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { BreakerStore } from "../../src/core/types.js";
import { assign } from "../../src/runners/assignment.js";
import { barsFor } from "../../src/runners/independence.js";
import { chooseFromStore, chooseRole } from "../../src/runners/choice.js";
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
    assert.equal(missed.model, "example-large");
    assert.equal(missed.effort, "high");
    assert.match(missed.reason, /because the pull request has the label bug$/u);
    const first = chooseRole(input(assignment, { labels: ["docs", "bug"] }));
    assert.equal(first.agent, "alpha");
    assert.equal(first.model, "example-small");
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

  it("keeps a pin when a rule names other agents", () => {
    const choice = chooseRole(
      input(
        role({
          runners: ["alpha", "beta"],
          pinned: "alpha",
          when: [{ labels: ["bug"], agents: ["gamma"] }],
        }),
        { labels: ["bug"] },
      ),
    );
    assert.equal(choice.agent, "alpha");
    assert.match(choice.reason, /pinned to that agent/u);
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
