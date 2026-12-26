import assert from "node:assert/strict";
import { it } from "node:test";

import { formatVerifyTable } from "../../../src/forge/github/verify.js";

it("keeps a cell in its column, whatever it holds", () => {
  const detail = "a|b \\| c\r\nd";
  const table = formatVerifyTable([{ capability: "x", call: "GET /x", result: "pass", detail }]);
  assert.equal(table.split("\n").at(-1), "| x | GET /x | pass | a\\|b \\\\\\| c d |");
});
