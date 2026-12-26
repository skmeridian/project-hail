import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { checkConfig } from "../../src/config/check.js";
import { minimal } from "./fixtures.js";

const warned = (merge: Record<string, unknown>, mode = "shadow"): string[] =>
  checkConfig(minimal({ repos: { "octo-org/widgets": { mode, merge } } }))
    .warnings.filter(({ path }) => path.includes("_template"))
    .map(({ path, message }) => `${path} ${message}`);
const both = { title_template: "{title} (#{number})", body_template: "Pull request {number}" };

describe("commit templates that no merge uses", () => {
  it("are a warning each with the merge queue", () => {
    const found = warned({ mode: "queue", ...both });
    assert.equal(found.length, 2);
    assert.match(
      found[0] ?? "",
      /octo-org\/widgets.*title_template has no effect: the merge queue/u,
    );
    assert.equal(warned({ mode: "queue" }).length, 0);
    assert.equal(warned({ mode: "queue", ...both }, "off").length, 0);
  });

  it("are a warning with a strategy that writes no commit, and none with a usual merge", () => {
    assert.match(warned({ strategy: "rebase", ...both })[1] ?? "", /writes no commit of its own/u);
    for (const strategy of ["squash", "merge"]) assert.deepEqual(warned({ strategy, ...both }), []);
  });
});
