import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { ENFORCEMENT_LEVELS } from "../../src/config/schema/agents.js";
import type {
  BUDGET_SCOPES,
  BUDGET_UNITS,
  BUDGET_WINDOWS,
} from "../../src/config/schema/budgets.js";
import { FORGE_KINDS } from "../../src/config/schema/forges.js";
import type { SEVERITIES } from "../../src/config/schema/policy.js";
import type { AgentConfig, ConsentConfig, ReviewerConfig } from "../../src/config/types.js";
import type { BudgetScope, BudgetUnit, BudgetWindow } from "../../src/core/types.js";
import type { ConsentMode, ForgeIdentity, ForgeKind } from "../../src/forge/types.js";
import type { Severity } from "../../src/pipeline/types.js";
import type { AuthMode, Enforcement } from "../../src/runners/types.js";

/**
 * Configuration may not import the modules it configures, so it repeats a
 * few of their unions. These checks fail to compile when a copy drifts from
 * its contract in either direction.
 */
type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
const same = <A, B>(proof: Same<A, B>): boolean => proof;

describe("configuration matches the contracts it feeds", () => {
  it("uses the same unions as the module contracts", () => {
    assert.ok(same<(typeof FORGE_KINDS)[number], ForgeKind>(true));
    assert.ok(same<(typeof BUDGET_SCOPES)[number], BudgetScope>(true));
    assert.ok(same<(typeof BUDGET_UNITS)[number], BudgetUnit>(true));
    assert.ok(same<(typeof BUDGET_WINDOWS)[number], BudgetWindow["kind"]>(true));
    assert.ok(same<(typeof ENFORCEMENT_LEVELS)[number], Enforcement>(true));
    assert.ok(same<(typeof SEVERITIES)[number], Severity>(true));
    assert.ok(same<AgentConfig["auth"]["mode"], AuthMode>(true));
    assert.ok(
      same<Exclude<ReviewerConfig, { readonly type: "agent" }>["summon_identity"], ForgeIdentity>(
        true,
      ),
    );
    assert.ok(same<Exclude<ConsentConfig["mode"], "auto">, ConsentMode>(true));
    assert.equal(FORGE_KINDS.length, 5);
  });
});
