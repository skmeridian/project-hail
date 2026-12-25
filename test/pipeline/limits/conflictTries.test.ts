import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { ConflictFile } from "../../../src/pipeline/handlers/deps.js";
import {
  countFileTries,
  repeatedConflicts,
  repeatedConflictText,
} from "../../../src/pipeline/limits/conflictTries.js";
import type { ConflictTry } from "../../../src/pipeline/limits/conflictTries.js";

const tried = (settled: boolean, ...files: (string | ConflictFile)[]): ConflictTry => ({
  files: files.map((file) => (typeof file === "string" ? { path: file } : file)),
  extension: null,
  settled,
});
const count = (tries: readonly ConflictTry[], ...files: ConflictFile[]) =>
  countFileTries(tries, files).map(({ open, ever }) => [open, ever]);

describe("countFileTries", () => {
  it("counts since the last confirmed attempt that had the file", () => {
    const tries = [tried(false, "a"), tried(true, "a", "b"), tried(false, "a"), tried(true, "c")];
    assert.deepEqual(count(tries, { path: "a" }, { path: "b" }, { path: "new" }), [
      [1, 3],
      [0, 1],
      [0, 0],
    ]);
  });

  it("follows the renames git reported, over several attempts", () => {
    const tries = [tried(false, "one"), tried(false, { path: "two", renamedFrom: ["one"] })];
    assert.deepEqual(count(tries, { path: "three", renamedFrom: ["two"] }), [[2, 2]]);
    assert.deepEqual(count(tries, { path: "one" }), [[2, 2]], "back under its old name");
    assert.deepEqual(count(tries, { path: "three" }), [[0, 0]], "no rename reported, none guessed");
  });
});

describe("repeatedConflictText", () => {
  it("names the file and the other pull request from the second conflict on", () => {
    const tries = [tried(true, "src/a.ts")];
    const now = [{ path: "src/a.ts", otherPr: 12 }, { path: "src/b.ts" }];
    const text = repeatedConflictText(repeatedConflicts(countFileTries(tries, now)));
    assert.match(text ?? "", /"src\/a\.ts" \(with pull request 12\)/u);
    assert.doesNotMatch(text ?? "", /b\.ts/u);
    assert.equal(repeatedConflictText(repeatedConflicts(countFileTries([], now))), null);
  });

  it("quotes and cuts a path, and names only a few", () => {
    const many = Array.from({ length: 8 }, (_, n) => ({ path: `${"x".repeat(400)}\n${n}` }));
    const text = repeatedConflictText(many) ?? "";
    assert.ok(text.length < 1500 && !text.includes("\n"));
    assert.match(text, /and 3 more/u);
  });
});
