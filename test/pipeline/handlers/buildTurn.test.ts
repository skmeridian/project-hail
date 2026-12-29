import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { TransientError } from "../../../src/core/types.js";
import type { HandlerContext } from "../../../src/core/types.js";
import type {
  BuildCheckout,
  BuildCheckoutPort,
} from "../../../src/pipeline/handlers/buildPorts.js";
import { createBuildTurns } from "../../../src/pipeline/handlers/buildTurn.js";
import { PlanStoppedError } from "../../../src/pipeline/handlers/planRun.js";
import type { PlanStop } from "../../../src/pipeline/handlers/planRun.js";
import { RUN_LOOK_MS } from "../../../src/pipeline/handlers/runWatch.js";
import { agentStepDeps } from "../../../src/pipeline/handlers/ports.js";
import type { PushScan } from "../../../src/pipeline/handlers/fixPorts.js";
import { formatIssueThreadKey } from "../../../src/util/threadKey.js";
import { world } from "./support.js";

const BASE = "b".repeat(40);
const KEY = formatIssueThreadKey("github", "4711", 12);
const prompt = {
  issue: { title: "Add a widget", description: "", comments: [] },
  template: "builder template",
  maxDataChars: 20_000,
  nonce: "builder-nonce-1234",
  plan: {
    change: "Add a widget",
    files: ["src/widget.ts"],
    test: { file: "test/widget.test.ts", name: "adds widget" },
    estimatedLines: 10,
  },
};
const settled = async (): Promise<void> => {
  for (let index = 0; index < 20; index += 1) await new Promise((resolve) => setImmediate(resolve));
};

function checkout(): BuildCheckout {
  return {
    cwd: "/work/build",
    scratchDir: "/work/scratch",
    workspaceId: "workspace-1",
    prepare: () => Promise.resolve({ kind: "ready" }),
    commitLeftovers: () => Promise.resolve(true),
    pendingDiff: () => Promise.resolve("diff"),
    head: () => Promise.resolve("c".repeat(40)),
    measure: () =>
      Promise.resolve({
        changedLines: 1,
        files: 1,
        excludedLines: 0,
        excludedFiles: 0,
        largestFile: null,
        counted: [],
      }),
    runChecks: () => Promise.resolve({ kind: "none" }),
    judge: () => Promise.resolve({ kind: "would-push", head: "c".repeat(40), files: 1 }),
    proveTests: () => Promise.resolve([]),
    save: () => Promise.resolve("kept"),
    preserve: () => Promise.resolve({ kind: "nothing-to-save" }),
    resume: () => Promise.resolve("none"),
    resumeWork: () => Promise.resolve(true),
    changed: () => Promise.resolve({ paths: ["src/widget.ts"], added: ["src/widget.ts"] }),
    textAt: () => Promise.resolve("export const widget = true;"),
    release: () => Promise.resolve(),
  };
}

function build(
  options: {
    readonly budgetRefuse?: boolean;
    readonly acquire?: BuildCheckoutPort["acquire"];
    readonly prepare?: boolean;
    readonly checkStop?: () => Promise<PlanStop | null>;
    readonly scanPush?: (diff: string) => PushScan;
    readonly maxDataChars?: number;
  } = {},
) {
  const w = world();
  const base = w.context("run.build-look");
  const ctx: HandlerContext = { ...base, job: { ...base.job, threadKey: KEY } };
  const calls = { acquire: 0, prepare: 0 };
  const host = checkout();
  const wrapped: BuildCheckout = {
    ...host,
    prepare: () => {
      calls.prepare += 1;
      return Promise.resolve(
        options.prepare === false ? { kind: "failed", command: "setup" } : { kind: "ready" },
      );
    },
  };
  const checkouts: BuildCheckoutPort = {
    acquire:
      options.acquire ??
      (() => {
        calls.acquire += 1;
        return Promise.resolve(wrapped);
      }),
    restore: () => Promise.resolve(null),
  };
  const settings = w.agent.settings?.review;
  assert.ok(settings);
  const turns = createBuildTurns({
    deps: agentStepDeps(w.deps),
    ctx,
    repo: w.pr.repo,
    request: {
      repo: w.pr.repo,
      threadKey: KEY,
      baseSha: BASE,
      defaultBranch: "main",
      issue: 12,
      round: 1,
      jobId: ctx.job.id,
      planDigest: "plan-digest",
      signal: ctx.signal,
    },
    checkouts,
    settings: {
      ...settings,
      assignment: { ...settings.assignment, role: "build", profile: "workspace-write" },
    },
    labels: [],
    turns: [],
    nonce: prompt.nonce,
    prompt: { ...prompt, maxDataChars: options.maxDataChars ?? prompt.maxDataChars },
    checkStop: options.checkStop ?? (() => Promise.resolve(null)),
    onTurn: () => Promise.resolve(),
    scanPush: options.scanPush ?? (() => ({ push: true }) satisfies PushScan),
  });
  if (options.budgetRefuse === true) w.budget.refuse = true;
  return { w, turns, calls, host };
}

describe("builder turns", () => {
  it("does not acquire a checkout when the ticket is refused or the prompt is too large", async () => {
    const refused = build({ budgetRefuse: true });
    assert.equal((await refused.turns.ask({ kind: "build" })).kind, "refused");
    assert.equal(refused.calls.acquire, 0);
    const tooLarge = build({ maxDataChars: 1 });
    assert.deepEqual(await tooLarge.turns.ask({ kind: "build" }), {
      kind: "failed",
      reason: "prompt-too-large",
      transient: false,
    });
    assert.equal(tooLarge.calls.acquire, 0);
  });

  it("uses one prepared checkout for several agent questions", async () => {
    const state = build();
    state.w.agents.script(() => ({ finalMessage: "first" }));
    state.w.agents.script(() => ({ finalMessage: "second" }));
    assert.equal((await state.turns.ask({ kind: "build" })).kind, "answer");
    assert.equal((await state.turns.ask({ kind: "build" })).kind, "answer");
    assert.deepEqual(state.calls, { acquire: 1, prepare: 1 });
    await state.turns.close();
  });

  it("maps a moved base and failed preparation to transient failures", async () => {
    const moved = build({ acquire: () => Promise.resolve(null) });
    assert.deepEqual(await moved.turns.ask({ kind: "build" }), {
      kind: "failed",
      reason: "base-moved",
      transient: true,
    });
    const failed = build({ prepare: false });
    assert.deepEqual(await failed.turns.ask({ kind: "build" }), {
      kind: "failed",
      reason: "build-prepare-failed",
      transient: true,
    });
  });

  it("throws when a process remains and resumes kept work", async () => {
    const state = build();
    state.w.agents.script(() => ({ finalMessage: "answer", processLeft: true }));
    assert.deepEqual(await state.turns.ask({ kind: "build" }), {
      kind: "failed",
      reason: "process-left",
      transient: true,
    });
    await assert.rejects(state.turns.commit(), TransientError);
    await state.turns.close();
    const resumed = build();
    assert.equal(await resumed.turns.resume("work-1"), true);
    assert.equal(resumed.calls.acquire, 1);
    await resumed.turns.close();
  });

  it("uses the fixer's pending diff scan for the secret gate", async () => {
    const state = build({
      scanPush: () => ({ push: false, reason: "secret-found", what: "", why: "", actions: [] }),
    });
    state.w.agents.script(() => ({ finalMessage: "answer" }));
    await state.turns.ask({ kind: "build" });
    assert.equal(await state.turns.holdsSecret("c".repeat(40)), true);
    await state.turns.close();
  });

  it("lets the watch stop pass through as PlanStoppedError", async () => {
    const state = build({ checkStop: () => Promise.resolve("label-gone") });
    state.w.agents.script(async () => {
      await state.w.harness.store.enqueue({
        ...state.w.harness.jobFor("run.build-look", state.w.pr, { repoKey: "octo-org/widgets" }),
        threadKey: KEY,
      });
      state.w.clock.advance(RUN_LOOK_MS);
      await settled();
      return { ok: false, failure: { class: "failed" }, finalMessage: "" };
    });
    await assert.rejects(
      state.turns.ask({ kind: "build" }),
      (error) => error instanceof PlanStoppedError && error.reason === "label-gone",
    );
    await state.turns.close();
  });
});
