import assert from "node:assert/strict";
import path from "node:path";
import { describe, it } from "node:test";

import { runLogPath } from "../../../src/cli/compose/runLogs.js";

describe("runLogPath", () => {
  const root = path.resolve("host", "transcripts");
  const at = new Date("2031-03-04T12:34:56.789Z");

  it("puts the runs of a pull request in one directory, named by time and role", () => {
    const run = { threadKey: "octo-org/widgets#7", role: "review" };
    const file = runLogPath(root, run, at, "0123456789ab");
    assert.equal(path.basename(file), "2031-03-04T123456-review-01234567.log");
    assert.equal(path.dirname(path.dirname(file)), root);
    assert.equal(path.dirname(file), path.dirname(runLogPath(root, run, new Date(0), "x")));
  });

  it("stays inside the root whatever the role and the thread are called", () => {
    const file = runLogPath(root, { threadKey: "../../x", role: "..\\../etc: a" }, at, "abcdefgh");
    assert.equal(path.dirname(path.dirname(file)), root);
    assert.match(path.basename(file), /^[a-zA-Z0-9_.-]+$/u);
  });
});
