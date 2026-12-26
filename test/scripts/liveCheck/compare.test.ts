import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { STEPS, compare, formatTable, runSteps } from "../../../scripts/live-check/compare.js";
import type { Answer } from "../../../scripts/live-check/compare.js";
import { fakeRun } from "../../../scripts/live-check/fakeRun.js";
import { describeAuthors } from "../../../scripts/live-check/mergeSteps.js";
import { NOT_TRIED } from "../../../scripts/live-check/steps.js";
import type { Step } from "../../../scripts/live-check/steps.js";
import { HostError } from "../../../src/forge/types.js";
import { FORGE_METHOD_ACCESS } from "../../../src/forge/writeOps.js";

const writes = Object.entries(FORGE_METHOD_ACCESS).flatMap(([service, methods]) =>
  Object.entries(methods)
    .filter(([, access]) => access === "write")
    .map(([method]) => `${service}.${method}`),
);

describe("live check: the steps", () => {
  it("try every write of the contract, or the list says why not", () => {
    const tried = new Set<string>(STEPS.map(({ op }) => op).filter((op) => op !== "set-up"));
    assert.deepEqual([...tried, ...Object.keys(NOT_TRIED)].sort(), [...writes].sort());
  });

  it("end on the fake as expected, but for the three differences that are known", async () => {
    const context = fakeRun();
    const answers = await runSteps(STEPS, context);
    const other = STEPS.flatMap(({ what, expected }, index) =>
      answers[index]?.result === expected ? [] : [`${what}: ${answers[index]?.result ?? "-"}`],
    );
    // The fake lets an account approve its own pull request, and does not take
    // a branch that is already gone for a deleted one, as the contract says. It
    // refuses a merge that conflicts, but not with the kind the adapter gives.
    assert.deepEqual(other, [
      "approve its own pull request: ok",
      "delete it again: not_found",
      "merge a pull request that conflicts: not_mergeable",
    ]);
    assert.ok(!answers.some(({ after }) => after.includes("NOT ")), JSON.stringify(answers));
    const called = new Set(context.fake.writes().map(({ op }) => op));
    for (const { op } of STEPS) assert.ok(op === "set-up" || called.has(op), op);
  });

  it("write only under the names of the tool", async () => {
    const context = fakeRun();
    await runSteps(STEPS, context);
    assert.ok(context.pr);
    const pr = context.fake.peekPr(context.pr);
    assert.match(pr.title, /^Live check:/u);
    assert.match(
      `${pr.headBranch} ${pr.baseBranch}`,
      /^live-check\/fake\/head live-check\/fake\/base$/u,
    );
  });
});

describe("live check: who wrote the commits the code host made", () => {
  it("is said in fixed words, never with an id", async () => {
    const context = fakeRun();
    await runSteps(STEPS, context);
    assert.deepEqual([...context.hostCommits.keys()], ["update", "merge"]);
    const said = async (authorOf: () => Promise<string | null>) =>
      (await describeAuthors({ ...context, bench: { ...context.bench, authorOf } }))[1];
    const prefix = "Author of the merge commit: ";
    assert.equal(await said(() => Promise.resolve("9001")), `${prefix}the App's own account`);
    assert.equal(await said(() => Promise.resolve("19864447")), `${prefix}GitHub's own account`);
    assert.equal(await said(() => Promise.resolve("7")), `${prefix}another account`);
    assert.equal(await said(() => Promise.resolve(null)), `${prefix}no account`);
    const fails = () => Promise.reject(new Error("words of the code host"));
    assert.equal(await said(fails), `${prefix}could not be read`);
  });
});

describe("live check: running and comparing", () => {
  const step = (what: string, run: Step["run"], expected = "ok"): Step => ({
    ...{ op: "prs.merge", what, expected, run },
  });
  const fails = (error: Error) => (): Promise<string> => Promise.reject(error);

  it("goes on after a failure, and repeats no text of an error", async () => {
    const answers = await runSteps(
      [
        step("a", fails(new HostError("forbidden", "words of the code host"))),
        step("b", fails(new TypeError("words of the code host"))),
        step("c", () => Promise.resolve("seen")),
      ],
      fakeRun(),
    );
    assert.deepEqual(answers, [
      { result: "forbidden", after: "" },
      { result: "TypeError", after: "" },
      { result: "ok", after: "seen" },
    ]);
  });

  it("does not try what an earlier step did not prepare", async () => {
    const answers = await runSteps(STEPS.slice(1), fakeRun());
    assert.equal(answers[0]?.result, "not tried", "no branches, so no pull request");
    assert.equal(answers[1]?.result, "not tried");
  });

  it("tries nothing more once it was stopped", async () => {
    let stopped = false;
    const first = step("a", () => {
      stopped = true;
      return Promise.resolve("");
    });
    const never = step("b", () => assert.fail("it ran"));
    const answers = await runSteps([first, never], fakeRun(), () => stopped);
    assert.deepEqual(
      answers.map(({ result }) => result),
      ["ok", "not tried"],
    );
  });

  it("judges the code host first, and the fake only against a right answer", () => {
    const answer = (result: string, after = ""): Answer => ({ result, after });
    const none = (): Promise<string> => Promise.resolve("");
    const steps = [
      ...[step("same", none), step("another kind", none, "conflict"), step("fake", none)],
      ...[step("wrong read", none), step("not run", none)],
    ];
    const rows = compare(
      steps,
      [answer("ok", "x"), answer("not_mergeable"), answer("ok", "x"), answer("ok", "NOT x")],
      [answer("ok", "x"), answer("conflict"), answer("ok", "y"), answer("ok", "NOT x")],
    );
    assert.deepEqual(
      rows.map(({ verdict }) => verdict),
      ["as expected", "UNEXPECTED", "FAKE DIFFERS", "UNEXPECTED", "not tried"],
    );
    const table = formatTable(rows).split("\n");
    assert.equal(table[2], "| prs.merge: same | ok: x | ok: x | as expected |");
    assert.equal(table.length, 2 + rows.length + Object.keys(NOT_TRIED).length);
  });
});
