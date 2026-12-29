import assert from "node:assert/strict";
import { test } from "node:test";

import { RunnersPausedError } from "../../../src/core/types.js";
import { openTicket, runTicket, runTurn } from "../../../src/pipeline/handlers/agentTurn.js";
import type { TurnInput } from "../../../src/pipeline/handlers/agentTurn.js";
import { agentStepDeps } from "../../../src/pipeline/handlers/ports.js";
import type { ReviewStagePolicy } from "../../../src/pipeline/handlers/ports.js";
import {
  isSizeFinding,
  nextStageKind,
  stopNotice,
  stopWith,
} from "../../../src/pipeline/handlers/shared.js";
import type { RunResult } from "../../../src/runners/types.js";
import { answer, fails, fakeRunner, THREAD, world } from "./support.js";
import type { World } from "./support.js";

function turn(w: World, patch: Partial<TurnInput> = {}): TurnInput {
  return {
    jobId: "1",
    threadKey: THREAD,
    repo: w.pr.repo.slug,
    role: "review",
    profile: "read-only",
    settings: reviewRole(w),
    turns: [],
    bars: [],
    repoConfigTrusted: true,
    now: w.clock.now(),
    log: w.log,
    ...patch,
  };
}

function reviewRole(w: World) {
  const review = w.agent.settings?.review ?? null;
  if (review === null) throw new Error("the world has no review role");
  return review;
}

const RUN = {
  prompt: "prompt",
  nonce: "nonce-000000000001",
  cwd: "checkout",
  scratchDir: "scratch",
  headSha: "a".repeat(40),
  watch: async <T>(work: (signal: AbortSignal) => Promise<T>) => ({
    value: await work(new AbortController().signal),
    stopped: null,
  }),
  onActivity: () => undefined,
  workspaceId: "res-1",
  onProcessLeft: () => undefined,
};

test("a ticket stores the effort with the model, and logs the rule in the operator's spelling", async () => {
  const w = world();
  const review = reviewRole(w);
  const settings = {
    ...review,
    assignment: {
      ...review.assignment,
      model: "example-large",
      effort: "high",
      when: [{ labels: ["bug"], agents: ["alpha"] }],
    },
  };
  const deps = {
    ...agentStepDeps(w.deps),
    trustedLabels: () => Promise.resolve(["Bug"]),
  };
  const ticket = await openTicket(deps, turn(w, { settings }));
  assert.ok(!("kind" in ticket));
  const chosen = w.log.events.find((entry) => entry.name === "assignment.chosen");
  assert.equal(chosen?.fields["runner"], "alpha");
  const reason = chosen?.fields["reason"];
  assert.ok(typeof reason === "string");
  assert.match(reason, /label bug/u);
  assert.doesNotMatch(reason, /Bug/u);
  assert.equal(w.runs.started[0]?.model, "alpha-model");
  assert.equal(w.runs.started[0]?.effort, "high");
});

test("a run that names no effort stores none", async () => {
  const w = world();
  const ticket = await openTicket(agentStepDeps(w.deps), turn(w));
  assert.ok(!("kind" in ticket));
  assert.equal(w.runs.started[0]?.effort, null);
  assert.equal(w.runs.started[0]?.model, "alpha-model");
});

test("a ticket records the run before it reserves, and reserves before anything runs", async () => {
  const w = world();
  const ticket = await openTicket(agentStepDeps(w.deps), turn(w));
  assert.ok(!("kind" in ticket));
  assert.equal(w.runs.started[0]?.runner, "alpha");
  assert.equal(w.runs.started[0]?.jobId, "1");
  assert.deepEqual(w.budget.reserved[0], {
    runId: "run-1",
    threadKey: THREAD,
    repo: "octo-org/widgets",
    runner: "alpha",
  });
  assert.equal(w.agents.calls.length, 0);
});

test("a refused reservation reserves nothing and ends the run row", async () => {
  const w = world();
  w.budget.refuse = true;
  const ticket = await openTicket(agentStepDeps(w.deps), turn(w));
  assert.ok("kind" in ticket && ticket.kind === "budget");
  assert.equal(w.budget.reserved.length, 0);
  assert.equal(w.runs.finished.get("run-1")?.failure, "budget");
});

test("a paused role is not-now: no run row, no reservation", async () => {
  const w = world();
  await w.breakers.open({
    scope: "global",
    scopeId: "",
    reason: "budget",
    until: null,
    nextProbeAt: null,
    detail: {},
  });
  await assert.rejects(openTicket(agentStepDeps(w.deps), turn(w)), RunnersPausedError);
  assert.equal(w.runs.started.length, 0);
});

test("a role no runner offers halts", async () => {
  const w = world({ runners: [fakeRunner("alpha", { write: null })] });
  const ticket = await openTicket(agentStepDeps(w.deps), turn(w, { profile: "workspace-write" }));
  assert.ok("kind" in ticket && ticket.kind === "halt");
});

test("an agent that may read too much here is not started: no run row, no reservation", async () => {
  const w = world();
  w.agent.readingRefusal = "public";
  const ticket = await openTicket(agentStepDeps(w.deps), turn(w));
  assert.deepEqual(ticket, { kind: "reads-outside", refusal: "public" });
  assert.equal(w.runs.started.length, 0);
  assert.equal(w.budget.reserved.length, 0);
});

test("the agent gets the nonce, the head and no more than the run needs", async () => {
  const w = world();
  w.agents.script(() => ({ finalMessage: "answer" }));
  const outcome = await runTurn(agentStepDeps(w.deps), turn(w), RUN);
  assert.equal(outcome.kind, "ran");
  const request = w.agents.calls[0]?.request;
  assert.equal(request?.resultNonce, "nonce-000000000001");
  assert.equal(request?.headSha, RUN.headSha);
  assert.equal(request?.cwd, "checkout");
  assert.equal(request?.model, "alpha-model");
  assert.deepEqual(request?.auth, { mode: "api-key" });
  assert.equal(w.budget.settled[0]?.id, "res-run-1");
});

test("a run that throws releases its reservation", async () => {
  const w = world();
  w.agents.script(() => Promise.reject(new Error("host failure")));
  await assert.rejects(runTurn(agentStepDeps(w.deps), turn(w), RUN), /host failure/u);
  assert.deepEqual(w.budget.released, ["res-run-1"]);
  assert.equal(w.budget.settled.length, 0);
});

test("a process that stayed is reported even when the turn then fails", async () => {
  const w = world();
  w.agents.script(() => ({ ok: false, failure: { class: "failed" }, processLeft: true }));
  w.budget.settleReturns = false;
  let left = 0;
  const run = {
    ...RUN,
    onProcessLeft: () => {
      left += 1;
    },
  };
  await assert.rejects(runTurn(agentStepDeps(w.deps), turn(w), run), /could not be recorded/u);
  assert.equal(left, 1);
});

test("failover is bounded: when every runner is exhausted the role pauses", async () => {
  const w = world({
    runners: [fakeRunner("alpha"), fakeRunner("beta")],
    roleRunners: ["alpha"],
    failover: ["beta"],
  });
  w.agents.script(fails("usage-exhausted"), fails("auth"));
  await assert.rejects(runTurn(agentStepDeps(w.deps), turn(w), RUN), RunnersPausedError);
  assert.deepEqual(w.exhaustions, ["alpha:usage-exhausted", "beta:auth"]);
  assert.equal(w.budget.settled.length, 2, "every run that started is settled");
});

test("a turn tells whether a model may have started, over every run of it", async () => {
  const refused = { ok: false, failure: { class: "auth" }, neverStarted: true } as const;
  const after = async (...results: Partial<RunResult>[]): Promise<boolean> => {
    const w = world({
      runners: [fakeRunner("alpha"), fakeRunner("beta")],
      roleRunners: ["alpha"],
      failover: ["beta"],
    });
    w.agents.script(...results.map((result) => () => result));
    const evidence = { mayHaveStarted: false };
    await runTurn(agentStepDeps(w.deps), turn(w), { ...RUN, evidence }).catch(() => undefined);
    return evidence.mayHaveStarted;
  };
  const failed = { ok: false, failure: { class: "auth" } } as const;
  assert.equal(await after(refused, refused), false);
  assert.equal(await after(refused, { finalMessage: "answer" }), true);
  assert.equal(
    await after(failed, refused),
    true,
    "a later refusal proves nothing about the first",
  );
  const w = world();
  w.agents.script(() => Promise.reject(new Error("host failure")));
  const evidence = { mayHaveStarted: false };
  await assert.rejects(runTurn(agentStepDeps(w.deps), turn(w), { ...RUN, evidence }));
  assert.equal(evidence.mayHaveStarted, true);
});

test("a run that was interrupted from outside is no answer of the agent", async () => {
  const w = world({ runners: [fakeRunner("alpha"), fakeRunner("beta")], failover: ["beta"] });
  const stop = new AbortController();
  w.agents.script((...given) => {
    stop.abort(new Error("worker is shutting down"));
    return fails("failed")(...given);
  });
  const under = (signal: AbortSignal) => ({
    ...RUN,
    watch: async <T>(work: (signal: AbortSignal) => Promise<T>) => ({
      ...{ value: await work(signal), stopped: null },
    }),
  });
  await assert.rejects(
    runTurn(agentStepDeps(w.deps), turn(w), under(stop.signal)),
    /shutting down/u,
  );
  assert.equal(w.agents.calls.length, 1, "nobody else is asked");
  assert.equal(w.budget.settled.length, 1, "what it used is still counted");

  const done = new AbortController();
  w.agents.script(() => {
    done.abort();
    return { finalMessage: "answer" };
  });
  const late = await runTurn(agentStepDeps(w.deps), turn(w), under(done.signal));
  assert.equal(late.kind, "ran", "an answer that was given counts");
});

test("a local runner's usage report is not exhaustion", async () => {
  const w = world({ runners: [fakeRunner("alpha", { local: true })] });
  w.agents.script(fails("usage-exhausted"));
  const outcome = await runTurn(agentStepDeps(w.deps), turn(w), RUN);
  assert.equal(outcome.kind, "ran");
  assert.deepEqual(w.exhaustions, []);
});

test("the next stage is the first enabled one, in the fixed order", () => {
  const policy = (internal: string, external: string): ReviewStagePolicy =>
    ({ internal, external, advisoryFindings: "post-only" }) as ReviewStagePolicy;
  const cases: readonly [after: "fix" | "internal", internal: string, external: string, string][] =
    [
      ["fix", "required", "required", "run.internal-review"],
      ["fix", "advisory", "off", "run.internal-review"],
      ["fix", "off", "required", "run.measure"],
      ["fix", "off", "advisory", "run.measure"],
      ["fix", "off", "off", "run.merge"],
      ["internal", "required", "required", "run.external-review"],
      ["internal", "required", "advisory", "run.external-review"],
      ["internal", "required", "off", "run.merge"],
      ["internal", "off", "off", "run.merge"],
    ];
  for (const [after, internal, external, expected] of cases) {
    assert.equal(nextStageKind(after, policy(internal, external)), expected);
  }
});

test("a stop is one notice job, built by the kit, carrying codes and the host's sentence", () => {
  const at = { threadKey: THREAD, head: "a".repeat(40), retryTag: "bot:retry" };
  const notice = stopNotice("fix-failed", at, {
    reason: "max-rounds",
    what: "Stopped.",
    why: "Too many rounds.",
  });
  const outcome = stopWith(notice, "stopped");
  assert.equal(outcome.kind, "done", "not failed: the worker would add a second notice");
  assert.deepEqual(outcome.followUps, [
    {
      kind: "run.notice",
      threadKey: THREAD,
      dedupeKey: `${THREAD}:run.notice:fix-failed:max-rounds:${"a".repeat(40)}`,
      payload: {
        notice: "fix-failed",
        reason: "max-rounds",
        headSha: "a".repeat(40),
        detail: "Too many rounds.",
        what: "Stopped.",
        actions: ["Comment `bot:retry` to try again at this commit, or push a new commit."],
      },
    },
  ]);
});

test("size findings are recognised by category", () => {
  assert.equal(isSizeFinding({ category: " Size " }), true);
  assert.equal(isSizeFinding({ category: "correctness" }), false);
  assert.equal(isSizeFinding({}), false);
});

test("a run that was stopped is settled, and ends its step with what stopped it", async () => {
  const w = world();
  const deps = agentStepDeps(w.deps);
  const ticket = await openTicket(deps, turn(w));
  assert.ok(!("kind" in ticket));
  w.agents.script(answer(() => ({ verdict: "pass" })));
  const stopped = new RunnersPausedError("the mode changed", new Date(0));
  const run = {
    ...RUN,
    watch: async <T>(work: (signal: AbortSignal) => Promise<T>) => ({
      ...{ value: await work(new AbortController().signal), stopped },
    }),
  };
  await assert.rejects(runTicket(deps, turn(w), ticket, run), (error) => error === stopped);
  assert.equal(w.budget.settled.length, 1, "what it used is counted");
});
