import assert from "node:assert/strict";
import { test } from "node:test";

import { AccountBusyError } from "../../../src/core/types.js";
import { busyRetryAt } from "../../../src/pipeline/handlers/agentTurn.js";
import type { AgentAccount } from "../../../src/pipeline/handlers/ports.js";
import { createReviewHandler } from "../../../src/pipeline/handlers/review.js";
import { answer, fakeRunner, world } from "./support.js";
import type { World, WorldOptions } from "./support.js";

const account = (whenBusy: AgentAccount["whenBusy"]): AgentAccount => ({
  ...{ account: "name:team", maxRuns: 1, everyHost: true, leaseMs: 300_000, whenBusy },
});
const full = (whenBusy: AgentAccount["whenBusy"], more: WorldOptions = {}): World => {
  const w = world({
    ...{ runners: [fakeRunner("alpha"), fakeRunner("beta")], roleRunners: ["alpha"] },
    ...{ failover: ["beta"], accounts: { alpha: account(whenBusy) } },
    ...more,
  });
  w.agent.fullAccounts.add("name:team");
  return w;
};
const pass = answer((request) => ({
  ...{ verdict: "pass", head: request.headSha, summary: "Read.", findings: [] },
}));
const ranOn = (w: World): string[] => w.agents.calls.map((call) => call.runner);
const review = (w: World) => createReviewHandler(w.deps)(w.context("run.internal-review"));

test("a busy account makes the job wait and leaves the failover agent alone", async () => {
  const w = full("wait");
  await assert.rejects(review(w), (error: unknown) => {
    assert.ok(error instanceof AccountBusyError);
    assert.equal(error.waitReason, "account-busy");
    assert.equal(error.retryAt?.getTime(), w.clock.now().getTime() + 30_000);
    return true;
  });
  assert.deepEqual(w.runs.started, []);
  assert.deepEqual(w.posted(), [], "nobody has to act, so nobody is told");

  w.agent.fullAccounts.clear();
  w.agents.script(pass);
  await review(w);
  assert.deepEqual(ranOn(w), ["alpha"]);
});

test("the failover agent takes the run where the operator chose that", async () => {
  const w = full("failover");
  w.agents.script(pass);
  await review(w);
  assert.deepEqual(ranOn(w), ["beta"]);
});

test("with every agent's account busy, or the failover agent paused, the job still only waits", async () => {
  const both = full("failover", {
    accounts: { alpha: account("failover"), beta: account("failover") },
  });
  await assert.rejects(review(both), AccountBusyError);

  const paused = full("failover");
  await paused.breakers.open({
    ...{ scope: "runner", scopeId: "beta", reason: "auth", until: null, nextProbeAt: null },
    detail: {},
  });
  await assert.rejects(review(paused), AccountBusyError);
  assert.deepEqual(paused.posted(), []);
});

test("a job looks less often the longer it waits", () => {
  const now = new Date(Date.UTC(2026, 0, 2));
  const after = (waitedMs: number): number =>
    (busyRetryAt(now, new Date(now.getTime() - waitedMs)).getTime() - now.getTime()) / 1000;
  assert.deepEqual([0, 60_000, 1_800_000, 86_400_000].map(after), [30, 30, 180, 600]);

  // A day of looks stays below the default number of deferrals.
  let looks = 0;
  for (let waited = 0; waited < 86_400_000; waited += after(waited) * 1000) looks += 1;
  assert.ok(looks < 200, String(looks));
});
