import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { BaseDriftInput } from "../../../src/pipeline/merge/index.js";
import { decideBaseDrift } from "../../../src/pipeline/merge/index.js";

const base: BaseDriftInput = {
  behindBase: true,
  policy: "merge-base",
  requireUpToDate: true,
  strategy: "squash",
  at: "gate",
};

describe("decideBaseDrift", () => {
  const rows: readonly (readonly [string, Partial<BaseDriftInput>, string])[] = [
    ["behind, required, merge-base, at the gate", {}, "update-branch"],
    ["behind, required, merge-base, elsewhere", { at: "elsewhere" }, "leave"],
    ["behind, required, require-human", { policy: "require-human" }, "require-human"],
    ["behind, required, never", { policy: "never" }, "require-human"],
    ["behind, but a queue tests it on the latest base", { baseHasQueue: true }, "proceed"],
    ["unknown, with a queue", { behindBase: undefined, baseHasQueue: true }, "proceed"],
    ["up to date", { behindBase: false }, "proceed"],
    ["unknown, required", { behindBase: undefined }, "unknown"],
    ["behind, not required", { requireUpToDate: false }, "proceed"],
    ["unknown, not required", { requireUpToDate: false, behindBase: undefined }, "proceed"],
    [
      "behind, not required, fast-forward",
      { requireUpToDate: false, strategy: "fast-forward" },
      "update-branch",
    ],
    [
      "unknown, fast-forward",
      { requireUpToDate: false, strategy: "fast-forward", behindBase: undefined },
      "unknown",
    ],
  ];
  for (const [title, input, kind] of rows) {
    it(`${title}: ${kind}`, () => {
      assert.equal(decideBaseDrift({ ...base, ...input }).kind, kind);
    });
  }

  it("an update is always a merge, for every combination that updates", () => {
    for (const policy of ["merge-base", "require-human", "never"] as const) {
      for (const strategy of ["squash", "merge", "rebase", "fast-forward"] as const) {
        for (const at of ["gate", "elsewhere"] as const) {
          const d = decideBaseDrift({ ...base, policy, strategy, at });
          if (d.kind === "update-branch") {
            assert.equal(d.method, "merge");
            assert.equal(at, "gate", "a branch is updated only at the gate");
            assert.equal(policy, "merge-base");
          }
        }
      }
    }
  });
});
