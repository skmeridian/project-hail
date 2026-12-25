import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";

import { Loop } from "./support/loop.js";

const codes = (list: readonly { condition: string; reason: string }[]): string[] =>
  list.map(({ condition, reason }) => `${condition}: ${reason}`);

describe("the whole loop in shadow mode", () => {
  let loop: Loop | undefined;
  afterEach(() => loop?.close());

  it("reviews, fixes, reviews the fix it did not push, and records one decision about it", async () => {
    loop = await Loop.start("shadow");
    const { head } = loop.host;
    await loop.poll();
    const { stages, text } = await loop.stages();
    const why = await loop.trace(text);
    assert.deepEqual(
      stages.map(({ job, decisions }) => [job, decisions.length]),
      [
        ["pr.opened job", 0],
        ["run.internal-review review-changes", 0],
        // Queued by the hourly work of the first worker. It finds the fixer's job and plans nothing.
        ["reconcile.repo all-carried", 0],
        ["run.fixer fix-shadowed", 0],
        ["run.internal-review shadow-to-gate", 0],
        ["run.merge shadow-decided", 1],
      ],
      why,
    );
    assert.deepEqual(await loop.agents(), ["judge", "fix", "judge"], why);

    const { rows } = await loop.db.db.query("SELECT head_sha, parent_sha FROM shadow_commit");
    const [stored, ...others] = rows as { head_sha: string; parent_sha: string }[];
    assert.ok(stored !== undefined, why);
    assert.deepEqual([stored.parent_sha, others], [head, []], why);

    const row = stages.at(-1)?.decisions[0];
    assert.ok(row !== undefined, why);
    assert.deepEqual([row.head, row.commit, row.decisions], [head, stored.head_sha, 1], why);
    assert.equal(row.outcome, "would-merge-if", "what nobody could look at is never a pass");
    assert.deepEqual([row.because, row.notice, row.external], [[], null, null], why);
    assert.deepEqual([row.review?.commit, row.review?.verdict], [stored.head_sha, "pass"], why);
    assert.deepEqual(
      codes(row.onlyIf).sort(),
      [
        "checks-green: not-available-for-an-unpushed-commit",
        "external-review: not-available-for-an-unpushed-commit",
        "vulns-within-policy: not-run-for-an-unpushed-commit-yet",
      ],
      why,
    );
    const external = row.onlyIf.find(({ condition }) => condition === "external-review");
    assert.deepEqual(external?.names, ["second-opinion"], "who would be asked");

    assert.deepEqual([loop.github.unknown, loop.writes(), loop.host.head], [[], [], head], why);
    assert.doesNotMatch(text, /required_unread/u, "the rules of the base branch were read");
  });
});
