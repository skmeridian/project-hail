import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type {
  ChecksVerdictKind,
  RawCheck,
  Readable,
  RequiredSet,
} from "../../../src/pipeline/checks/index.js";
import { checksVerdict } from "../../../src/pipeline/checks/index.js";
import { CI, CONFIG, done, HEAD, ok, OTHER_HEAD, UNREADABLE } from "./fixtures.js";

function req(...names: string[]): Readable<RequiredSet> {
  return ok({ entries: names.map((name) => ({ name, sourceId: CI })) });
}

const RUNNING: RawCheck = { name: "test", status: "in_progress", headSha: HEAD, sourceId: CI };
const QUEUED: RawCheck = { name: "test", status: "queued", headSha: HEAD, sourceId: CI };

describe("checksVerdict", () => {
  const cases: readonly (readonly [
    title: string,
    runs: readonly RawCheck[],
    required: readonly string[],
    verdict: ChecksVerdictKind,
    reason: string,
  ])[] = [
    [
      "all required passed",
      [done("build", "success"), done("test", "success")],
      ["build", "test"],
      "green",
      "checks-green",
    ],
    [
      "an unrequired failure does not decide",
      [done("build", "success"), done("extra", "failure")],
      ["build"],
      "green",
      "checks-green",
    ],
    [
      "skipped and neutral pass by default",
      [done("build", "skipped"), done("test", "neutral")],
      ["build", "test"],
      "green",
      "checks-green",
    ],
    [
      "a failure is red",
      [done("build", "failure"), done("test", "success")],
      ["build", "test"],
      "red",
      "checks-failed",
    ],
    ["cancelled is red", [done("build", "cancelled")], ["build"], "red", "checks-failed"],
    ["timed out is red", [done("build", "timed_out")], ["build"], "red", "checks-failed"],
    [
      "action required is red",
      [done("build", "action_required")],
      ["build"],
      "red",
      "checks-failed",
    ],
    ["an unknown conclusion is red", [done("build", "unknown")], ["build"], "red", "checks-failed"],
    [
      "completed without a conclusion is red",
      [{ name: "build", status: "completed", headSha: HEAD, sourceId: CI }],
      ["build"],
      "red",
      "checks-failed",
    ],
    [
      "running is pending",
      [done("build", "success"), RUNNING],
      ["build", "test"],
      "pending",
      "checks-pending",
    ],
    ["queued is pending", [QUEUED], ["test"], "pending", "checks-pending"],
    [
      "a required check that never reported is missing",
      [done("build", "success")],
      ["build", "test"],
      "missing",
      "checks-missing",
    ],
    ["nothing reported at all is missing", [], ["build"], "missing", "checks-missing"],
    [
      "a result for another commit is missing, not green",
      [{ ...done("build", "success"), headSha: OTHER_HEAD }],
      ["build"],
      "missing",
      "checks-missing",
    ],
    [
      "red wins over pending and missing",
      [done("build", "failure"), RUNNING],
      ["build", "test", "lint"],
      "red",
      "checks-failed",
    ],
    ["pending wins over missing", [RUNNING], ["test", "lint"], "pending", "checks-pending"],
    [
      "no required checks is not green",
      [done("build", "success")],
      [],
      "missing",
      "no-checks-configured",
    ],
    ["no checks at all is not green", [], [], "missing", "no-checks-configured"],
    [
      "a re-run in progress hides the earlier success",
      [done("test", "success"), RUNNING],
      ["test"],
      "pending",
      "checks-pending",
    ],
  ];
  for (const [title, runs, required, verdict, reason] of cases) {
    it(title, () => {
      const result = checksVerdict(ok(runs), req(...required), HEAD, CONFIG);
      assert.equal(result.verdict, verdict);
      assert.equal(result.reason, reason);
      assert.equal(result.head, HEAD);
    });
  }

  it("is unreadable when the checks could not be read", () => {
    const result = checksVerdict(UNREADABLE, req("build"), HEAD, CONFIG);
    assert.equal(result.verdict, "unreadable");
    assert.equal(result.reason, "checks-unreadable");
  });

  it("is unreadable when the required set could not be read, even if everything reported passed", () => {
    const result = checksVerdict(ok([done("build", "success")]), UNREADABLE, HEAD, CONFIG);
    assert.equal(result.verdict, "unreadable");
    assert.equal(result.reason, "required-unreadable");
  });

  it("is unreadable without a head, even when no checks are allowed", () => {
    const result = checksVerdict(ok([]), req(), "", { ...CONFIG, allowNoChecks: true });
    assert.equal(result.verdict, "unreadable");
    assert.equal(result.reason, "head-unknown");
  });

  it("no required checks is green only when configuration allows it", () => {
    const result = checksVerdict(ok([]), req(), HEAD, { ...CONFIG, allowNoChecks: true });
    assert.equal(result.verdict, "green");
    assert.equal(result.reason, "no-checks-allowed");
  });

  it("allowNoChecks does not excuse a required check that is missing", () => {
    const result = checksVerdict(ok([]), req("build"), HEAD, { ...CONFIG, allowNoChecks: true });
    assert.equal(result.verdict, "missing");
  });

  it("skipped and neutral are red when configuration does not accept them", () => {
    const strict = { ...CONFIG, skippedPasses: false, neutralPasses: false };
    assert.equal(checksVerdict(ok([done("b", "skipped")]), req("b"), HEAD, strict).verdict, "red");
    assert.equal(checksVerdict(ok([done("b", "neutral")]), req("b"), HEAD, strict).verdict, "red");
  });

  it("lists the deciding checks by bucket, sorted by name", () => {
    const result = checksVerdict(
      ok([done("zeta", "failure"), done("alpha", "failure"), RUNNING, done("build", "success")]),
      req("zeta", "alpha", "test", "build", "never", "never"),
      HEAD,
      CONFIG,
    );
    assert.deepEqual(
      result.checks.map((c) => c.name),
      ["alpha", "build", "never", "test", "zeta"],
    );
    assert.deepEqual(
      result.failing.map((c) => c.name),
      ["alpha", "zeta"],
    );
    assert.deepEqual(
      result.waiting.map((c) => c.name),
      ["test"],
    );
    assert.deepEqual(
      result.absent.map((c) => [c.name, c.state]),
      [["never", "missing"]],
    );
  });

  describe("source binding", () => {
    const real = { ...done("build", "failure"), sourceId: "ci" };
    const spoof = { ...done("build", "success"), sourceId: "other-app" };
    const bound = ok({ entries: [{ name: "build", sourceId: "ci" }] });

    it("a result from another source does not satisfy a bound requirement", () => {
      const result = checksVerdict(ok([spoof]), bound, HEAD, CONFIG);
      assert.equal(result.verdict, "missing");
      assert.deepEqual(result.absent, [{ name: "build", state: "missing", sourceId: "ci" }]);
    });

    it("a result from another source cannot hide the bound source's failure", () => {
      assert.equal(checksVerdict(ok([real, spoof]), bound, HEAD, CONFIG).verdict, "red");
      assert.equal(checksVerdict(ok([spoof, real]), bound, HEAD, CONFIG).verdict, "red");
    });

    it("the bound source's success is green whatever others report", () => {
      const good = { ...done("build", "success"), sourceId: "ci" };
      const noise = { ...done("build", "failure"), sourceId: "other-app" };
      assert.equal(checksVerdict(ok([good, noise]), bound, HEAD, CONFIG).verdict, "green");
    });

    it("a requirement that names no producer is never satisfied, by anyone", () => {
      const unbound = ok({ entries: [{ name: "build" }] });
      const good = { ...done("build", "success"), sourceId: "ci" };
      const anonymous: RawCheck = {
        name: "build",
        status: "completed",
        conclusion: "success",
        headSha: HEAD,
      };
      for (const runs of [[good], [spoof], [anonymous], [good, spoof, anonymous]]) {
        const result = checksVerdict(ok(runs), unbound, HEAD, CONFIG);
        assert.equal(result.verdict, "missing");
        assert.equal(result.reason, "required-unbound");
        assert.deepEqual(result.absent, [{ name: "build", state: "missing", detail: "unbound" }]);
      }
      // It does not hide behind "pending" either: waiting cannot fix it.
      const mixed = ok({ entries: [{ name: "build" }, { name: "test", sourceId: CI }] });
      assert.equal(checksVerdict(ok([QUEUED]), mixed, HEAD, CONFIG).reason, "required-unbound");
      // A known failure is still reported first.
      const red = checksVerdict(ok([done("test", "failure")]), mixed, HEAD, CONFIG);
      assert.equal(red.verdict, "red");
    });

    it("a result with no producer id satisfies nothing and collapses nothing", () => {
      const anonymous = (conclusion: "success" | "failure"): RawCheck => ({
        name: "build",
        status: "completed",
        conclusion,
        headSha: HEAD,
        completedAt: conclusion === "success" ? "2026-01-02T05:00:00Z" : "2026-01-02T04:00:00Z",
      });
      assert.equal(
        checksVerdict(ok([anonymous("success")]), bound, HEAD, CONFIG).verdict,
        "missing",
      );
      // Two source-less results under one name are two results, not "the latest of one".
      const both = checksVerdict(
        ok([anonymous("failure"), anonymous("success")]),
        bound,
        HEAD,
        CONFIG,
      );
      assert.equal(both.verdict, "missing");
    });

    it("a result that names no commit does not satisfy the head", () => {
      const commitless: RawCheck = {
        name: "build",
        status: "completed",
        conclusion: "success",
        sourceId: "ci",
      };
      const result = checksVerdict(ok([commitless]), bound, HEAD, CONFIG);
      assert.equal(result.verdict, "missing");
      assert.equal(result.absent[0]?.detail, "no-commit");
      // And it never hides the failure that is for the head.
      assert.equal(checksVerdict(ok([real, commitless]), bound, HEAD, CONFIG).verdict, "red");
    });

    it("marks a rate-limited or transient unreadable input as transient, a lasting one not", () => {
      const transient = { ok: false, why: "transient" } as const;
      const limited = { ok: false, why: "rate-limited" } as const;
      assert.equal(checksVerdict(transient, bound, HEAD, CONFIG).transient, true);
      assert.equal(checksVerdict(ok([]), limited, HEAD, CONFIG).transient, true);
      const lasting = checksVerdict(UNREADABLE, bound, HEAD, CONFIG);
      assert.equal(lasting.verdict, "unreadable");
      assert.equal(lasting.transient, undefined);
    });
  });

  it("an older attempt's success does not survive a newer attempt's failure at the same commit", () => {
    const first = {
      ...done("build", "success"),
      runAttempt: 1,
      completedAt: "2026-01-02T05:00:00Z",
    };
    const second = {
      ...done("build", "failure"),
      runAttempt: 2,
      completedAt: "2026-01-02T04:00:00Z",
    };
    assert.equal(checksVerdict(ok([first, second]), req("build"), HEAD, CONFIG).verdict, "red");
    assert.equal(checksVerdict(ok([second, first]), req("build"), HEAD, CONFIG).verdict, "red");
  });

  it("never reports green while any required check is not passed", () => {
    const states: readonly RawCheck[] = [
      { name: "x", status: "queued", headSha: HEAD, sourceId: CI },
      { name: "x", status: "in_progress", headSha: HEAD, sourceId: CI },
      done("x", "failure"),
      done("x", "cancelled"),
      done("x", "timed_out"),
      done("x", "action_required"),
      done("x", "unknown"),
      { name: "x", status: "completed" },
      { ...done("x", "success"), headSha: OTHER_HEAD },
    ];
    for (const bad of states) {
      const result = checksVerdict(ok([done("build", "success"), bad]), req("build", "x"), HEAD, {
        ...CONFIG,
        allowNoChecks: true,
      });
      assert.notEqual(result.verdict, "green", JSON.stringify(bad));
    }
  });
});
