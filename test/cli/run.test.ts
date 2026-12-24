import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { EXIT_OK, EXIT_USAGE, runCli } from "../../src/cli/run.js";

function capture(argv: readonly string[]): { code: number; out: string; err: string } {
  let out = "";
  let err = "";
  const code = runCli(argv, "1.2.3", {
    stdout: (text) => {
      out += text;
    },
    stderr: (text) => {
      err += text;
    },
  });
  return { code, out, err };
}

describe("runCli", () => {
  it("prints the version", () => {
    for (const flag of ["--version", "-V"]) {
      assert.deepEqual(capture([flag]), { code: EXIT_OK, out: "hail 1.2.3\n", err: "" });
    }
  });

  it("prints help for --help, -h, help and no arguments", () => {
    for (const argv of [["--help"], ["-h"], ["help"], []]) {
      const result = capture(argv);
      assert.equal(result.code, EXIT_OK);
      assert.match(result.out, /^hail 1\.2\.3 - HAIL: Human AI Loop\n/);
      assert.match(result.out, /pre-alpha/);
      assert.equal(result.err, "");
    }
  });

  it("rejects unknown arguments with a usage error on stderr", () => {
    const result = capture(["frobnicate"]);
    assert.equal(result.code, EXIT_USAGE);
    assert.equal(result.out, "");
    assert.match(result.err, /unknown command or option "frobnicate"/);
  });

  it("quotes control characters in the echoed argument", () => {
    const result = capture(["\u001b[31mred"]);
    assert.equal(result.code, EXIT_USAGE);
    assert.ok(!result.err.includes("\u001b"), "raw escape character must not be echoed");
  });
});
