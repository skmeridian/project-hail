import assert from "node:assert/strict";
import { it } from "node:test";

import { parseNameStatus } from "../../src/workspace/unpushedCheckout.js";

it("reads git's list of changed paths, with both paths of a rename", () => {
  const text = ["M", "a b.ts", "R087", "old.ts", "new.ts", "D", "x\n.ts", "T", "link", ""].join(
    "\0",
  );
  assert.deepEqual(parseNameStatus(text), [
    { path: "a b.ts", status: "modified" },
    { path: "new.ts", status: "renamed", previousPath: "old.ts" },
    { path: "x\n.ts", status: "removed" },
    { path: "link", status: "other" },
  ]);
  assert.deepEqual(parseNameStatus(""), []);
  assert.throws(() => parseNameStatus("R100\0only.ts\0"), /no path/u);
});
