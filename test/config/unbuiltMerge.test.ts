import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { checkConfig } from "../../src/config/check.js";
import { parseConfig } from "../../src/config/parse.js";
import { minimal } from "./fixtures.js";

const ROOTS = {
  root: "/srv/hail/work",
  host_root: "/srv/hail/host",
  accept_detection_only: true,
};

/** A configuration a worker can start from, with this repository's merge changed. */
const checked = (merge: Record<string, unknown>, mode = "shadow") =>
  checkConfig({
    ...minimal(),
    routing: { instance_id: "hail-a" },
    workspace: ROOTS,
    repos: { "octo-org/widgets": { mode, merge } },
  });

const about = (merge: Record<string, unknown>, mode = "shadow"): string[] =>
  checked(merge, mode)
    .startProblems.filter(({ path }) => path.includes(".merge."))
    .map(({ path, message }) => `${path} ${message}`);

describe("merge settings this build cannot send", () => {
  it("is an error for auto-merge where Hail would merge, and the file still loads", () => {
    const found = about({ mode: "auto-merge" });
    assert.deepEqual(found, [
      'repos["octo-org/widgets"].merge.mode is not built yet, so use direct or queue',
    ]);
    assert.equal(checked({ mode: "auto-merge" }).ok, true);
    assert.equal(about({ mode: "auto-merge" }, "live").length, 1);
    for (const mode of ["manual", "dry-run", "queue", "direct"]) {
      assert.deepEqual(about({ mode }), []);
    }
    assert.deepEqual(about({ mode: "auto-merge" }, "off"), []);
  });

  it("is an error for fast-forward where Hail would send it, and quiet with a merge queue", () => {
    assert.deepEqual(about({ strategy: "fast-forward" }), [
      'repos["octo-org/widgets"].merge.strategy is not built yet, so use squash, merge or rebase',
    ]);
    assert.equal(about({ mode: "auto-merge", strategy: "fast-forward" }).length, 2);
    for (const mode of ["queue", "manual", "dry-run"]) {
      assert.deepEqual(about({ mode, strategy: "fast-forward" }), []);
    }
    assert.deepEqual(about({ strategy: "fast-forward" }, "off"), []);
    for (const strategy of ["squash", "merge", "rebase"]) {
      assert.deepEqual(about({ strategy }), []);
    }
  });

  it("still parses both values", () => {
    const loaded = parseConfig(
      minimal({
        repos: {
          "octo-org/widgets": { merge: { mode: "auto-merge", strategy: "fast-forward" } },
        },
      }),
    );
    const repo = loaded.repos["octo-org/widgets"];
    assert.equal(repo?.merge.mode, "auto-merge");
    assert.equal(repo?.merge.strategy, "fast-forward");
  });
});
