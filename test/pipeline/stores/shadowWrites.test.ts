import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { WRITE_EFFECTS, writeOf } from "../../../src/pipeline/stores/shadowWrites.js";

const HEAD = "c07d".repeat(10);
const of = (kind: string, key = HEAD, mode: string | null = null) => {
  const write = writeOf({ kind, key, head: HEAD, mode });
  return write === null ? null : [write.kind, write.target];
};

describe("which write a held-back effect stands for", () => {
  it("names each one, with a target only where the name is Hail's own", () => {
    assert.deepEqual(of("thread-reply", `${HEAD}:T1`), ["answer-thread", null]);
    assert.deepEqual(of("thread-would-resolve", `${HEAD}:T1`), ["resolve-thread", null]);
    assert.deepEqual(of("external-summon", `a:b:${HEAD}:2`), ["ask-reviewer", "a:b"]);
    assert.deepEqual(of("external-summon", "of another form"), ["ask-reviewer", null]);
    assert.deepEqual(of("merge", HEAD, "direct"), ["merge", null]);
    assert.deepEqual(of("merge", HEAD, "queue"), ["enqueue", null]);
    assert.deepEqual(of("merge-dequeue"), ["dequeue", null]);
    assert.deepEqual(of("fix-dequeue"), ["dequeue", null]);
    assert.deepEqual(of("merge-branch-delete"), ["delete-branch", null]);
    for (const kind of WRITE_EFFECTS) assert.notEqual(of(kind), null, kind);
  });

  it("takes no text and no state for a write, and counts a resolve once", () => {
    for (const kind of ["review-post", "notice", "approval", "thread-settled", "thread-resolve"]) {
      assert.equal(of(kind), null, kind);
      assert.ok(!WRITE_EFFECTS.includes(kind), kind);
    }
  });
});
