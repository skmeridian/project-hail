import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { parseArgs, quoteArg } from "../../src/cli/args.js";
import type { ArgSpec } from "../../src/cli/args.js";

const SPEC: ArgSpec = {
  flags: [
    { name: "mode", kind: "value", choices: ["loop", "once", "drain"], help: "" },
    { name: "config", kind: "value", help: "" },
    { name: "dry-run", kind: "boolean", help: "" },
  ],
  positionals: [
    { name: "first", required: true, help: "" },
    { name: "second", required: false, help: "" },
  ],
};

function ok(argv: readonly string[]): { flags: object; positionals: object; help: boolean } {
  const result = parseArgs(SPEC, argv);
  assert.ok(result.ok, result.ok ? "" : result.message);
  return result.args;
}

function message(argv: readonly string[]): string {
  const result = parseArgs(SPEC, argv);
  assert.ok(!result.ok, "expected a usage error");
  return result.message;
}

describe("parseArgs", () => {
  it("accepts both value forms, booleans and positionals in any order", () => {
    assert.deepEqual(ok(["--mode", "once", "a", "--dry-run", "--config=x.yaml", "b"]), {
      flags: { mode: "once", "dry-run": true, config: "x.yaml" },
      positionals: { first: "a", second: "b" },
      help: false,
    });
  });

  it("keeps an '=' inside a value", () => {
    assert.deepEqual(ok(["a", "--config=k=v"]).flags, { config: "k=v" });
  });

  it("treats everything after -- as positional", () => {
    assert.deepEqual(ok(["--", "--mode"]).positionals, { first: "--mode" });
  });

  it("reports help without validating the rest", () => {
    assert.equal(ok(["--help"]).help, true);
    assert.equal(ok(["-h", "--mode", "once"]).help, true);
  });

  it("refuses unknown, repeated, valueless and out-of-range options", () => {
    assert.equal(message(["a", "--nope"]), 'unknown option "--nope"');
    assert.equal(message(["a", "-x"]), 'unknown option "-x"');
    assert.match(message(["a", "--mode", "once", "--mode=loop"]), /more than once/);
    assert.match(message(["a", "--mode"]), /--mode needs a value/);
    assert.match(message(["a", "--mode", "--dry-run"]), /--mode needs a value/);
    assert.match(message(["a", "--config="]), /--config needs a value/);
    assert.match(message(["a", "--dry-run=yes"]), /takes no value/);
    assert.equal(
      message(["a", "--mode", "sideways"]),
      "option --mode must be one of: loop, once, drain",
    );
  });

  it("refuses a missing required positional and a surplus one", () => {
    assert.equal(message([]), "missing argument <first>");
    assert.equal(message(["a", "b", "c"]), 'unexpected argument "c"');
  });

  it("never repeats an option's value in an error", () => {
    for (const argv of [
      ["a", "--secret=hunter2-value"],
      ["a", "--mode=hunter2-value"],
      ["a", "--dry-run=hunter2-value"],
      ["a", "--config=x", "--config=hunter2-value"],
    ]) {
      assert.ok(!message(argv).includes("hunter2"), argv.join(" "));
    }
  });
});

describe("quoteArg", () => {
  it("escapes control characters and cuts long text short", () => {
    assert.equal(quoteArg("a\u001bb"), '"a\\u001bb"');
    assert.ok(quoteArg("x".repeat(500)).length < 60);
  });
});
