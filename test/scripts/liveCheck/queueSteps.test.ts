import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { compare, runSteps } from "../../../scripts/live-check/compare.js";
import { fakeRun } from "../../../scripts/live-check/fakeRun.js";
import type { GitSide } from "../../../scripts/live-check/gitSide.js";
import { QUEUE_STEPS } from "../../../scripts/live-check/queueSteps.js";
import type { RunContext } from "../../../scripts/live-check/steps.js";
import type { PushOutcome } from "../../../src/workspace/types.js";

const answering = (outcome: PushOutcome): GitSide => ({ push: () => Promise.resolve(outcome) });
const HELD = answering({ kind: "remote-refused", because: "merge-queue" });

/** Runs the steps on a fake that stands for the code host, and compares it with another. */
async function run(context: RunContext) {
  const real = await runSteps(QUEUE_STEPS, context);
  return compare(QUEUE_STEPS, real, await runSteps(QUEUE_STEPS, fakeRun()));
}

describe("live check: the steps on the merge queue", () => {
  it("put a pull request in, push to it, and take it out", async () => {
    const context = { ...fakeRun(), git: HELD };
    const rows = await run(context);
    assert.deepEqual(
      rows.map(({ real, verdict }) => `${verdict}: ${real}`),
      [
        "as expected: ok: without a conflict",
        "as expected: head_moved",
        "as expected: ok: in the queue, by Hail's account",
        "as expected: ok: in the queue, by Hail's account",
        "as expected: ok: remote-refused (merge-queue), known as the queue's refusal, branch as before, in the queue, by Hail's account",
        "as expected: ok: out of the queue",
        "as expected: ok: out of the queue",
      ],
    );
    assert.deepEqual(context.notes, ["Reason read for the removal: none"]);
    assert.ok(context.queued);
    assert.equal(context.fake.peekPr(context.queued.pr).baseBranch, "live-check-rules");
  });

  it("reports its check for the pull request's own commit alone", async () => {
    const context = fakeRun();
    const checked: string[] = [];
    const passCheck = (commit: string): Promise<void> => {
      checked.push(commit);
      return Promise.resolve();
    };
    await run({ ...context, bench: { ...context.bench, passCheck } });
    const [pr] = await context.host.prs.list(context.repo);
    assert.deepEqual(checked, [pr?.headSha]);
  });

  it("are not tried without the branch a person prepares, and say so", async () => {
    const context = fakeRun();
    const noQueue = { ...context.host.mergeQueue, enabledFor: () => Promise.resolve(false) };
    const host = Object.create(context.host, {
      mergeQueue: { value: noQueue },
    }) as RunContext["host"];
    const rows = await run({ ...context, host, git: HELD });
    assert.deepEqual(new Set(rows.map(({ verdict }) => verdict)), new Set(["not tried"]));
    assert.deepEqual(context.notes, [
      "The queue was not tried: no live-check-rules branch with a merge queue",
    ]);
    assert.deepEqual(context.fake.writes(), []);
  });

  it("show it when the queue lets a push through", async () => {
    const git = answering({ kind: "pushed", head: "a".repeat(40), files: 1 });
    const row = (await run({ ...fakeRun(), git }))[4];
    assert.equal(row?.verdict, "UNEXPECTED");
    assert.match(row.real, /^ok: pushed, NOT known as the queue's refusal/u);
  });
});
