import assert from "node:assert/strict";
import { test } from "node:test";

import { startOfLastRun } from "../../src/util/textEnd.js";
import { assertLinear } from "./growth.js";

test("the last run of a kind of character begins where only that kind follows", () => {
  assert.equal(startOfLastRun("aab--", /-/u), 3);
  assert.equal(startOfLastRun("--a", /-/u), 3);
  assert.equal(startOfLastRun("---", /-/u), 0);
  assert.equal(startOfLastRun("", /-/u), 0);
  assertLinear((text) => startOfLastRun(`${text}!`, /-/u), ["-"]);
  assertLinear((text) => startOfLastRun(text, /-/u), ["-"]);
});
