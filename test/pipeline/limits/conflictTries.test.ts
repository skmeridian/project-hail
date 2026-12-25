import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { ConflictFile } from "../../../src/pipeline/handlers/deps.js";
import {
  countFileTries,
  repeatedConflicts,
  repeatedConflictText,
} from "../../../src/pipeline/limits/conflictTries.js";
import type { RecordedTry } from "../../../src/pipeline/limits/conflictTries.js";

const tried = (settled: boolean, ...files: (string | ConflictFile)[]): RecordedTry => ({
  files: files.map((file) => (typeof file === "string" ? { path: file } : file)),
  extension: null,
  settled,
  returned: false,
  ...{ headSha: "h1", baseSha: "b1" },
});
const at = (files: readonly ConflictFile[], headSha = "h2") => ({ files, headSha, baseSha: "b1" });
const count = (tries: readonly RecordedTry[], ...files: ConflictFile[]) =>
  countFileTries(tries, at(files)).map(({ open }) => open);

describe("countFileTries", () => {
  it("counts since the last confirmed attempt that had the file", () => {
    const tries = [tried(false, "a"), tried(true, "a", "b"), tried(false, "a"), tried(true, "c")];
    assert.deepEqual(count(tries, { path: "a" }, { path: "b" }, { path: "new" }), [1, 0, 0]);
  });

  it("leaves out an attempt that was given back, and clears nothing by it", () => {
    const back = { ...tried(false, "a"), returned: true };
    assert.deepEqual(count([tried(false, "a"), back], { path: "a" }), [1]);
  });

  it("does not take a second attempt at the same merge for a second conflict", () => {
    const tries = [tried(false, "a")];
    const now = [{ path: "a" }];
    assert.deepEqual(repeatedConflicts(countFileTries(tries, at(now, "h1"))), []);
    assert.deepEqual(repeatedConflicts(countFileTries(tries, at(now, "h2"))), now);
  });

  it("follows the renames git reported, over several attempts", () => {
    const tries = [tried(false, "one"), tried(false, { path: "two", renamedFrom: "one" })];
    assert.deepEqual(count(tries, { path: "three", renamedFrom: "two" }), [2]);
    assert.deepEqual(count(tries, { path: "one" }), [2], "back under its old name");
    assert.deepEqual(count(tries, { path: "three" }), [0], "no rename reported, none guessed");
  });
});

describe("repeatedConflictText", () => {
  it("names the file and the other pull request from the second conflict on", () => {
    const tries = [tried(true, "src/a.ts")];
    const now = [{ path: "src/a.ts", otherPr: 12 }, { path: "src/b.ts" }];
    const text = repeatedConflictText(repeatedConflicts(countFileTries(tries, at(now))));
    assert.match(text ?? "", /"src\/a\.ts" \(with pull request 12\)/u);
    assert.doesNotMatch(text ?? "", /b\.ts/u);
    assert.equal(repeatedConflictText(repeatedConflicts(countFileTries([], at(now)))), null);
  });

  it("quotes and cuts a path, and names only a few", () => {
    const many = Array.from({ length: 8 }, (_, n) => ({ path: `${"x".repeat(400)}\n${n}` }));
    const text = repeatedConflictText(many) ?? "";
    assert.ok(text.length < 1500 && !text.includes("\n"));
    assert.match(text, /and 3 more/u);
  });
});
