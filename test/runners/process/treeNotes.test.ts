import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { MAX_PROCESS_NOTES, noteTree } from "../../../src/runners/process/treeNotes.js";

const row = (pid: number, ppid: number, name: string) => ({ pid, ppid, startedAtMs: 0, name });
const shape = (notes: ReturnType<typeof noteTree>) =>
  notes.map(({ name, depth }) => `${"-".repeat(depth)}${name}`);

describe("noteTree", () => {
  it("lists parents before children, detached ones under the root, and no stranger", () => {
    const rows = [
      row(5, 4, "test"),
      row(9, 1, "daemon"),
      row(10, 9, "helper"),
      row(2, 1, "agent"),
      row(4, 2, "shell"),
      row(7, 1, "stranger"),
    ];
    const notes = noteTree(rows, 2, new Set([4, 5, 9, 10]));
    assert.deepEqual(shape(notes), ["agent", "-shell", "--test", "-daemon", "--helper"]);
  });

  it("ends on rows that name each other as parent, and at its limit", () => {
    assert.deepEqual(shape(noteTree([row(4, 5, "a"), row(5, 4, "b")], 2, new Set([4, 5]))), [
      "-a",
      "--b",
    ]);
    const many = Array.from({ length: 100 }, (_, at) => row(at + 10, 2, "x"));
    const all = new Set(many.map(({ pid }) => pid));
    assert.equal(noteTree([row(2, 1, "agent"), ...many], 2, all).length, MAX_PROCESS_NOTES);
  });
});
