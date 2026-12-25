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
      assert.match(read(file), /WRITTEN FROM DOCUMENTATION/u);
      // Nobody has run it, so it claims no more than that the agent is told.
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

  it("classifies a missing sign-in, and an unknown failure as plain `failed`", () => {
    assert.equal(runner.classify(exit({ stderr: "Error: Not signed in" })).class, "auth");
    assert.equal(runner.classify(exit({ stderr: "the allowance is gone" })).class, "failed");
  });
});
