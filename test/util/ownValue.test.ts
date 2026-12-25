import assert from "node:assert/strict";
import { it } from "node:test";

import { ownValue } from "../../src/util/ownValue.js";

it("finds the table's own entries and nothing that every object inherits", () => {
  const table = { open: 1 };
  assert.equal(ownValue(table, "open"), 1);
  for (const name of ["closed", "constructor", "toString", "__proto__"]) {
    assert.equal(ownValue<unknown>(table, name), undefined, name);
  }
});
