import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { parse as parseYaml } from "yaml";

import { createCliRunner } from "../../../src/runners/spec/runner.js";
import type { AgentRunner } from "../../../src/runners/types.js";
import { exit, replay, request, withKey } from "./support.js";

const dir = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
  "..",
  "examples",
  "adapters",
);
const read = (file: string): string => readFileSync(path.join(dir, file), "utf8");
const load = (file: string): AgentRunner => createCliRunner(parseYaml(read(file)), { id: "gamma" });

describe("examples/adapters", () => {
  const files = readdirSync(dir).filter((name) => name.endsWith(".yaml"));

  for (const file of files) {
    it(`${file} loads and says how far it was checked`, () => {
      assert.match(read(file), /ILLUSTRATION ONLY/u);
      assert.match(read(file), /WRITTEN FROM DOCUMENTATION|TRIED ON \d{4}-\d{2}-\d{2}/u);
      // An example claims no more than that the agent is told.
      assert.deepEqual(load(file).profiles, {
        "read-only": "prompt-only",
        "workspace-write": "prompt-only",
      });
    });
  }
});

describe("examples/adapters/grok.yaml", () => {
  const runner = load("grok.yaml");

  it("gives a read-only run only read tools and keeps the prompt off the command line", () => {
    const plan = runner.plan(request({ prompt: "UNIQUE-PROMPT-TEXT" }));
    const at = plan.args.indexOf("--tools");
    assert.equal(plan.args[at + 1], "read_file,grep,list_dir");
    assert.equal(plan.args[plan.args.indexOf("--deny") + 1], "MCPTool");
    assert.ok(!plan.args.includes("--always-approve"));
    assert.ok(plan.args.every((arg) => !arg.includes("UNIQUE-PROMPT-TEXT")));
    assert.ok(plan.files?.some((file) => file.content === "UNIQUE-PROMPT-TEXT"));
  });

  it("strips the API key in subscription mode and passes only that key in api-key mode", () => {
    assert.deepEqual(runner.plan(request()).env.strip, ["XAI_API_KEY"]);
    const keyed = runner.plan(request({ auth: withKey("XAI_API_KEY") })).env;
    assert.deepEqual(keyed.inherit, ["XAI_API_KEY"]);
    assert.ok("GROK_HOME" in keyed.set);
  });

  it("reads the answer from the result line, and an error result is no answer", () => {
    const result = { type: "result", num_turns: 1, usage: { input_tokens: 5, output_tokens: 2 } };
    const text = { type: "assistant", message: { content: [{ type: "text", text: "Reading." }] } };
    const good = replay(runner, [text, { ...result, is_error: false, result: "All read." }]);
    assert.equal(good.finalMessage, "All read.");
    const bad = replay(runner, [
      text,
      { ...result, subtype: "error_during_execution", is_error: true, errors: ["cancelled"] },
    ]);
    assert.equal(bad.finalMessage, "");
  });

  it("counts cached input, which the command line reports on its own", () => {
    const usage = {
      input_tokens: 40,
      output_tokens: 7,
      cache_creation_input_tokens: 0,
      cache_read_input_tokens: 60,
    };
    const run = replay(runner, [{ type: "result", num_turns: 2, result: "Done.", usage }]);
    assert.deepEqual(
      run.events.find((event) => event.kind === "usage"),
      { kind: "usage", inputTokens: 100, outputTokens: 7, cachedInputTokens: 60, turns: 2 },
    );
  });

  it("lets a write run edit only the checkout, outside git's directory, and commit", () => {
    const { args } = runner.plan(request({ profile: "workspace-write" }));
    const valuesOf = (flag: string) => args.filter((_, index) => args[index - 1] === flag);
    assert.deepEqual(valuesOf("--allow"), [
      "Edit(workspace/**)",
      "Write(workspace/**)",
      "Bash(git add *)",
      "Bash(git commit *)",
      "Bash(git rev-parse *)",
    ]);
    assert.deepEqual(valuesOf("--deny"), ["MCPTool", "Edit(**/.git/**)", "Write(**/.git/**)"]);
    assert.ok(!args.includes("--always-approve"));
  });

  it("says why a run failed, without repeating the command the agent tried", () => {
    const failed = (error: string) =>
      runner.classify(
        exit({ stdout: JSON.stringify({ type: "result", is_error: true, errors: [error] }) }),
      );
    assert.deepEqual(failed("Couldn't set model 'example-model': unknown model id"), {
      class: "failed",
      detail: "Couldn't set model",
    });
    const stderr = "permission required: Execute `npm test` was not run";
    assert.deepEqual(runner.classify(exit({ exitCode: 0, stderr })), {
      class: "failed",
      detail: "permission required:",
    });
  });

  it("recognises a used-up allowance, on stderr and in the result line", () => {
    const text =
      'Internal error: {\n  "message": "API error (status 402 Payment Required): balance exhausted",\n  "http_status": 402\n}';
    const result = JSON.stringify({ type: "result", is_error: true, errors: [text] });
    assert.equal(runner.classify(exit({ stdout: result })).class, "usage-exhausted");
    assert.equal(runner.classify(exit({ stderr: `Error: ${text}` })).class, "usage-exhausted");
    const other = text.replaceAll("402", "500");
    assert.equal(runner.classify(exit({ stderr: `Error: ${other}` })).class, "failed");
  });

  it("classifies a missing sign-in, and an unknown failure as plain `failed`", () => {
    assert.equal(runner.classify(exit({ stderr: "Error: Not signed in" })).class, "auth");
    assert.equal(runner.classify(exit({ stderr: "the allowance is gone" })).class, "failed");
  });
});
