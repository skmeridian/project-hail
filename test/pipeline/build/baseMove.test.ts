import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { changedPlanFiles } from "../../../src/pipeline/build/baseMove.js";
import type { PlanFileFact } from "../../../src/pipeline/build/validatePlan.js";

const file = (over: Partial<PlanFileFact> = {}): PlanFileFact => ({
  ...{ path: "src/widget.ts", kind: "text", text: "one", confined: true },
  ...over,
});
const absent: PlanFileFact = { path: "src/widget.ts", kind: "absent", confined: true };

describe("the files of a plan on a moved base", () => {
  it("names exactly the files that are not the same", () => {
    const other = file({ path: "src/other.ts" });
    assert.deepEqual(changedPlanFiles([file(), other], [other, file()]), { ok: true, value: [] });
    assert.deepEqual(changedPlanFiles([absent], [absent]), { ok: true, value: [] });
    for (const now of [file({ text: "two" }), file({ confined: false }), absent]) {
      assert.deepEqual(changedPlanFiles([file(), other], [now, other]), {
        ok: true,
        value: ["src/widget.ts"],
      });
    }
  });

  it("never takes a file that could not be read as unchanged", () => {
    const unread: PlanFileFact = { path: "src/widget.ts", kind: "unreadable", confined: true };
    const bare: PlanFileFact = { path: file().path, kind: "text", confined: true };
    for (const [before, tip] of [
      [[unread], [unread]],
      [[file()], [unread]],
      [[unread], [file()]],
      [[file()], []],
      [[bare], [bare]],
      [[], [file()]],
    ] as const) {
      assert.deepEqual(changedPlanFiles(before, tip), { ok: false });
    }
  });
});
