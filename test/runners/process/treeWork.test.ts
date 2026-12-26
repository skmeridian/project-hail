import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { OPEN_CALL_MS, TreeWork } from "../../../src/runners/process/treeWork.js";
import type { ProcessRow } from "../../../src/runners/process/tree.js";

const SECOND = 1_000;
const MINUTE = 60 * SECOND;
const LIMIT = 20 * MINUTE;

const child = (pid: number, cpuMs?: number): ProcessRow => ({
  ...{ pid, ppid: 1, startedAtMs: 0 },
  ...(cpuMs === undefined ? {} : { cpuMs }),
});

describe("the work of an agent's children", () => {
  it("counts a child that uses the processor as a sign of life", () => {
    const work = new TreeWork();
    assert.equal(work.observe([child(7, 100)], 0), false);
    assert.equal(work.observe([child(7, 9_000)], 10 * SECOND), true);
    assert.equal(work.silentSince(0, null, LIMIT), 10 * SECOND);
    assert.equal(work.silentSince(15 * SECOND, null, LIMIT), 15 * SECOND, "later output wins");
  });

  it("adds up short-lived children, and is not misled by an id that is used again", () => {
    const work = new TreeWork();
    assert.equal(work.observe([child(7, 900)], 0), false);
    assert.equal(work.observe([child(8, 900)], 10 * SECOND), false);
    assert.equal(work.observe([child(8, 400)], 20 * SECOND), true, "900 + 900 + 400 ms");
  });

  it("does not count the little that an idle helper burns", () => {
    const work = new TreeWork();
    for (let at = 0, cpu = 0; at <= 60 * MINUTE; at += 10 * SECOND, cpu += 200) {
      assert.equal(work.observe([child(7, cpu)], at), false);
    }
    assert.equal(work.silentSince(0, 5 * MINUTE, LIMIT), 0, "an open call does not help it");
  });

  it("gives an open tool call its own limit only where the system does not say", () => {
    const work = new TreeWork();
    const since = 5 * MINUTE;
    const end = since + OPEN_CALL_MS;
    assert.equal(work.silentSince(0, since, LIMIT) + LIMIT, end, "never looked");
    assert.equal(work.silentSince(0, null, LIMIT), 0, "no open call");
    work.observe([child(7)], 0);
    assert.equal(work.silentSince(0, since, LIMIT) + LIMIT, end, "no processor time given");
    work.observe([], 0);
    assert.equal(work.silentSince(0, since, LIMIT), 0, "nothing runs, and that is known");
    work.observe(null, 0);
    assert.equal(work.silentSince(0, since, LIMIT) + LIMIT, end, "the look failed");
  });
});
