import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { smallestRunOf } from "../../../src/cli/compose/agentSettings.js";
import type { BudgetedRole } from "../../../src/cli/compose/agentSettings.js";
import type { BudgetLimit } from "../../../src/core/types.js";

const role = (repo: string, agents: string[], tokens: number): BudgetedRole => ({
  repo,
  settings: {
    assignment: {
      ...{ role: "review", profile: "read-only", rotateEveryRounds: 1 },
      ...{ runners: agents.slice(0, 1), failover: agents.slice(1) },
    },
    estimate: { inputTokens: tokens, outputTokens: 10, estimated: true },
  },
});

const ROLES = [
  role("octo-org/widgets", ["agent-a"], 500),
  role("octo-org/gears", ["agent-b", "agent-a"], 300),
  role("octo-org/gears", ["agent-c"], 100),
];

const smallest = (limit: Pick<BudgetLimit, "scope" | "scopeId" | "unit">, price: number | null) =>
  smallestRunOf(
    ROLES,
    { limit: 1000, window: { kind: "per_day" }, softRatio: 0.8, ...limit },
    price,
  );

describe("smallestRunOf", () => {
  it("looks only at the roles that count against the budget", () => {
    const unit = "tokens";
    assert.equal(smallest({ scope: "global", unit }, null), 110);
    assert.equal(smallest({ scope: "repo", scopeId: "Octo-Org/Widgets", unit }, null), 510);
    assert.equal(smallest({ scope: "runner", scopeId: "agent-a", unit }, null), 310);
    assert.equal(smallest({ scope: "repo", scopeId: "octo-org/other", unit }, null), null);
  });

  it("counts a run without a price as the ceiling it is reserved with", () => {
    assert.equal(smallest({ scope: "global", unit: "cost_usd" }, 5), 5);
    assert.equal(smallest({ scope: "global", unit: "agent_runs" }, 5), 1);
  });
});
