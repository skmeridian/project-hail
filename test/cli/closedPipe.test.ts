import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { onOutputError } from "../../src/cli/closedPipe.js";

const closed = Object.assign(new Error("write EPIPE"), { code: "EPIPE" });
const full = Object.assign(new Error("no space left"), { code: "ENOSPC" });

describe("onOutputError", () => {
  it("ends a command that prints a list quietly when the reader is gone", () => {
    for (const argv of [
      ["decisions", "--json"],
      ["breaker", "list"],
      ["log", "7"],
      ["worker", "--help"],
      ["--help"],
      [],
    ]) {
      onOutputError(argv)(closed);
    }
  });

  it("does not hide another error, nor a command that would go on unheard", () => {
    assert.throws(() => onOutputError(["decisions"])(full), full);
    assert.throws(() => onOutputError(["worker", "--mode", "loop"])(closed), closed);
    assert.throws(() => onOutputError(["log", "7", "--follow"])(closed), closed);
  });
});
