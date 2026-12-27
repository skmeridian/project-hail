import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  DEFAULT_PERMISSION_MATRIX,
  authorize,
  buildPermissionMatrix,
  higherRole,
  roleAtLeast,
} from "../../src/authz/matrix.js";
import { ACTIONS, ROLES } from "../../src/authz/types.js";
import type { Action, Role } from "../../src/authz/types.js";

describe("roleAtLeast", () => {
  it("orders none < contributor < maintainer < operator", () => {
    for (const [i, have] of ROLES.entries()) {
      for (const [j, need] of ROLES.entries()) {
        assert.equal(roleAtLeast(have, need), i >= j, `${have} >= ${need}`);
      }
    }
    assert.equal(higherRole("contributor", "maintainer"), "maintainer");
    assert.equal(higherRole("operator", "maintainer"), "operator");
  });

  it("treats a value that is not a role as never enough", () => {
    assert.equal(roleAtLeast("owner" as Role, "contributor"), false);
    assert.equal(roleAtLeast("maintainer", "owner" as Role), false);
  });
});

describe("authorize with the default matrix", () => {
  const operatorOnly: readonly Action[] = ["change-budget", "resume-breaker"];
  const contributorUp: readonly Action[] = ["accept-base-loss"];

  it("decides every action for every role", () => {
    for (const action of ACTIONS) {
      for (const role of ROLES) {
        const expected = operatorOnly.includes(action)
          ? role === "operator"
          : contributorUp.includes(action)
            ? role !== "none"
            : role === "maintainer" || role === "operator";
        const decision = authorize(action, role, DEFAULT_PERMISSION_MATRIX);
        assert.equal(decision.allowed, expected, `${role} ${action}`);
        if (!decision.allowed) assert.equal(decision.reason, "role-too-low");
      }
    }
  });

  it("refuses role none and unknown actions whatever the matrix says", () => {
    const open = Object.fromEntries(ACTIONS.map((action) => [action, "none"])) as never;
    for (const action of ACTIONS) {
      assert.equal(authorize(action, "none", open).allowed, false);
      assert.equal(authorize(action, "maintainer", open).allowed, false);
    }
    assert.equal(
      authorize("launch" as Action, "operator", DEFAULT_PERMISSION_MATRIX).allowed,
      false,
    );
  });
});

describe("buildPermissionMatrix", () => {
  it("returns the defaults when nothing is overridden", () => {
    assert.deepEqual(buildPermissionMatrix({}), {
      matrix: DEFAULT_PERMISSION_MATRIX,
      problems: [],
    });
  });

  it("applies a legal override", () => {
    const { matrix, problems } = buildPermissionMatrix({
      "command.review": "contributor",
      "consent.off": "contributor",
      retry: "operator",
    });
    assert.deepEqual(problems, []);
    assert.equal(authorize("command.review", "contributor", matrix).allowed, true);
    assert.equal(authorize("command.fix", "contributor", matrix).allowed, false);
    assert.equal(authorize("retry", "maintainer", matrix).allowed, false);
  });

  it("rejects none, unknown names and lowering a guarded action, and falls back to the defaults", () => {
    const cases: Readonly<Record<string, string>>[] = [
      { "command.fix": "none" },
      { "command.fix": "owner" },
      { launch: "maintainer" },
      { "opt-in": "contributor" },
      { "consent.on": "contributor" },
      { unhold: "contributor" },
      { "approve-merge": "contributor" },
      { "override-finding": "contributor" },
      { waive: "contributor" },
      { "change-budget": "contributor" },
      { "resume-breaker": "contributor" },
    ];
    for (const overrides of cases) {
      const { matrix, problems } = buildPermissionMatrix({ ...overrides, retry: "operator" });
      assert.equal(problems.length, 1, JSON.stringify(overrides));
      assert.equal(matrix, DEFAULT_PERMISSION_MATRIX);
    }
  });
});
