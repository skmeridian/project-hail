import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { compare, runSteps } from "../../../scripts/live-check/compare.js";
import { fakeRun } from "../../../scripts/live-check/fakeRun.js";
import type { GitSide } from "../../../scripts/live-check/gitSide.js";
import { QUEUE_STEPS } from "../../../scripts/live-check/queueSteps.js";
import { isQueueRef, RULES_CHECK } from "../../../scripts/live-check/safety.js";
import type { RunContext } from "../../../scripts/live-check/steps.js";
import { HostError } from "../../../src/forge/types.js";
import type { RequiredChecks } from "../../../src/forge/types.js";
import type { PushOutcome } from "../../../src/workspace/types.js";

const answering = (outcome: PushOutcome): GitSide => ({ push: () => Promise.resolve(outcome) });
const HELD = answering({ kind: "remote-refused", because: "merge-queue" });

/** One run whose `requiredFor` is replaced. Undefined drops the method. */
function withRequired(
  requiredFor: NonNullable<RunContext["host"]["checks"]>["requiredFor"] | undefined,
): ReturnType<typeof fakeRun> {
  const context = fakeRun();
  const checks = context.host.checks;
  assert.ok(checks);
  const host = Object.create(context.host, {
    checks: { value: { ...checks, requiredFor } },
  }) as RunContext["host"];
  return { ...context, host, git: HELD };
}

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
        "as expected: ok: in the queue, by Hail's account",
        "as expected: ok: one queue commit for this pull request",
        "as expected: ok: in the queue, not merged",
        "as expected: ok: passed for the queue's commit",
        "as expected: ok: merged, rules branch at the queue's commit, out of the queue, not taken out by hand",
      ],
    );
    assert.deepEqual(context.notes, [
      "Reason read for the removal: none",
      "The read of the merged pull request names its merge commit: yes",
      "The queue's last removal says: merged",
    ]);
    assert.ok(context.queued);
    assert.equal(context.fake.peekPr(context.queued.pr).baseBranch, "live-check-rules");
  });

  it("reports its check for the pull request, then for the queue's own commit", async () => {
    const context = fakeRun();
    const checked: string[] = [];
    let queueBranch = "";
    const running = {
      ...context,
      bench: {
        ...context.bench,
        passCheck: async (commit: string) => {
          checked.push(commit);
          if (checked.length === 2) {
            const found = (await context.bench.branches()).filter(({ tip }) => tip === commit);
            assert.equal(found.length, 1);
            queueBranch = found[0]?.name ?? "";
          }
          return context.bench.passCheck(commit);
        },
      },
    };
    await run(running);
    const [head, queue] = checked;
    assert.ok(running.queued);
    assert.equal(checked.length, 2);
    assert.equal(head, running.queued.head);
    assert.equal(context.fake.peekPr(running.queued.pr).headSha, head);
    assert.notEqual(queue, head);
    assert.equal(isQueueRef(queueBranch), true);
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

  it("are not tried when the required check cannot be read, and say so", async () => {
    const unread = (): Promise<RequiredChecks> =>
      Promise.resolve({
        checks: [{ name: RULES_CHECK }],
        unread: { parts: [{ rules: "rulesets", permission: "metadata" }], mayBypass: null },
      });
    const note =
      "The queue was not tried: the required checks of live-check-rules could not be read";
    const cases: [string, ReturnType<typeof withRequired>, string][] = [
      ["missing", withRequired(undefined), note],
      ["unread", withRequired(unread), note],
      [
        "thrown",
        withRequired(() => Promise.reject(new HostError("forbidden", "secret words"))),
        `${note} (forbidden)`,
      ],
    ];
    for (const [what, context, expected] of cases) {
      const rows = await run(context);
      assert.deepEqual(new Set(rows.map(({ verdict }) => verdict)), new Set(["not tried"]), what);
      assert.deepEqual(context.notes, [expected], what);
      assert.equal(context.notes.join("\n").includes("secret"), false);
      assert.deepEqual(context.fake.writes(), []);
    }
  });

  it("are not tried when the branch does not demand that one check", async () => {
    const answer = (checks: RequiredChecks["checks"]) =>
      withRequired(() => Promise.resolve({ checks, unread: null }));
    for (const context of [
      answer([]),
      answer([{ name: "ci" }]),
      answer([{ name: RULES_CHECK, pattern: true }]),
    ]) {
      const rows = await run(context);
      assert.deepEqual(new Set(rows.map(({ verdict }) => verdict)), new Set(["not tried"]));
      assert.deepEqual(context.notes, [
        "The queue was not tried: live-check-rules does not require the check live-check",
      ]);
      assert.deepEqual(context.fake.writes(), []);
    }
  });

  it("waits for the commit the queue builds, which comes after the entry", async () => {
    const context = { ...fakeRun(), git: HELD };
    let looks = 0;
    const bench: RunContext["bench"] = {
      ...context.bench,
      branches: async () => {
        const listed = await context.bench.branches();
        looks += 1;
        return looks > 3
          ? listed
          : listed.filter(({ name }) => !name.startsWith("gh-readonly-queue/"));
      },
    };
    const rows = await run({ ...context, bench });
    assert.equal(looks, 4);
    assert.deepEqual(new Set(rows.map(({ verdict }) => verdict)), new Set(["as expected"]));
  });

  it("does not take two queue branches for the one commit", async () => {
    const context = { ...fakeRun(), git: HELD };
    const bench: RunContext["bench"] = {
      ...context.bench,
      branches: async () => {
        const listed = await context.bench.branches();
        const one = listed.find(({ name }) => name.startsWith("gh-readonly-queue/"));
        if (one === undefined) return listed;
        const name = `${one.name.slice(0, -1)}${one.name.endsWith("a") ? "b" : "a"}`;
        return [...listed, { name, tip: "ab".repeat(20) }];
      },
    };
    const running = { ...context, bench };
    const answers = await runSteps(QUEUE_STEPS, running);
    assert.match(answers[8]?.after ?? "", /^NOT one queue commit/u);
    assert.equal(answers[10]?.result, "not tried");
    assert.equal(running.queueSha, undefined);
  });

  it("a stop after the check leaves the pull request queued, and a cleanup can take it out", async () => {
    const context = { ...fakeRun(), git: HELD };
    let checks = 0;
    const running = {
      ...context,
      bench: {
        ...context.bench,
        passCheck: (commit: string) => {
          checks += 1;
          return context.bench.passCheck(commit);
        },
      },
    };
    const answers = await runSteps(QUEUE_STEPS, running, () => checks >= 2);
    assert.equal(answers.at(-1)?.result, "not tried");
    assert.match(answers[10]?.after ?? "", /^passed for the queue's commit/u);
    assert.ok(running.queued);
    const { pr } = running.queued;
    assert.equal(context.fake.peekPr(pr).state, "open");
    const queue = context.host.mergeQueue;
    assert.ok(queue);
    assert.notEqual(await queue.entry(pr), null);
    const waiting = (await context.bench.branches())
      .map(({ name }) => name)
      .filter((name) => name.startsWith("gh-readonly-queue/"));
    assert.equal(waiting.length, 1);
    assert.equal(isQueueRef(waiting[0] ?? ""), true);
    await queue.dequeue(pr);
    assert.equal(await queue.entry(pr), null);
    const left = await context.bench.branches();
    assert.equal(
      left.some(({ name }) => name.startsWith("gh-readonly-queue/")),
      false,
    );
  });

  it("show it when the queue lets a push through", async () => {
    const git = answering({ kind: "pushed", head: "a".repeat(40), files: 1 });
    const row = (await run({ ...fakeRun(), git }))[4];
    assert.equal(row?.verdict, "UNEXPECTED");
    assert.match(row.real, /^ok: pushed, NOT known as the queue's refusal/u);
  });
});
