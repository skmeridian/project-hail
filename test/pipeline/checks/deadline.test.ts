import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  deadlineAfterRerun,
  deadlineFor,
  expiredDeadlines,
  isPastDeadline,
} from "../../../src/pipeline/checks/index.js";
import { HEAD, OTHER_HEAD } from "./fixtures.js";

const T0 = new Date("2026-03-01T10:00:00Z");
const cfg = { deadlineMs: 30 * 60_000 };
const at = (minutes: number): Date => new Date(T0.getTime() + minutes * 60_000);

describe("deadlineFor", () => {
  it("starts a deadline for a head that has none", () => {
    assert.deepEqual(deadlineFor(null, HEAD, T0, cfg), { head: HEAD, at: at(30) });
  });

  it("does not move the deadline when the same head is evaluated again", () => {
    const first = deadlineFor(null, HEAD, T0, cfg);
    assert.equal(deadlineFor(first, HEAD, at(29), cfg), first);
    assert.equal(deadlineFor(first, HEAD, at(500), cfg), first);
  });

  it("starts over for a new head", () => {
    const first = deadlineFor(null, HEAD, T0, cfg);
    assert.deepEqual(deadlineFor(first, OTHER_HEAD, at(10), cfg), { head: OTHER_HEAD, at: at(40) });
  });

  it("treats a negative duration as zero", () => {
    assert.deepEqual(deadlineFor(null, HEAD, T0, { deadlineMs: -1 }), { head: HEAD, at: T0 });
  });
});

describe("deadlineAfterRerun", () => {
  it("gives the re-run a full waiting period", () => {
    const first = deadlineFor(null, HEAD, T0, cfg);
    assert.deepEqual(deadlineAfterRerun(first, at(20), cfg), { head: HEAD, at: at(50) });
  });

  it("never moves a deadline earlier", () => {
    const far = { head: HEAD, at: at(600) };
    assert.equal(deadlineAfterRerun(far, at(20), cfg), far);
  });
});

describe("isPastDeadline and expiredDeadlines", () => {
  it("is past exactly at the deadline, not before", () => {
    const d = { head: HEAD, at: at(30) };
    assert.equal(isPastDeadline(d, new Date(at(30).getTime() - 1)), false);
    assert.equal(isPastDeadline(d, at(30)), true);
    assert.equal(isPastDeadline(d, at(31)), true);
  });

  it("counts an invalid date as past", () => {
    assert.equal(isPastDeadline({ head: HEAD, at: new Date(Number.NaN) }, T0), true);
  });

  it("lists the expired waits oldest first and is repeatable", () => {
    const waits = [
      { threadKey: "octo-org/widgets#3", deadline: { head: HEAD, at: at(20) } },
      { threadKey: "octo-org/widgets#1", deadline: { head: HEAD, at: at(60) } },
      { threadKey: "octo-org/widgets#2", deadline: { head: HEAD, at: at(10) } },
    ];
    const expired = expiredDeadlines(waits, at(30));
    assert.deepEqual(
      expired.map((w) => w.threadKey),
      ["octo-org/widgets#2", "octo-org/widgets#3"],
    );
    assert.deepEqual(expiredDeadlines(waits, at(30)), expired);
    assert.equal(waits[0]?.threadKey, "octo-org/widgets#3", "the input is not reordered");
    assert.deepEqual(expiredDeadlines(waits, T0), []);
  });
});
