import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";

import { parse as parseYaml } from "yaml";

import { agent as agentSchema } from "../../../src/config/schema/agents.js";

import { directRunnerFromSettings } from "../../../src/runners/direct/config.js";
import type { DirectAgentSettings } from "../../../src/runners/direct/config.js";
import { createDirectRunner } from "../../../src/runners/direct/runner.js";
import { FakeProcessHost } from "./fakes.js";

const local: DirectAgentSettings = {
  api: "openai-compatible",
  base_url: "http://localhost:11434/v1",
  model: "example-model",
  mode: "single-shot",
  auth: { mode: "api-key" },
};

describe("direct runner settings", () => {
  it("maps a local OpenAI-compatible agent to options and keyless auth", () => {
    const mapped = directRunnerFromSettings("local-review", {
      ...local,
      max_output_tokens: 2048,
      repair: "answer-only",
      max_tokens_field: "max_tokens",
      extra_body: { options: { num_ctx: 8192 } },
      // A parsed configuration may carry explicit undefined for what was left out.
      effort: undefined,
      local: undefined,
    });
    assert.deepEqual(mapped, {
      options: {
        id: "local-review",
        provider: {
          kind: "openai-compatible",
          baseUrl: "http://localhost:11434/v1",
          extraBody: { options: { num_ctx: 8192 } },
          maxTokensField: "max_tokens",
        },
        mode: "single-shot",
        model: "example-model",
        repair: "answer-only",
        maxOutputTokens: 2048,
      },
      auth: { mode: "api-key" },
    });
  });

  it("maps a hosted Anthropic agent and names the key variable, never a value", () => {
    const { options, auth } = directRunnerFromSettings("hosted-review", {
      api: "anthropic-messages",
      model: "example-model",
      mode: "single-shot",
      auth: { mode: "api-key", api_key_env: ["EXAMPLE_API_KEY"] },
      effort: "high",
      send_effort: true,
      local: false,
      api_version: "2023-06-01",
    });
    assert.deepEqual(options.provider, {
      kind: "anthropic",
      sendEffort: true,
      apiVersion: "2023-06-01",
    });
    assert.equal(options.effort, "high");
    assert.equal(options.local, false);
    assert.deepEqual(auth, { mode: "api-key", apiKeyEnv: ["EXAMPLE_API_KEY"] });
  });

  it("turns repair off for zero repair turns and never promises more than one", () => {
    assert.equal(
      directRunnerFromSettings("r", { ...local, repair_turns: 0 }).options.repair,
      "off",
    );
    assert.equal(
      directRunnerFromSettings("r", { ...local, repair_turns: 1 }).options.repair,
      "continue",
    );
    assert.equal(
      directRunnerFromSettings("r", { ...local, repair_turns: 2 }).options.repair,
      "continue",
    );
    assert.equal(directRunnerFromSettings("r", local).options.repair, "continue");
  });

  it("builds a tool-loop runner whose host follows the settings and the request's profile", async () => {
    const processHost = new FakeProcessHost({ stdout: ["done"] });
    const { options } = directRunnerFromSettings(
      "local-fix",
      {
        ...local,
        mode: "tool-loop",
        tools: {
          commands: [
            ["git", "commit"],
            ["pnpm", "test"],
          ],
          max_turns: 12,
          max_total_tokens: 50_000,
        },
      },
      { processHost, commandEnv: { PATH: "bin" } },
    );
    assert.equal(options.mode, "tool-loop");
    assert.deepEqual(options.toolLimits, { maxTurns: 12, maxTotalTokens: 50_000 });
    assert.deepEqual(createDirectRunner(options).profiles, {
      "read-only": "tool-policy",
      "workspace-write": "tool-policy",
    });

    const write = options.toolHost?.({ cwd: process.cwd(), profile: "workspace-write" });
    assert.deepEqual(write?.commands, ["git commit", "pnpm test"]);
    await write?.runCommand({ command: "pnpm", args: ["test"] }, new AbortController().signal);
    assert.deepEqual(processHost.spawned[0]?.env, { PATH: "bin" });

    const read = options.toolHost?.({ cwd: process.cwd(), profile: "read-only" });
    assert.deepEqual([read?.canWrite, read?.commands], [false, []]);
  });

  it("ignores tool settings in single-shot mode, which has no tools", () => {
    const { options } = directRunnerFromSettings("r", { ...local, tools: { max_turns: 5 } });
    assert.equal(options.toolHost, undefined);
    assert.equal(options.toolLimits, undefined);
    assert.deepEqual(createDirectRunner(options).profiles, { "read-only": "sandboxed" });
  });

  it("rejects what the runner cannot honour", () => {
    const { base_url: _unused, ...noUrl } = local;
    void _unused;
    assert.throws(() => directRunnerFromSettings("r", noUrl), /base_url is required/u);
    assert.throws(
      () => directRunnerFromSettings("r", { ...local, auth: { mode: "subscription" } }),
      /only auth mode api-key/u,
    );
    assert.throws(
      () =>
        directRunnerFromSettings("r", {
          ...local,
          auth: { mode: "api-key", api_key_env: ["A_KEY", "B_KEY"] },
        }),
      /at most one/u,
    );
    assert.throws(
      () =>
        directRunnerFromSettings("r", { ...local, mode: "tool-loop", tools: { commands: [[]] } }),
      /must start with a command/u,
    );
    assert.throws(
      () => directRunnerFromSettings("r", { ...local, api_version: "2023-06-01" }),
      /applies to anthropic-messages/u,
    );
    assert.throws(
      () =>
        directRunnerFromSettings("r", {
          ...local,
          api: "anthropic-messages",
          system_role: "developer",
        }),
      /apply to openai-compatible/u,
    );
  });
});

describe("direct runner settings and the configuration schema", () => {
  it("accepts every direct agent of the example file as the schema parses it", () => {
    const file = path.join(process.cwd(), "examples", "open-models.yaml");
    const example = parseYaml(fs.readFileSync(file, "utf8")) as { agents: Record<string, unknown> };
    const ids = Object.keys(example.agents);
    assert.deepEqual(ids, ["local-review", "local-fix", "hosted-fix", "hosted-review"]);
    for (const id of ids) {
      const parsed = agentSchema.parse(example.agents[id]);
      assert.equal(parsed.type, "direct");
      if (parsed.type !== "direct") continue;
      // No cast: the schema's output type is assignable to the runner's settings type.
      const { options, auth } = directRunnerFromSettings(id, parsed);
      const runner = createDirectRunner(options);
      assert.equal(runner.id, id);
      assert.equal(runner.local, id.startsWith("local-"));
      assert.equal(auth.apiKeyEnv === undefined, id.startsWith("local-"));
      assert.equal(options.toolHost !== undefined, parsed.mode === "tool-loop");
    }
  });
});
