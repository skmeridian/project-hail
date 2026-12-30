import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { Queryable } from "../../src/core/db.js";
import { readWorkRuns } from "../../src/core/workRuns.js";

const KEY = "octo-org/widgets#12";
const row = {
  ...{ thread_key: KEY, role: "plan", model: "model.v2/a", effort: "high-2" },
  ...{ started_at: new Date(1), ended_at: new Date(2), agent_state: "exited", failed: false },
  ...{ tokens: "13", cost_usd: "0.25" },
  ...{ all_tokens: "17", all_runs: "4", all_cost_usd: "0.5", all_unpriced: "1" },
};
const reading = async (...rows: object[]) => {
  const tx: Queryable = {
    query: <R extends object>() =>
      Promise.resolve({ rows: rows as unknown as R[], rowCount: rows.length }),
  };
  return (await readWorkRuns(tx, [KEY])).get(KEY);
};

describe("what was run for an issue or a pull request", () => {
  it("gives each run and what all of them used", async () => {
    const usage = await reading(row, { ...row, role: "build" });
    assert.deepEqual(usage?.runs[0], {
      ...{ job: "plan", model: "model.v2/a", effort: "high-2" },
      ...{ startedAt: new Date(1), endedAt: new Date(2), ended: "done", tokens: 13, costUsd: 0.25 },
    });
    assert.equal(usage?.runs[1]?.job, "build");
    const { runCount, tokens, costUsd, unpriced } = usage ?? {};
    assert.deepEqual([runCount, tokens, costUsd, unpriced], [4, 17, 0.5, 1]);
  });

  it("knows the roles, and calls any other one other", async () => {
    const roles = ["plan", "build", "review", "fix", "resolve", "external", "external-reviewer"];
    const usage = await reading(...[...roles, "odd"].map((role) => ({ ...row, role })));
    const jobs = usage?.runs.map(({ job }) => job);
    assert.deepEqual(jobs, [...roles.slice(0, 6), "external", "other"]);
  });

  it("says how a run ended, never more than is on record", async () => {
    const ends = [
      ["starting", false, "running"],
      ["running", false, "running"],
      ["exited", false, "done"],
      ["exited", true, "failed"],
      ["killed", false, "failed"],
      ["lost", false, "failed"],
      [null, false, "unknown"],
    ] as const;
    for (const [agent_state, failed, ended] of ends) {
      const usage = await reading({ ...row, agent_state, failed });
      assert.equal(usage?.runs[0]?.ended, ended, String(agent_state));
    }
  });

  it("takes no free text for a model or an effort, and null for no figure", async () => {
    const none = { tokens: null, cost_usd: null, all_tokens: null, all_cost_usd: null };
    const usage = await reading({ ...row, ...none, model: "bad model", effort: "x".repeat(65) });
    const run = usage?.runs[0];
    assert.deepEqual(
      [run?.model, run?.effort, run?.tokens, run?.costUsd],
      [null, null, null, null],
    );
    assert.deepEqual([usage?.tokens, usage?.costUsd], [0, null]);
  });
});
