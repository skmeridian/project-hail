import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";

import { Loop } from "./support/loop.js";
import type { Stage } from "./support/loop.js";

/** Each job with the outcome on record after it, or null while there is none. */
const outcomes = (stages: readonly Stage[]): [string, string | null][] =>
  stages.map(({ job, decisions }) => [job, decisions[0]?.outcome ?? null]);

describe("a pull request without findings in shadow mode", () => {
  let loop: Loop | undefined;
  afterEach(() => loop?.close());

  it("waits for the external reviewer, passes the gate, and is recorded as one that would merge", async () => {
    loop = await Loop.start("shadow", 2);
    const { head } = loop.host;
    await loop.poll();
    const asked = await loop.stages();
    assert.deepEqual(
      outcomes(asked.stages),
      [
        ["pr.opened job", null],
        ["run.internal-review review-pass", null],
        // Queued by the hourly work of the first worker. It finds the next step's job.
        ["reconcile.repo all-carried", null],
        ["run.external-review external-waiting", null],
      ],
      await loop.trace(asked.text),
    );

    loop.host.secondOpinion = "success";
    await loop.endWaits();
    const { stages, text } = await loop.stages();
    const why = await loop.trace(asked.text + text);
    assert.deepEqual(
      outcomes(stages),
      [
        ["run.external-review external-approved", null],
        ["run.merge secrets-clean-pending", "would-merge-if"],
        ["run.scan scanned", "would-merge-if"],
        ["run.merge gate-pass", "would-merge-if"],
        ["run.merge merge-shadowed", "would-merge"],
      ],
      why,
    );

    const open = stages[1]?.decisions[0];
    assert.deepEqual(
      open?.onlyIf.map(({ condition }) => condition),
      ["secrets-clean", "vulns-within-policy", "lost-base-changes"],
      why,
    );
    const [row, ...others] = stages.at(-1)?.decisions ?? [];
    assert.ok(row !== undefined, why);
    assert.deepEqual([row.head, row.commit, others], [head, head, []], why);
    assert.deepEqual([row.because, row.onlyIf, row.notice, row.decisions], [[], [], null, 2], why);
    assert.deepEqual(row.review, { source: "internal", commit: head, verdict: "pass" }, why);
    const external = { source: "second-opinion", commit: head, verdict: "approved" };
    assert.deepEqual(row.external, external, why);

    assert.deepEqual(await loop.agents(), ["judge"], why);
    assert.deepEqual([loop.github.unknown, loop.writes(), loop.host.head], [[], [], head], why);
  });

  it("runs an agent as the external reviewer, and its pass reaches the gate", async () => {
    loop = await Loop.start("shadow", 2, { localReviewer: true });
    const { head } = loop.host;
    await loop.poll();
    const { stages, text } = await loop.stages();
    const why = await loop.trace(text);
    assert.deepEqual(
      outcomes(stages),
      [
        ["pr.opened job", null],
        ["run.internal-review review-pass", null],
        ["reconcile.repo all-carried", null],
        ["run.external-review external-waiting", null],
        ["run.external-agent external-agent-approved", null],
        ["run.external-review external-approved", null],
        ["run.merge secrets-clean-pending", "would-merge-if"],
        ["run.scan scanned", "would-merge-if"],
        ["run.merge gate-pass", "would-merge-if"],
        ["run.merge merge-shadowed", "would-merge"],
      ],
      why,
    );
    const row = stages.at(-1)?.decisions[0];
    const external = { source: "second-opinion", commit: head, verdict: "approved" };
    assert.deepEqual([row?.outcome, row?.external], ["would-merge", external], why);
    assert.deepEqual(await loop.agents(), ["judge", "judge"], why);
    const runs = ["checker settled", "other settled"];
    assert.deepEqual(await loop.runs(), runs, why);
    assert.deepEqual([loop.github.unknown, loop.writes(), loop.host.head], [[], [], head], why);
  });

  it("stops with one notice when the budget of the pull request is used up", async () => {
    const limits = [{ scope: "thread", window: "per_pr", unit: "agent_runs", limit: 1 }];
    loop = await Loop.start("shadow", 2, { localReviewer: true, limits });
    await loop.poll();
    const { stages, text } = await loop.stages();
    const why = await loop.trace(text);
    assert.deepEqual(
      stages.slice(3).map(({ job }) => job),
      [
        "run.external-review external-waiting",
        "run.external-agent external-agent-declined",
        "run.external-review external-stalled",
        "run.notice shadowed",
      ],
      why,
    );
    assert.deepEqual(await loop.agents(), ["judge"], why);
    assert.deepEqual(await loop.runs(), ["checker settled"], why);
  });

  it("waits for the next day when the budget of the day is used up, and then asks the agent", async () => {
    const limits = [{ scope: "global", window: "per_day", unit: "agent_runs", limit: 1 }];
    loop = await Loop.start("shadow", 2, { localReviewer: true, limits });
    await loop.poll();
    const today = await loop.stages();
    const before = await loop.trace(today.text);
    assert.deepEqual(
      today.stages.slice(3).map(({ job }) => job),
      // The review job ran, found no budget and went back to the queue.
      ["run.external-review external-waiting", ""],
      before,
    );
    assert.deepEqual(await loop.agents(), ["judge"], before);

    await loop.nextDay();
    const { stages, text } = await loop.stages();
    const why = await loop.trace(today.text + text);
    assert.deepEqual(
      stages.slice(0, 3).map(({ job }) => job),
      [
        "run.external-agent external-agent-approved",
        "run.external-review external-approved",
        "run.merge secrets-clean-pending",
      ],
      why,
    );
    assert.deepEqual(await loop.agents(), ["judge", "judge"], why);
    assert.ok(!(await loop.story()).some((step) => step.startsWith("run.notice")), why);
  });
});
