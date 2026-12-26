import assert from "node:assert/strict";
import { it } from "node:test";

import type { ChangedFile } from "../../../src/forge/types.js";
import { decideStop } from "../../../src/pipeline/gate/evaluate.js";
import { lineMove, occupiedPaths, overlaps } from "../../../src/pipeline/ordering/turn.js";
import { readable, unreadable } from "../../../src/pipeline/types.js";
import type { Blocker } from "../../../src/pipeline/types.js";

const none = () => false;
const file = (path: string, over: Partial<ChangedFile> = {}): ChangedFile => ({
  ...{ path, status: "modified", additions: 1, deletions: 0 },
  ...over,
});

it("counts both names of a renamed file, and does not guess an unreadable list", () => {
  const files = [file("new.ts", { status: "renamed", previousPath: "old.ts" }), file("a.ts")];
  assert.deepEqual(occupiedPaths(readable(files)), ["new.ts", "old.ts", "a.ts"]);
  assert.equal(occupiedPaths(unreadable("unreadable", "error")), null);
  const many = Array.from({ length: 3_001 }, (_, n) => file(`${String(n)}.ts`));
  assert.equal(occupiedPaths(readable(many)), null);
});

it("finds a shared file that counts, and takes unknown files for shared", () => {
  assert.equal(overlaps(["a", "b"], ["b"], none), true);
  assert.equal(overlaps(["a"], ["b"], none), false);
  const ignored = overlaps(["b"], ["b"], (path) => path === "b");
  assert.equal(ignored, false);
  assert.equal(overlaps(null, ["b"], none), true);
  assert.equal(overlaps(["b"], null, none), true);
});

it("joins to merge or to be updated, keeps its place on the way there, leaves for a fix or a person", () => {
  const move = (stop: Blocker["stop"], routeTo?: Blocker["routeTo"]) => {
    const blocker: Blocker = {
      ...{ predicate: "head", reason: "head-moved", message: "invented", stop },
      ...(routeTo === undefined ? {} : { routeTo }),
    };
    return lineMove(decideStop({ kind: "blocked", blockers: [blocker] }));
  };
  assert.equal(lineMove({ kind: "merge", head: "aaa" }), "turn");
  assert.equal(move("route", "run.update-branch"), "turn");
  assert.equal(move("route", "run.resolve-conflict"), "turn");
  assert.equal(move("route", "run.internal-review"), "keep");
  assert.equal(move("route", "run.external-review"), "keep");
  assert.equal(move("wait"), "keep");
  assert.equal(move("retry"), "keep");
  assert.equal(move("route", "run.fixer"), "leave");
  assert.equal(move("park"), "leave");
  assert.equal(move("refuse"), "leave");
  assert.equal(move("skip"), "leave");
});
