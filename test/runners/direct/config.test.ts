import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  directRunnerConfigSchema,
  directRunnerFromConfig,
} from "../../../src/runners/direct/config.js";

describe("direct runner configuration", () => {
  it("maps a local OpenAI-compatible block to options and keyless auth", () => {
    const config = directRunnerConfigSchema.parse({
      provider: "openai-compatible",
      base_url: "http://localhost:11434/v1",
      model: "example-model",
      max_output_tokens: 2048,
      repair: "answer-only",
      max_tokens_field: "max_tokens",
      extra_body: { options: { num_ctx: 8192 } },
    });
    assert.deepEqual(directRunnerFromConfig("local-review", config), {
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
        maxOutputTokens: 2048,
        repair: "answer-only",
      },
      auth: { mode: "api-key" },
    });
  });

  it("maps a hosted Anthropic block and names the key variable, never a value", () => {
    const config = directRunnerConfigSchema.parse({
      provider: "anthropic",
      api_key_env: "EXAMPLE_API_KEY",
      model: "example-model",
      effort: "high",
      send_effort: true,
      local: false,
    });
    const { options, auth } = directRunnerFromConfig("hosted-fix", config);
    assert.deepEqual(options.provider, { kind: "anthropic", sendEffort: true });
    assert.equal(options.effort, "high");
    assert.equal(options.local, false);
    assert.deepEqual(auth, { mode: "api-key", apiKeyEnv: ["EXAMPLE_API_KEY"] });
  });

  it("rejects unknown keys, a missing model and a value where a variable name belongs", () => {
    const base = {
      provider: "openai-compatible",
      base_url: "http://localhost:8000/v1",
      model: "m",
    };
    assert.equal(directRunnerConfigSchema.safeParse(base).success, true);
    assert.equal(directRunnerConfigSchema.safeParse({ ...base, api_key: "x" }).success, false);
    assert.equal(directRunnerConfigSchema.safeParse({ ...base, model: "" }).success, false);
    assert.equal(directRunnerConfigSchema.safeParse({ provider: base.provider }).success, false);
    assert.equal(
      directRunnerConfigSchema.safeParse({ ...base, api_key_env: "not-a-variable-name!" }).success,
      false,
    );
    assert.equal(
      directRunnerConfigSchema.safeParse({ ...base, base_url: "localhost" }).success,
      false,
    );
  });

  it("rejects combinations that belong to the other provider", () => {
    const openai = directRunnerConfigSchema.parse({ provider: "openai-compatible", model: "m" });
    assert.throws(() => directRunnerFromConfig("r", openai), /base_url is required/u);
    const mixed = directRunnerConfigSchema.parse({
      provider: "openai-compatible",
      base_url: "http://localhost:8000/v1",
      model: "m",
      api_version: "2023-06-01",
    });
    assert.throws(() => directRunnerFromConfig("r", mixed), /api_version applies to anthropic/u);
    const anthropic = directRunnerConfigSchema.parse({
      provider: "anthropic",
      model: "m",
      system_role: "developer",
    });
    assert.throws(() => directRunnerFromConfig("r", anthropic), /apply to openai-compatible/u);
  });
});
