import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { decideCliEnding } from "../../../src/runners/process/cliRun.js";
import type { CliEndingInput } from "../../../src/runners/process/cliRun.js";
import type { FailureVerdict, ProcessExit } from "../../../src/runners/types.js";

const CLEAN: ProcessExit = {
  exitCode: 0,
  durationMs: 1_000,
  timedOut: false,
  idleKilled: false,
  postFinalKilled: false,
  aborted: false,
  stdoutTruncated: false,
};

function decide(
  exit: Partial<ProcessExit>,
  rest: Partial<Omit<CliEndingInput, "exit" | "classify">> = {},
  verdict: FailureVerdict = { class: "usage-exhausted", detail: "window used up" },
) {
  let asked = 0;
  const ending = decideCliEnding({
    exit: { ...CLEAN, ...exit },
    finalMessage: "",
    finalSeen: false,
    finalIsError: false,
    loopReason: undefined,
    ...rest,
    classify: () => {
      asked += 1;
      return verdict;
    },
  });
  return { ending, asked };
}

const ANSWER = { finalMessage: "the answer", finalSeen: true };

describe("decideCliEnding", () => {
  it("is ok only with a final answer and a clean exit", () => {
    const { ending, asked } = decide({}, ANSWER);
    assert.equal(ending.ok, true);
    assert.deepEqual(ending.failure, { class: "none" });
    assert.equal(asked, 0);
  });

  it("never infers success from exit code zero alone", () => {
    const { ending } = decide({}, {}, { class: "none" });
    assert.equal(ending.ok, false);
    assert.equal(ending.failure.class, "failed");
    assert.match(ending.failure.detail ?? "", /without a final answer/u);
  });

  it("completes a run that answered and was then killed for silence", () => {
    for (const exit of [
      { postFinalKilled: true, exitCode: null },
      { idleKilled: true, exitCode: null },
    ]) {
      const { ending, asked } = decide(exit, ANSWER);
      assert.equal(ending.ok, true, JSON.stringify(exit));
      assert.equal(ending.interrupted, undefined);
      assert.equal(asked, 0);
    }
  });

  it("reports a run that reached the wall clock as a timeout, even after a final answer", () => {
    const { ending } = decide({ timedOut: true, exitCode: null }, ANSWER);
    assert.equal(ending.ok, false);
    assert.equal(ending.interrupted, "timeout");
    assert.match(ending.failure.detail ?? "", /wall-clock limit/u);
  });

  it("uses nothing of a run whose process is still there", () => {
    for (const exit of [
      { postFinalKilled: true },
      { idleKilled: true },
      { timedOut: true },
      { aborted: true },
    ]) {
      const { ending, asked } = decide({ ...exit, exitCode: null, killFailed: true }, ANSWER);
      assert.equal(ending.ok, false, JSON.stringify(exit));
      assert.equal(ending.failure.class, "failed");
      assert.equal(ending.interrupted, undefined);
      assert.equal(ending.processLeft, true);
      assert.equal(asked, 0);
    }
  });

  it("fails a killed run without asking the adapter, so a kill cannot open a breaker", () => {
    const cases: [Partial<ProcessExit>, string][] = [
      [{ timedOut: true, exitCode: null }, "timeout"],
      [{ idleKilled: true, exitCode: null }, "idle"],
      [{ aborted: true, exitCode: null }, "aborted"],
    ];
    for (const [exit, interrupted] of cases) {
      const { ending, asked } = decide(exit, { finalMessage: "partial text" });
      assert.equal(ending.ok, false);
      assert.equal(ending.failure.class, "failed", interrupted);
      assert.equal(ending.interrupted, interrupted);
      assert.equal(asked, 0, "the adapter is not asked about a run the host killed");
    }
  });

  it("reports a loop stop as a failed, interrupted run", () => {
    const { ending, asked } = decide(
      { aborted: true, exitCode: null },
      { ...ANSWER, loopReason: "the same tool call was made 12 times in a row" },
    );
    assert.equal(ending.ok, false);
    assert.equal(ending.failure.detail, "the same tool call was made 12 times in a row");
    assert.equal(ending.interrupted, "loop");
    assert.equal(asked, 0);
  });

  it("reports a launch failure as launch, whatever else is true", () => {
    const { ending, asked } = decide({ exitCode: null, launchError: "spawn ENOENT" }, ANSWER);
    assert.deepEqual(ending.failure, { class: "launch", detail: "spawn ENOENT" });
    assert.equal(asked, 0);
  });

  it("asks the adapter about a run that exited by itself, and preserves work on exhaustion", () => {
    const { ending, asked } = decide({ exitCode: 1 });
    assert.equal(asked, 1);
    assert.deepEqual(ending.failure, { class: "usage-exhausted", detail: "window used up" });
    assert.equal(ending.interrupted, "usage-exhausted");

    const auth = decide({ exitCode: 1 }, {}, { class: "auth" });
    assert.equal(auth.ending.failure.class, "auth");
    assert.equal(auth.ending.interrupted, undefined);
  });

  it("asks the adapter after the agent's own final error signal", () => {
    const { ending, asked } = decide(
      { postFinalKilled: true, exitCode: null },
      { finalMessage: "limit reached", finalSeen: true, finalIsError: true },
    );
    assert.equal(asked, 1);
    assert.equal(ending.ok, false);
    assert.equal(ending.failure.class, "usage-exhausted");
  });

  it("turns a non-zero exit with an answer into a plain failure when the adapter has no class", () => {
    const { ending } = decide({ exitCode: 2 }, ANSWER, { class: "none" });
    assert.equal(ending.ok, false);
    assert.deepEqual(ending.failure, { class: "failed", detail: "the agent exited with code 2" });
  });

  it("survives an adapter whose classifier throws", () => {
    const ending = decideCliEnding({
      exit: { ...CLEAN, exitCode: 1 },
      finalMessage: "",
      finalSeen: false,
      finalIsError: false,
      loopReason: undefined,
      classify: () => {
        throw new Error("bad pattern");
      },
    });
    assert.equal(ending.failure.class, "failed");
  });
});
