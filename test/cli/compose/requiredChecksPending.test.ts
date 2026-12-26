import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { requiredChecksOf } from "../../../src/cli/compose/requiredChecks.js";
import { againstLine } from "../../../src/cli/shadowWords.js";
import { checksInputOf } from "../../../src/cli/compose/gateStep.js";
import type { CheckRun, OtherWorkflow } from "../../../src/forge/types.js";
import { checksGreen } from "../../../src/pipeline/gate/predicates.js";
import { widgets, minimal } from "../../config/fixtures.js";
import type { Raw } from "../../config/fixtures.js";
import { pull } from "../../pipeline/consent/support.js";

const HEAD = "a".repeat(40);
const CI = "app:4242";
const run = (name: string, patch: Partial<CheckRun> = {}): CheckRun => ({
  ...{ name, status: "completed", headSha: HEAD, sourceId: CI },
  ...(patch.status === undefined ? { conclusion: "success" } : {}),
  ...patch,
});
const running: Partial<CheckRun> = { status: "in_progress" };

function verdictOf(checks: Raw, runs: readonly CheckRun[]) {
  const repo = widgets(minimal({ repos: { "octo-org/widgets": { checks } } }));
  return requiredChecksOf(repo, HEAD, { ok: true, value: runs });
}
const named = (...names: string[]): Raw => ({
  required: names.map((name) => ({ name, source: CI })),
});

/** What the real gate predicate makes of a verdict: `pass`, or the reason, text and kind of stop. */
function gate(checks: ReturnType<typeof verdictOf | typeof checksInputOf>): unknown {
  const snapshot = { pr: { ok: true, value: { headSha: HEAD } } } as never;
  const context = { inputs: { checks }, config: { fixOnRedChecks: true } } as never;
  const result = checksGreen.check(snapshot, context);
  if (result === "pass" || !("reason" in result)) return result;
  return [result.reason, result.message, result.stop];
}
const WAITS = ["checks-pending", "A required check has not reported yet.", "park"];

describe("a configured check that has not reported", () => {
  it("is waited for when the forge requires nothing and no checks are allowed", () => {
    for (const allow of [true, false]) {
      const checks = { ...named("build"), allow_no_checks: allow };
      for (const runs of [
        [],
        [run("lint")],
        [run("lint", { required: false })],
        [run("build", { headSha: "b".repeat(40) })],
        [run("build", { sourceId: "app:1" })],
      ]) {
        const result = verdictOf(checks, runs);
        assert.equal(result.verdict, "pending");
        assert.deepEqual(result.absent, []);
        assert.deepEqual(
          result.waiting.map((check) => check.name),
          ["build"],
        );
        assert.deepEqual(gate(result), WAITS);
      }
      const started = verdictOf(checks, [run("build", running)]);
      assert.deepEqual(gate(started), [
        "checks-pending",
        "Required checks are still running.",
        "park",
      ]);
      assert.equal(gate(verdictOf(checks, [run("build")])), "pass");
    }
  });

  it("is waited for when it is a pattern that matches nothing yet", () => {
    const checks = { ...named("e2e-*"), allow_no_checks: true };
    assert.deepEqual(gate(verdictOf(checks, [run("build")])), WAITS);
    assert.equal(gate(verdictOf(checks, [run("e2e-one")])), "pass");
  });

  it("does not hide a failure, and is not green because the others are", () => {
    const checks = named("build", "test");
    assert.equal(verdictOf(checks, [run("build")]).verdict, "pending");
    const red = verdictOf(checks, [run("build", { conclusion: "failure" })]);
    assert.equal(red.verdict, "red");
    assert.deepEqual([red.failing.length, red.waiting.length, red.absent.length], [1, 1, 0]);
  });

  it("stays missing when it names no producer, because waiting cannot help", () => {
    const result = verdictOf({ required: ["build"], allow_no_checks: true }, []);
    assert.deepEqual([result.verdict, result.reason], ["missing", "required-unbound"]);
  });

  it("allow_no_checks passes only a repository that names no check", () => {
    assert.equal(verdictOf({ allow_no_checks: true }, []).verdict, "green");
    assert.equal(verdictOf({}, []).verdict, "missing");
  });
});

describe("checks the forge requires and checks the configuration names", () => {
  const audit = (patch: Partial<CheckRun> = {}) => run("audit", { required: true, ...patch });

  it("both count, whichever of them is late, running or red", () => {
    const checks = { ...named("build"), allow_no_checks: true };
    const cases: readonly (readonly [string, readonly CheckRun[], string])[] = [
      ["both pass", [audit(), run("build", { required: false })], "green"],
      ["the named one has not reported", [audit()], "pending"],
      ["the named one runs", [audit(), run("build", running)], "pending"],
      ["the forge's one runs", [audit(running), run("build")], "pending"],
      ["the named one fails", [audit(), run("build", { conclusion: "failure" })], "red"],
      ["the forge's one fails", [audit({ conclusion: "failure" }), run("build")], "red"],
      ["the forge's one fails, the other is late", [audit({ conclusion: "failure" })], "red"],
    ];
    for (const [name, runs, expected] of cases) {
      assert.equal(verdictOf(checks, runs).verdict, expected, name);
    }
  });
});

describe("a result that ran with another version of the workflow file", () => {
  const PATH = ".github/workflows/ci.yml";
  const source = `${CI}:workflow:${PATH}`;
  /** GitHub shows such a result without a source. */
  const other = (more: Partial<OtherWorkflow> = {}, patch: Partial<CheckRun> = {}): CheckRun => {
    const { sourceId, ...rest } = run("build", patch);
    assert.equal(sourceId, CI, "taken away here");
    const otherWorkflow = { withheldSourceId: source, path: PATH, branch: "main", ...more };
    return { ...rest, otherWorkflow };
  };
  const checks: Raw = { required: [{ name: "build", source }], allow_no_checks: true };
  /** The gate's answer through the composed facts, for a pull request into `baseBranch`. */
  function decide(runs: readonly CheckRun[], over: Raw = checks, baseBranch = "main") {
    const repo = widgets(minimal({ repos: { "octo-org/widgets": { checks: over } } }));
    const facts = checksInputOf(repo, pull({ headSha: HEAD, baseBranch }), {
      ...{ ok: true, value: runs },
    });
    const [reason, message, stop] = gate(facts) as [string, string, string];
    return { reason, message, stop };
  }

  it("refuses at once and says what helps, for each way in which the file can differ", () => {
    for (const [more, baseBranch, reason, says] of [
      [{ changedBy: "branch" }, "main", "outdated", /merge the base into it/u],
      [{ changedBy: "head" }, "main", "changed", /pull request itself changes that file/u],
      [{ changedBy: "head" }, "feature/one", "changed", /A person has to look/u],
      // Bringing in the base helps only where the base is the branch that moved on.
      [{ changedBy: "branch" }, "feature/one", "differs", /Compare the file/u],
      // A listed base is compared with itself.
      [{ changedBy: "branch", branch: "release/1" }, "release/1", "outdated", /merge the base/u],
      [{}, "main", "differs", /Compare the file/u],
    ] as const) {
      const found = decide([other(more)], checks, baseBranch);
      assert.deepEqual([found.reason, found.stop], [`checks-workflow-${reason}`, "refuse"]);
      assert.match(found.message, says);
      const [which, name] =
        baseBranch === "feature/one" ? ["default", "main"] : ["base", baseBranch];
      const compared = `than the ${which} branch (\`${name}\`) has now: \`.github`;
      assert.ok(found.message.includes(compared), found.message);
      assert.equal(/running|not reported/u.test(found.message), false);
      const line = againstLine({ condition: "checks-green", reason: found.reason });
      assert.match(
        line,
        /the branch holds another version of a required check's workflow file than the branch Hail compares it with/iu,
      );
    }
  });

  it("is not waited for, whatever it says and whatever else is still running", () => {
    const outdated = { changedBy: "branch" } as const;
    const both: Raw = {
      ...checks,
      required: [
        { name: "build", source },
        { name: "test", source: CI },
      ],
    };
    for (const runs of [
      [other(outdated, { conclusion: "failure" })],
      [other(outdated, running)],
      [other(outdated), run("test", running)],
      [other(outdated)],
    ]) {
      assert.equal(decide(runs, both).reason, "checks-workflow-outdated");
    }
    const red = decide([other(outdated), run("test", { conclusion: "failure" })], both);
    assert.equal(red.reason, "checks-red", "a failure that counts comes first");
  });

  it("is seen through a pattern", () => {
    const over = { required: [{ name: "bui*", source }], allow_no_checks: true };
    const { reason } = decide([other({ changedBy: "branch" })], over);
    assert.equal(reason, "checks-workflow-outdated");
  });

  it("keeps the wait for a check that has really not reported, and one that runs", () => {
    const late = decide([run("lint")]);
    assert.deepEqual([late.reason, late.message, late.stop], WAITS);
    // Another producer under the same name explains nothing about the required one.
    const foreign = decide([other({ withheldSourceId: `${CI}:workflow:other.yml` })]);
    assert.deepEqual([foreign.reason, foreign.message, foreign.stop], WAITS);
    const stale = decide([other({}, { headSha: "b".repeat(40) })]);
    assert.equal(stale.reason, "checks-pending");
    const started = decide([run("build", { ...running, sourceId: source })]);
    assert.equal(started.reason, "checks-pending");
  });

  it("wins over a passing or running job of the same name in another workflow", () => {
    // The host asks for the name, from the app that runs every workflow.
    const host = {
      ...{ ok: true as const, value: { checks: [{ name: "build", sourceId: CI }], unread: null } },
    };
    const repo = widgets(minimal({ repos: { "octo-org/widgets": { checks: {} } } }));
    const judge = (...runs: CheckRun[]) => {
      const { verdict, reason } = requiredChecksOf(repo, HEAD, { ok: true, value: runs }, host);
      return [verdict, reason];
    };
    const twin = (patch: Partial<CheckRun> = {}) =>
      run("build", { sourceId: `${CI}:workflow:.github/workflows/twin.yml`, ...patch });
    assert.deepEqual(judge(twin()), ["green", "checks-green"], "alone it answers the rule");
    for (const runs of [
      [other(), twin()],
      [twin(), other()],
      [other(), twin(running)],
      [other({}, running), twin()],
    ]) {
      assert.deepEqual(judge(...runs), ["missing", "checks-other-workflow"]);
    }
    const failed = judge(other(), twin({ conclusion: "failure" }));
    assert.deepEqual(failed, ["red", "checks-failed"], "a failure that counts comes first");
    const old = other({}, { headSha: "b".repeat(40) });
    assert.deepEqual(judge(old, twin()), ["green", "checks-green"], "not for this commit");
  });
});
