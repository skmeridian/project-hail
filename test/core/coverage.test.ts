import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { assertCoverage } from "../../src/core/coverage.js";
import type { CoverageInput } from "../../src/core/coverage.js";

const now = new Date("2026-03-01T12:00:00.000Z");
const later = new Date(now.getTime() + 60_000);
const thread = { threadKey: "octo-org/widgets#1", head: "aaa111" };
const empty: CoverageInput = { threads: [thread], jobs: [], waits: [], notices: [], now };

function only(input: CoverageInput) {
  const report = assertCoverage(input);
  const first = report.threads[0];
  assert.ok(first !== undefined);
  return { report, first };
}

describe("assertCoverage", () => {
  it("reports an opted-in thread with nothing behind it and asks for a job", () => {
    const { report, first } = only(empty);
    assert.equal(first.state, "uncovered");
    assert.deepEqual(first.repairs, [{ action: "enqueue", ...thread }]);
    assert.equal(report.ok, false);
  });

  it("accepts a queued or claimed job, and ignores finished ones", () => {
    for (const state of ["queued", "claimed"] as const) {
      const { report, first } = only({ ...empty, jobs: [{ threadKey: thread.threadKey, state }] });
      assert.equal(first.state, "job");
      assert.equal(report.ok, true);
    }
    const done = only({ ...empty, jobs: [{ threadKey: thread.threadKey, state: "done" }] });
    assert.equal(done.first.state, "uncovered");
  });

  it("accepts a wait at the current head with a future expiry", () => {
    const { report, first } = only({
      ...empty,
      waits: [{ ...thread, reason: "checks-pending", expiresAt: later }],
    });
    assert.equal(first.state, "wait");
    assert.equal(report.ok, true);
  });

  it("does not accept a wait with no expiry and asks for one instead of a job", () => {
    const { first } = only({
      ...empty,
      waits: [{ ...thread, reason: "checks-pending", expiresAt: null }],
    });
    assert.equal(first.state, "uncovered");
    assert.deepEqual(first.repairs, [
      { action: "set-wait-expiry", ...thread, reason: "checks-pending" },
    ]);
  });

  it("takes expired waits and waits decided on an old head", () => {
    const { first } = only({
      ...empty,
      waits: [
        { ...thread, reason: "checks-pending", expiresAt: now },
        { threadKey: thread.threadKey, head: "old000", reason: "human", expiresAt: later },
      ],
    });
    assert.equal(first.state, "uncovered");
    assert.deepEqual(
      first.repairs.map((repair) => (repair.action === "take-wait" ? repair.why : repair.action)),
      ["expired", "stale-head", "enqueue"],
    );
  });

  it("accepts a terminal notice only at the current head", () => {
    const at = (head: string, terminal: boolean) =>
      only({ ...empty, notices: [{ threadKey: thread.threadKey, head, terminal }] }).first.state;
    assert.equal(at("aaa111", true), "notice");
    assert.equal(at("aaa111", false), "uncovered");
    assert.equal(at("old000", true), "uncovered");
  });

  it("counts a finish at the current head only, after everything else that carries the thread", () => {
    const finished = [thread];
    assert.deepEqual(only({ ...empty, finished }).first, {
      ...thread,
      state: "finished",
      repairs: [],
    });
    assert.ok(only({ ...empty, finished }).report.ok, "a sweep has nothing to repair");
    const old = [{ ...thread, head: "old000" }];
    assert.equal(only({ ...empty, finished: old }).first.state, "uncovered");
    const notices = [{ ...thread, terminal: true }];
    assert.equal(only({ ...empty, finished, notices }).first.state, "notice");
  });

  it("gives each thread exactly one state and ignores rows of other threads", () => {
    const other = { threadKey: "octo-org/widgets#2", head: "bbb222" };
    const report = assertCoverage({
      threads: [thread, other],
      jobs: [{ threadKey: thread.threadKey, state: "queued" }],
      waits: [{ ...thread, reason: "checks-pending", expiresAt: later }],
      notices: [{ ...thread, terminal: true }],
      now,
    });
    assert.deepEqual(
      report.threads.map((entry) => entry.state),
      ["job", "uncovered"],
    );
  });
});
