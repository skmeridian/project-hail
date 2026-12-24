import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { parseAdapterSpec } from "../../../src/runners/spec/schema.js";
import type { AdapterSpecInput } from "../../../src/runners/spec/schema.js";
import { exampleSpec } from "./example.js";

function rejects(change: (spec: Record<string, unknown>) => void, message: RegExp): void {
  const spec = structuredClone(exampleSpec) as Record<string, unknown>;
  change(spec);
  assert.throws(() => parseAdapterSpec(spec), message);
}

describe("adapter spec schema", () => {
  it("accepts the example and fills defaults", () => {
    const spec = parseAdapterSpec(exampleSpec);
    assert.equal(spec.local, false);
    assert.equal(spec.prompt.file, "prompt.md");
    assert.deepEqual(spec.auth.subscription?.args, []);
    assert.equal(spec.failures[2]?.self_exited_only, true);
  });

  it("rejects unknown keys so a typo is never a silently ignored setting", () => {
    rejects((spec) => (spec["comand"] = "x"), /Unrecognized key/u);
  });

  it("names every problem in one error", () => {
    const bad = { ...exampleSpec, command: "", args: [["{nope}"]] };
    assert.throws(
      () => parseAdapterSpec(bad, "spec for x"),
      (error: unknown) => {
        assert.ok(error instanceof TypeError);
        assert.match(error.message, /^Invalid spec for x: /u);
        assert.match(error.message, /command/u);
        assert.match(error.message, /unknown placeholder \{nope\}/u);
        return true;
      },
    );
  });

  it("requires a profile and an auth mode", () => {
    rejects((spec) => (spec["profiles"] = {}), /at least one profile/u);
    rejects((spec) => (spec["auth"] = { api_key_env: [] }), /at least one auth mode/u);
  });

  it("keeps scratch files inside the scratch directory", () => {
    for (const path of ["../x", "/etc/x", "C:\\x", "a/../../x", ""]) {
      rejects((spec) => (spec["files"] = { tools: { path, content: "" } }), /inside the scratch/u);
    }
    rejects((spec) => (spec["args"] = [["{scratch:../up}"]]), /inside scratch/u);
  });

  it("checks placeholders against how the prompt is delivered", () => {
    rejects((spec) => (spec["args"] = [["{prompt}"]]), /only available with `prompt.via: arg`/u);
    rejects((spec) => (spec["prompt"] = { via: "stdin" }), /\{prompt_file\} is only available/u);
    rejects((spec) => (spec["args"] = [["{file:missing}"]]), /not declared under `files`/u);
    rejects((spec) => (spec["args"] = [["--x={profile}"]]), /must be a whole argument/u);
  });

  it("rejects a pattern that does not compile, before any run", () => {
    rejects(
      (spec) => (spec["failures"] = [{ class: "auth", pattern: "(" }]),
      /not a valid regular expression/u,
    );
    rejects((spec) => (spec["failures"] = [{ pattern: "x" }]), /needs `class` or `by_capture`/u);
  });

  it("requires a config home variable before isolating it", () => {
    const spec: AdapterSpecInput = {
      ...exampleSpec,
      auth: { "api-key": { isolate_config_home: true } },
    };
    assert.throws(() => parseAdapterSpec(spec), /needs `auth.config_home_env`/u);
  });

  it("treats brace text that is not a placeholder as literal", () => {
    const spec = parseAdapterSpec({ ...exampleSpec, args: [['{"a":1}', "{A}", "x{}"]] });
    assert.deepEqual(spec.args, [['{"a":1}', "{A}", "x{}"]]);
  });
});
