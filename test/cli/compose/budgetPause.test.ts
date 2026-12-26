// A used-up budget through the real review handler, the real job runner, the
// real exhaustion policy and the real assignment. The stores, the code host and
// the agent are the in-memory fakes; the ledger only counts runs.
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { createOnExhaustion } from "../../../src/cli/compose/exhaustion.js";
import type { BudgetLimit, BudgetReserveResult, Job } from "../../../src/core/types.js";
import type { BudgetSubject } from "../../../src/core/types.js";
import type { UsageAmount } from "../../../src/core/types.js";
import { answer } from "../../pipeline/handlers/agentFakes.js";
import { createHarness } from "../../pipeline/handlers/harness.js";

const HOUR = 3_600_000;
const pass = answer((request) => ({
  ...{ verdict: "pass", head: request.headSha, summary: "Read.", findings: [] },
}));

const FILE = {
  ...{ path: "src/widget.ts", status: "modified" as const },
  patch: "@@ -1,2 +1,3 @@\n const a = 1;\n+const b = 2;\n const c = 3;",
};

/** Four pull requests, a budget of `limit` runs a day, and the policy the worker uses. */
function scene(scope: "global" | "thread", limit: number, { size = 1, smallest = 1 } = {}) {
  const h = createHarness({ stages: { internal: "required", external: "off" } });
  const midnight = new Date(h.clock.now().getTime() + 5 * HOUR);
  const spent = new Map<string, number>();
  const { budget, breakers, ports, agents } = h.agent;
  const reserve = budget.reserve.bind(budget);
  budget.reserve = (subject: BudgetSubject, estimate: UsageAmount) => {
    const scopeId = scope === "thread" ? subject.threadKey : undefined;
    const day = h.clock.now() < midnight ? "today" : "tomorrow";
    const id = `${scopeId ?? ""} ${day}`;
    const used = spent.get(id) ?? 0;
    if (used + size <= limit) {
      spent.set(id, used + size);
      return reserve(subject, estimate);
    }
    const rule: BudgetLimit = {
      ...{ scope, limit, window: { kind: "per_day" }, unit: "agent_runs", softRatio: 0.8 },
      ...(scopeId === undefined ? {} : { scopeId }),
    };
    const status = {
      limit: rule,
      used,
      projected: used + size,
      level: "exhausted" as const,
      resetsAt: midnight,
    };
    return Promise.resolve<BudgetReserveResult>({ ok: false, status });
  };
  const onExhaustion = createOnExhaustion({
    ...{ breakers, clock: h.clock, log: h.log, metrics: h.deps.metrics, policy: {} },
    candidates: () => Promise.resolve([]),
    smallestRun: () => smallest,
  });
  Object.assign(ports, { onExhaustion });
  const pulls = Array.from({ length: 4 }, () => h.addOptedInPr({ files: [FILE] }));
  agents.script(...pulls.map(() => pass));
  const review = (index: number) => {
    const listed = pulls[index];
    assert.ok(listed);
    const pull = h.host.peekPr(listed.ref);
    return h.run(h.jobFor("run.internal-review", pull.ref, { headSha: pull.headSha }));
  };
  const logged = (name: string) => h.log.events.filter((event) => event.name === name).length;
  const notices = async (): Promise<readonly Job[]> =>
    (await h.store.list({})).filter(({ kind }) => kind === "run.notice");
  return { h, pulls, review, logged, notices, midnight, breakers };
}

describe("a used-up budget", () => {
  it("of everything pauses once: every pull request waits, none is told, and all go on after the reset", async () => {
    const { h, review, logged, notices, midnight, breakers } = scene("global", 1);
    assert.equal((await review(0)).result, "done");
    const before = h.host.writes().length;
    for (const index of [1, 2, 3]) {
      const { job } = await review(index);
      assert.deepEqual([job.state, job.attempts], ["queued", 0]);
      assert.equal(job.availableAt.getTime(), midnight.getTime());
    }
    assert.deepEqual(await notices(), []);
    assert.equal(h.host.writes().length, before, "nothing is posted about the pause");

    const open = await breakers.listOpen(h.clock.now());
    assert.deepEqual(
      open.map(({ scope, reason, until }) => [scope, reason, until]),
      [["global", "budget", midnight]],
    );
    assert.equal(logged("breaker.opened"), 1);
    assert.deepEqual(
      h.metrics.filter((name) => name.startsWith("hail_budget_exhaustions_total")),
      ["hail_budget_exhaustions_total{scope=global,action=pause}"],
    );

    h.clock.advance(5 * HOUR);
    assert.deepEqual(await breakers.listOpen(h.clock.now()), [], "it ends by itself");
    const agent = { workerId: "host-b:1:g1", includeKinds: ["run.internal-review" as const] };
    const again = [
      await h.store.claim(agent),
      await h.store.claim(agent),
      await h.store.claim(agent),
    ];
    assert.ok(
      again.every((claimed) => claimed !== null),
      "all three are due again",
    );
  });

  it("of one pull request stops that one with a notice, and pauses nothing", async () => {
    const { h, pulls, review, logged, notices, breakers } = scene("thread", 1);
    assert.equal((await review(0)).result, "done");
    const [first] = pulls;
    assert.ok(first);
    h.host.pushHead(first.ref);
    assert.equal((await review(0)).job.outcome?.reason, "budget-exhausted");
    assert.equal((await notices()).length, 1);
    assert.deepEqual(await breakers.listOpen(h.clock.now()), []);
    assert.equal(logged("budget.stopped"), 1);
    assert.notEqual((await review(1)).job.outcome?.reason, "budget-exhausted", "the other goes on");
  });

  it("with room for a smaller run stops only the pull request whose run is too large", async () => {
    const { h, review, logged, notices, breakers } = scene("global", 10, { size: 6, smallest: 4 });
    assert.equal((await review(0)).result, "done");
    assert.equal((await review(1)).job.outcome?.reason, "budget-exhausted");
    const told = await notices();
    assert.equal(told.length, 1);
    const text = JSON.stringify(told[0]?.payload);
    assert.match(text, /not used up \(6 of 10\), but this run is expected to add 6/u);
    assert.match(text, /smaller runs go on/u);
    assert.match(text, /Raise the budget, or wait/u);
    assert.deepEqual(await breakers.listOpen(h.clock.now()), []);
    assert.equal(logged("breaker.opened"), 0);
  });

  it("with too little room for the smallest run pauses once and tells nobody", async () => {
    const { h, review, notices, breakers } = scene("global", 10, { size: 6, smallest: 5 });
    assert.equal((await review(0)).result, "done");
    assert.equal((await review(1)).job.state, "queued");
    assert.deepEqual(await notices(), []);
    assert.equal((await breakers.listOpen(h.clock.now())).length, 1);
  });

  it("that is smaller than one run stops that pull request and says that waiting does not help", async () => {
    const { h, review, notices, breakers } = scene("global", 0);
    assert.equal((await review(0)).job.outcome?.reason, "budget-exhausted");
    const [notice] = await notices();
    assert.match(JSON.stringify(notice?.payload), /needs more than the whole global budget/u);
    assert.deepEqual(await breakers.listOpen(h.clock.now()), []);
  });
});
