import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { RunnersPausedError } from "../../../src/core/types.js";
import type { HandlerContext } from "../../../src/core/types.js";
import { agentStepDeps } from "../../../src/pipeline/handlers/ports.js";
import { PlanStoppedError } from "../../../src/pipeline/handlers/planRun.js";
import type { PlanStop } from "../../../src/pipeline/handlers/planRun.js";
import { createPlanTurns } from "../../../src/pipeline/handlers/planTurn.js";
import type { BaseCheckoutPort } from "../../../src/pipeline/handlers/planTurn.js";
import { CONSENT_LOOK_MS, RUN_LOOK_MS } from "../../../src/pipeline/handlers/runWatch.js";
import { formatIssueThreadKey } from "../../../src/util/threadKey.js";
import { HeadMovedError } from "../../../src/workspace/types.js";
import { fails, fakeRunner, world } from "./support.js";
import type { WorldOptions } from "./support.js";

const BASE = "b".repeat(40);
const KEY = formatIssueThreadKey("github", "4711", 12);
const settled = async (): Promise<void> => {
  for (let i = 0; i < 20; i += 1) await new Promise((resolve) => setImmediate(resolve));
};

/** The planner of issue 12, with a checkout that counts. */
function planner(
  options: WorldOptions & {
    readonly labels?: readonly string[] | null;
    readonly checkStop?: () => Promise<PlanStop | null>;
    readonly acquire?: BaseCheckoutPort["acquire"];
  } = {},
) {
  const w = world(options);
  const made: string[] = [];
  const left: (boolean | undefined)[] = [];
  const review = w.agent.settings?.review;
  assert.ok(review);
  const assignment = {
    ...review.assignment,
    ...{
      role: "plan",
      when: [{ labels: ["P0"], agents: ["beta"], model: "strong", effort: "high" }],
    },
  };
  const base = w.context("run.build-look");
  const ctx: HandlerContext = { ...base, job: { ...base.job, threadKey: KEY } };
  const turns = createPlanTurns({
    ...{ deps: agentStepDeps(w.deps), ctx, repo: w.pr.repo, branch: "main", baseCommit: BASE },
    checkouts: {
      acquire:
        options.acquire ??
        ((request) => {
          made.push(`${request.branch}@${request.commit} for ${request.threadKey}`);
          return Promise.resolve({
            ...{ cwd: "/work/issue", scratchDir: "/work/scratch", workspaceId: "ws-1" },
            release: (given) => {
              left.push(given?.processLeft);
              return Promise.resolve();
            },
          });
        }),
    },
    settings: { ...review, assignment },
    labels: options.labels ?? [],
    turns: [],
    nonce: "nonce-of-the-plan",
    checkStop: options.checkStop ?? (() => Promise.resolve(null)),
  });
  return { w, ctx, turns, made, left };
}

describe("a question to the planner", () => {
  it("is an accounted read-only run in one checkout of the base commit, the repair included", async () => {
    const { w, turns, made, left } = planner();
    w.agents.script(() => ({ finalMessage: "one" }));
    w.agents.script(() => ({ finalMessage: "two" }));
    assert.deepEqual(await turns.ask("first"), { kind: "answer", text: "one" });
    assert.deepEqual(await turns.ask("second"), { kind: "answer", text: "two" });
    await turns.close();
    await turns.close();
    assert.deepEqual(made, [`main@${BASE} for ${KEY}`]);
    assert.deepEqual(left, [false]);
    assert.deepEqual(
      w.runs.started.map(({ role, threadKey }) => [role, threadKey]),
      [
        ["plan", KEY],
        ["plan", KEY],
      ],
    );
    assert.deepEqual([w.budget.reserved.length, w.budget.settled.length], [2, 2]);
    const [call] = w.agents.calls;
    assert.deepEqual(
      [call?.request.profile, call?.request.headSha, call?.request.prompt, call?.request.cwd],
      ["read-only", BASE, "first", "/work/issue"],
    );
  });

  it("uses the agent, model and effort of a label only when its author is known", async () => {
    const runners = [fakeRunner("alpha"), fakeRunner("beta")];
    for (const [labels, wanted] of [
      [["P0"], ["beta", "strong", "high"]],
      [null, ["alpha", "alpha-model", null]],
    ] as const) {
      const { w, turns } = planner({ runners, roleRunners: ["alpha"], labels });
      w.agents.script(() => ({ finalMessage: "one" }));
      await turns.ask("first");
      const [run] = w.runs.started;
      assert.deepEqual([run?.runner, run?.model, run?.effort], wanted);
    }
  });

  it("makes no checkout without a budget or for an agent that reads too much", async () => {
    const poor = planner();
    poor.w.budget.refuse = true;
    const refused = await poor.turns.ask("first");
    assert.equal(refused.kind === "refused" && refused.refusal.kind, "budget");
    const open = planner();
    open.w.agent.readingRefusal = "public";
    const outside = await open.turns.ask("first");
    assert.equal(outside.kind === "refused" && outside.refusal.kind, "reads-outside");
    assert.deepEqual([poor.made, open.made, open.w.runs.started], [[], [], []]);
  });

  it("gives the reservation and the run back when no checkout can be made", async () => {
    const broken = planner({ acquire: () => Promise.reject(new Error("no disk")) });
    await assert.rejects(broken.turns.ask("first"), /no disk/u);
    assert.deepEqual(
      [broken.w.budget.released.length, broken.w.runs.finished.size, broken.w.agents.calls.length],
      [1, 1, 0],
    );
    const moved = planner({
      acquire: () => Promise.reject(new HeadMovedError(BASE, "c".repeat(40))),
    });
    const outcome = await moved.turns.ask("first");
    assert.deepEqual(outcome, { kind: "failed", reason: "base-moved", transient: true });
  });

  it("tells a failure of the agent from one of the question, and lets a pause go to the queue", async () => {
    const { w, turns } = planner();
    const ask = async (step: Parameters<typeof w.agents.script>[0]) => {
      w.agents.script(step);
      const { kind, ...rest } = await turns.ask("first");
      return { kind, ...rest };
    };
    const failed = (reason: string, transient: boolean) => ({ kind: "failed", reason, transient });
    assert.deepEqual(await ask(fails("capacity")), failed("agent-unavailable", true));
    const cut = { ok: false, failure: { class: "failed" as const }, finalMessage: "" };
    assert.deepEqual(await ask(() => ({ ...cut, idleKilled: true })), failed("idle", true));
    assert.deepEqual(await ask(() => ({ ...cut, timedOut: true })), failed("timeout", false));
    assert.deepEqual(await ask(() => cut), failed("failed", false));
    w.agents.script(fails("usage-exhausted"));
    await assert.rejects(turns.ask("first"), RunnersPausedError);
    assert.equal(w.budget.settled.length, 5);
  });

  it("does not count an answer when a process stayed in the checkout, and says so on release", async () => {
    const { w, turns, left } = planner();
    w.agents.script(() => ({ finalMessage: "one", processLeft: true }));
    const outcome = await turns.ask("first");
    assert.deepEqual(outcome, { kind: "failed", reason: "process-left", transient: true });
    await turns.close();
    assert.deepEqual(left, [true]);
  });

  it("ends within seconds of an event about the issue, and without one within five minutes", async () => {
    for (const announced of [true, false]) {
      let stop: PlanStop | null = null;
      let reads = 0;
      const { w, turns } = planner({
        checkStop: () => {
          reads += 1;
          return Promise.resolve(stop);
        },
      });
      let stopped = false;
      w.agents.script(async (_, { signal }) => {
        w.clock.advance(RUN_LOOK_MS);
        await settled();
        assert.equal(reads, 0, "nothing new: the code host is not asked");
        stop = "label-gone";
        if (announced) {
          await w.harness.store.enqueue({
            ...w.harness.jobFor("run.build-look", w.pr, { repoKey: "octo-org/widgets" }),
            threadKey: KEY,
          });
          w.clock.advance(RUN_LOOK_MS);
          await settled();
        } else {
          for (let ms = 0; ms <= CONSENT_LOOK_MS; ms += RUN_LOOK_MS) {
            w.clock.advance(RUN_LOOK_MS);
            await settled();
          }
        }
        stopped = signal?.aborted ?? false;
        return { ok: false, failure: { class: "failed" }, finalMessage: "" };
      });
      await assert.rejects(
        turns.ask("first"),
        (error) => error instanceof PlanStoppedError && error.reason === "label-gone",
      );
      assert.equal(stopped, true);
      assert.equal(w.budget.settled.length, 1, "what it used is counted");
    }
  });
});
