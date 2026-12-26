import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { ENFORCEMENT_RANK, satisfiesEnforcement } from "../../src/runners/types.js";
import type {
  AgentExecutor,
  AgentRunner,
  AssignmentDecision,
  AssignmentInput,
} from "../../src/runners/types.js";
import type {
  InProcessRunner,
  ProcessHost,
  RunRequest,
  RunResult,
  Runner,
} from "../../src/runners/types.js";
import type { RunnerAuth, RunnerRegistry, SpawnedProcess } from "../../src/runners/types.js";

const subscription: RunnerAuth = {
  mode: "subscription",
  apiKeyEnv: ["EXAMPLE_API_KEY"],
  configHomeEnv: "EXAMPLE_HOME",
};
const apiKey: RunnerAuth = { mode: "api-key", apiKeyEnv: ["EXAMPLE_API_KEY"] };

function request(auth: RunnerAuth): RunRequest {
  return {
    runId: "run-1",
    threadKey: "octo-org/widgets#7",
    role: "review",
    profile: "read-only",
    cwd: "workspace",
    prompt: "Review the quoted diff.",
    auth,
    timeoutMs: 60_000,
    scratchDir: "scratch",
  };
}

const cli: AgentRunner = {
  family: "cli",
  id: "example-cli",
  profiles: { "read-only": "tool-policy", "workspace-write": "prompt-only" },
  authModes: ["subscription", "api-key"],
  defaults: {},
  local: false,
  plan: (req) => ({
    command: "example-agent",
    args: ["--print"],
    stdin: req.prompt,
    env:
      req.auth.mode === "subscription"
        ? { inherit: ["EXAMPLE_HOME"], set: {}, strip: [...(req.auth.apiKeyEnv ?? [])] }
        : {
            inherit: [...(req.auth.apiKeyEnv ?? [])],
            set: { EXAMPLE_HOME: req.scratchDir },
            strip: [],
          },
  }),
  parser: () => ({
    onStdout: (line) => [{ kind: "text", text: line }],
    onStderr: (line) => [{ kind: "raw", stream: "stderr", line }],
    finish: (exit) => ({ finalMessage: exit.stdout }),
  }),
  classify: (exit) =>
    exit.timedOut ? { class: "failed", detail: "timed out" } : { class: "capacity" },
};

const direct: InProcessRunner = {
  family: "in-process",
  id: "example-local",
  profiles: { "read-only": "sandboxed" },
  authModes: ["api-key"],
  defaults: {},
  local: true,
  run: (_req, context) => {
    context.emit({ kind: "usage", inputTokens: 10, outputTokens: 2 });
    context.emit({ kind: "final", text: "done" });
    return Promise.resolve({ finalMessage: "done", usage: { inputTokens: 10, outputTokens: 2 } });
  },
  classify: () => ({ class: "capacity", detail: "connection refused" }),
};

describe("runner contracts", () => {
  it("orders enforcement levels", () => {
    assert.ok(ENFORCEMENT_RANK.sandboxed > ENFORCEMENT_RANK["tool-policy"]);
    assert.ok(satisfiesEnforcement("sandboxed", "tool-policy"));
    assert.ok(satisfiesEnforcement("tool-policy", "tool-policy"));
    assert.ok(!satisfiesEnforcement("prompt-only", "tool-policy"));
  });

  it("lets a CLI adapter express both auth modes in its launch plan", () => {
    const sub = cli.plan(request(subscription));
    assert.deepEqual(sub.env.strip, ["EXAMPLE_API_KEY"]);
    assert.deepEqual(sub.env.inherit, ["EXAMPLE_HOME"]);
    const key = cli.plan(request(apiKey));
    assert.deepEqual(key.env.inherit, ["EXAMPLE_API_KEY"]);
    assert.deepEqual(key.env.strip, []);
    assert.equal(key.env.set["EXAMPLE_HOME"], "scratch");
  });

  it("can be satisfied by minimal runners, a process host, an executor and a registry", async () => {
    const runners = new Map<string, Runner>([
      [cli.id, cli],
      [direct.id, direct],
    ]);
    const registry: RunnerRegistry = {
      get: (id) => runners.get(id),
      ids: () => [...runners.keys()],
    };
    const child: SpawnedProcess = {
      pid: undefined,
      onStdoutLine: () => undefined,
      onStderrLine: () => undefined,
      markFinal: () => undefined,
      kill: () => Promise.resolve(),
      exited: Promise.resolve({
        exitCode: null,
        durationMs: 0,
        timedOut: false,
        idleKilled: false,
        postFinalKilled: false,
        aborted: false,
        stdoutTruncated: false,
        launchError: "not found",
      }),
    };
    const host: ProcessHost = {
      spawn: () => child,
      killTree: () => Promise.resolve(false),
      isAlive: () => false,
    };
    const executor: AgentExecutor = {
      run: async (runner, req): Promise<RunResult> => {
        const events: string[] = [];
        const final =
          runner.family === "in-process"
            ? await runner.run(req, {
                emit: (event) => void events.push(event.kind),
                signal: new AbortController().signal,
                fetch,
                secret: () => undefined,
              })
            : { finalMessage: "" };
        return {
          runId: req.runId,
          runner: runner.id,
          role: req.role,
          profile: req.profile,
          model: null,
          ok: final.finalMessage !== "",
          failure: { class: final.finalMessage === "" ? "launch" : "none" },
          exitCode: null,
          finalMessage: final.finalMessage,
          durationMs: 0,
          timedOut: false,
          idleKilled: false,
          postFinalKilled: false,
          usage: {
            inputTokens: 10,
            outputTokens: 2,
            estimated: events.includes("usage") ? false : true,
          },
        };
      },
    };
    const local = registry.get("example-local");
    assert.ok(local !== undefined);
    const result = await executor.run(local, request(apiKey));
    assert.equal(result.ok, true);
    assert.equal(result.usage.estimated, false);
    assert.equal(
      (await host.spawn({ command: "x", args: [], cwd: ".", env: {} }).exited).launchError,
      "not found",
    );
    assert.deepEqual(registry.ids(), ["example-cli", "example-local"]);
  });

  it("types assignment input and every decision", () => {
    const input: AssignmentInput = {
      assignment: {
        role: "review",
        profile: "read-only",
        runners: ["example-cli", "example-local"],
        rotateEveryRounds: 2,
        failover: ["example-local"],
        minEnforcement: "tool-policy",
      },
      turns: ["example-cli", "example-cli"],
      breakers: [
        {
          scope: "runner",
          scopeId: "example-cli",
          reason: "usage-exhausted",
          openedAt: new Date(0),
          until: null,
          nextProbeAt: null,
          detail: {},
        },
      ],
      enforcement: { "example-cli": "tool-policy", "example-local": "sandboxed" },
    };
    const decisions: AssignmentDecision[] = [
      {
        kind: "run",
        runnerId: "example-local",
        turnOf: "example-cli",
        failoverFrom: "example-cli",
      },
      { kind: "paused", reason: "all-runners-paused" },
      { kind: "halt", reason: "no runner satisfies tool-policy" },
    ];
    assert.equal(input.breakers.length, 1);
    assert.deepEqual(
      decisions.map((decision) => decision.kind),
      ["run", "paused", "halt"],
    );
  });
});
