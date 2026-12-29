import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { it } from "node:test";

import { createBuildCheckPorts } from "../../../src/pipeline/handlers/buildCheckPorts.js";
import { createBuildTurns } from "../../../src/pipeline/handlers/buildTurn.js";
import { runBuild } from "../../../src/pipeline/handlers/buildRun.js";
import type { StoredBuildAnswer } from "../../../src/pipeline/handlers/buildRun.js";
import { checkBuild } from "../../../src/pipeline/handlers/buildCheck.js";
import { agentStepDeps } from "../../../src/pipeline/handlers/ports.js";
import { answer, world } from "../../pipeline/handlers/support.js";
import { checkoutsRig } from "./checkouts.support.js";

const NONCE = "build-integration-1234";
const TEST_FILE = "test/widget.test.js";
const rig = checkoutsRig();

it("runs and saves a real build checkout, then resumes its kept work after a crash before checks", async () => {
  const agent = world();
  const threadKey = "octo-org/widgets#issue-21";
  const ctx = agent.context("run.build-look");
  const buildCtx = { ...ctx, job: { ...ctx.job, threadKey } };
  const composed = await rig.compose(undefined, (target) => ({
    isHarness: () => false,
    at: (commit) =>
      Promise.resolve({
        outcome:
          target.test === TEST_FILE && commit === target.base
            ? { kind: "failed", testsRun: 1 }
            : { kind: "passed", testsRun: 1 },
        harnessChanged: false,
      }),
  }));
  const repoRequest = await rig.requestFor();
  const baseSha = await rig.remoteHead("main");
  const request = {
    repo: repoRequest.pull.ref.repo,
    threadKey,
    baseSha,
    defaultBranch: "main",
    issue: 21,
    round: 1,
    jobId: buildCtx.job.id,
    planDigest: "plan-integration",
    signal: buildCtx.signal,
  };
  const issuePrompt = {
    issue: { title: "Add a widget", description: "", comments: [] },
    template: "# Builder",
    maxDataChars: 20_000,
    nonce: NONCE,
    plan: {
      change: "Add a widget",
      files: ["src/widget.js", TEST_FILE],
      test: { file: TEST_FILE, name: "widget works" },
      estimatedLines: 4,
    },
  };
  const role = agent.agent.settings?.review;
  assert.ok(role);
  const answerState: { value: StoredBuildAnswer | null } = { value: null };
  let shouldCrash = true;
  let turnsAsked = 0;

  const nextRun = () => {
    const turns = createBuildTurns({
      deps: agentStepDeps(agent.deps),
      ctx: buildCtx,
      repo: request.repo,
      request,
      checkouts: composed.buildCheckouts,
      settings: {
        ...role,
        assignment: { ...role.assignment, role: "build", profile: "workspace-write" },
      },
      labels: [],
      turns: [],
      nonce: NONCE,
      prompt: issuePrompt,
      checkStop: () => Promise.resolve(null),
      onTurn: () => Promise.resolve(),
      scanPush: () => ({ push: true }),
    });
    const rawAnswer = answer(() => ({
      outcome: "built",
      completion: "full",
      summary: "Added the widget and its test.",
      tests: [{ file: TEST_FILE, name: "widget works", needsAddedModule: false }],
      leftOut: [],
    }));
    if (turnsAsked === 0) {
      agent.agents.script(async (_runner, run) => {
        turnsAsked += 1;
        await mkdir(path.join(run.cwd, "src"), { recursive: true });
        await mkdir(path.join(run.cwd, "test"), { recursive: true });
        await writeFile(path.join(run.cwd, "src", "widget.js"), "export const widget = true;\n");
        await writeFile(
          path.join(run.cwd, TEST_FILE),
          "import { widget } from '../src/widget.js';\nif (!widget) throw new Error('missing');\n",
        );
        return rawAnswer(_runner, run);
      });
    }
    return {
      turns,
      run: () =>
        runBuild(
          { nonce: NONCE, corrections: 0, planTest: null },
          {
            ...turns,
            began: () => Promise.resolve(),
            notBegun: () => Promise.resolve(),
            stored: () => Promise.resolve(answerState.value),
            storeAnswer: (value) => {
              answerState.value = value;
              return Promise.resolve();
            },
            checkStop: () => Promise.resolve(null),
            check: async (commit, tests) => {
              const checkout = await turns.checkout();
              if (shouldCrash) {
                shouldCrash = false;
                throw new Error("crash before host checks");
              }
              return checkBuild(
                createBuildCheckPorts({
                  checkout,
                  rules: { labels: [], paths: [], words: [] },
                  approval: null,
                  planDigest: request.planDigest,
                  planText: "Add the widget.",
                  labels: () => Promise.resolve({ ok: true, value: [] }),
                  isTestFile: () => true,
                  neverDocumentation: [],
                  maxChangedLines: 100,
                  signal: request.signal,
                }),
                commit,
                tests,
              );
            },
            save: async (commit) => (await turns.checkout()).save(commit, "Widget (#7)"),
          },
        ),
    };
  };

  const first = nextRun();
  await assert.rejects(first.run(), /crash before host checks/u);
  assert.equal(turnsAsked, 1);
  assert.ok(answerState.value !== null && answerState.value.work !== null);
  const second = nextRun();
  const result = await second.run();
  assert.equal(result.kind, "saved");
  assert.equal(turnsAsked, 1, "recovery reuses the stored answer and kept work");
  if (result.kind === "saved") {
    const restored = await composed.buildCheckouts.restore(request, result.commit);
    assert.ok(restored);
    try {
      assert.equal(
        await readFile(path.join(restored.cwd, "src", "widget.js"), "utf8"),
        "export const widget = true;\n",
      );
      assert.match(await readFile(path.join(restored.cwd, TEST_FILE), "utf8"), /widget/u);
    } finally {
      await restored.release();
    }
  }
});
