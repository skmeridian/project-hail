import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { DEFAULT_ALLOW_FILE, runSecretScan } from "../../src/security/scanCommand.js";
import { FakeScanSource } from "../fakes/scanSource.js";
import { diffAdding, SAMPLES } from "./samples.js";

const sample = SAMPLES.find((candidate) => candidate.ruleId === "connection-string");
assert.ok(sample !== undefined);
const allowIt = JSON.stringify({
  allow: [{ path: "conf/*", rule: "connection-string", reason: "invented fixture" }],
});

describe("runSecretScan --base", () => {
  it("exits 1 and names file, line and rule, never the value", () => {
    const source = new FakeScanSource();
    source.diffs.set("base", diffAdding("conf/db.txt", ["ok", sample.line]));
    const result = runSecretScan(["--base", "base"], source);
    assert.equal(result.exitCode, 1);
    assert.match(result.output[0] ?? "", /^conf\/db\.txt:2 \[connection-string\] /u);
    assert.ok(!result.output.join("\n").includes(sample.secret));
  });

  it("reads the allow-list from the base ref, so a change cannot exempt itself", () => {
    const source = new FakeScanSource();
    source.diffs.set(
      "base",
      diffAdding("conf/db.txt", [sample.line]) + diffAdding(DEFAULT_ALLOW_FILE, [allowIt]),
    );
    // The change adds an allow-list to the working tree; the base has none.
    source.working.set(DEFAULT_ALLOW_FILE, allowIt);
    assert.equal(runSecretScan(["--base", "base"], source).exitCode, 1);
    assert.deepEqual(source.refReads, [{ ref: "base", path: DEFAULT_ALLOW_FILE }]);

    source.setFileAt("base", DEFAULT_ALLOW_FILE, allowIt);
    const allowed = runSecretScan(["--base", "base"], source);
    assert.equal(allowed.exitCode, 0);
    assert.match(allowed.output[0] ?? "", /0 finding\(s\), 1 allow-listed/u);
  });

  it("fails closed with exit 2 on an invalid allow-list or an unreadable diff", () => {
    const source = new FakeScanSource();
    source.diffs.set("base", "");
    for (const text of ["{not json", '{"allow":[{"rule":"nope","reason":"x"}]}']) {
      source.setFileAt("base", DEFAULT_ALLOW_FILE, text);
      assert.equal(runSecretScan(["--base", "base"], source).exitCode, 2);
    }
    assert.equal(runSecretScan(["--base", "missing"], new FakeScanSource()).exitCode, 2);
  });
});

describe("runSecretScan --all", () => {
  it("scans tracked files with the working-tree allow-list and skips unreadable files", () => {
    const source = new FakeScanSource();
    source.working.set("conf/db.txt", sample.line);
    source.working.set("src/db.txt", `\n\n${sample.line}\n`);
    source.working.set(DEFAULT_ALLOW_FILE, allowIt);
    const result = runSecretScan(["--all"], source);
    assert.equal(result.exitCode, 1);
    assert.match(result.output[0] ?? "", /^src\/db\.txt:3 \[connection-string\] /u);
    assert.match(result.output[1] ?? "", /1 finding\(s\), 1 allow-listed/u);
  });

  it("exits 0 on a clean tree", () => {
    const source = new FakeScanSource();
    source.working.set("README.md", "# widgets\n");
    assert.deepEqual(runSecretScan(["--all"], source), {
      exitCode: 0,
      output: ["secret scan (tracked files): 0 finding(s), 0 allow-listed"],
    });
  });
});

describe("runSecretScan arguments", () => {
  it("prints usage and exits 2 for missing, unknown or conflicting arguments", () => {
    const source = new FakeScanSource();
    for (const argv of [
      [],
      ["--base"],
      ["--all", "--base", "x"],
      ["--nope"],
      ["--base", "--all"],
    ]) {
      const result = runSecretScan(argv, source);
      assert.equal(result.exitCode, 2, argv.join(" "));
      assert.match(result.output[0] ?? "", /^usage: /u);
    }
  });
});
