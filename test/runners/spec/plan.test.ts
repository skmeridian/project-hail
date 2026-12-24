import assert from "node:assert/strict";
import { join } from "node:path";
import { describe, it } from "node:test";

import { planEnv, planLaunch } from "../../../src/runners/spec/plan.js";
import { parseAdapterSpec } from "../../../src/runners/spec/schema.js";
import { apiKey, exampleSpec, request } from "./example.js";

const spec = parseAdapterSpec(exampleSpec);

describe("planLaunch", () => {
  it("builds the argument array in spec order and drops groups with no value", () => {
    const plan = planLaunch(spec, "example-agent", request());
    assert.equal(plan.command, "example-agent");
    assert.deepEqual(plan.args, [
      "run",
      "--json",
      "--tools",
      join("scratch", "tools.json"),
      "--mode",
      "read",
      "--cd",
      "workspace",
      "--last",
      join("scratch", "last.txt"),
      "--prompt-file",
      join("scratch", "prompt.md"),
    ]);
    assert.equal(plan.stdin, undefined);
  });

  it("adds model, mapped effort, profile and auth arguments", () => {
    const plan = planLaunch(
      spec,
      "example-agent",
      request({ model: "example-model", effort: "max", profile: "workspace-write", auth: apiKey }),
    );
    assert.deepEqual(plan.args.slice(2, 5), ["--model", "example-model", "--effort=high"]);
    assert.ok(plan.args.includes("write"));
    assert.ok(plan.args.includes("--no-login"));
    assert.equal(planLaunch(spec, "x", request({ effort: "low" })).args[2], "--effort=low");
  });

  it("writes the prompt to a file and never puts it on the command line", () => {
    const prompt = "--dangerous {model} {profile}\n$(reboot)";
    const plan = planLaunch(spec, "example-agent", request({ prompt }));
    assert.ok(plan.args.every((arg) => !arg.includes("dangerous")));
    assert.deepEqual(plan.files, [
      { path: "tools.json", content: '{"servers":{}}' },
      { path: "prompt.md", content: prompt },
    ]);
  });

  it("passes a prompt argument as exactly one element, without re-expanding it", () => {
    const viaArg = parseAdapterSpec({
      ...exampleSpec,
      prompt: { via: "arg" },
      args: [["run"], ["--model", "{model}"], ["{prompt}"]],
    });
    const prompt = "say {model} --flag\nsecond line";
    const plan = planLaunch(viaArg, "example-agent", request({ prompt, model: "m" }));
    assert.deepEqual(plan.args, ["run", "--model", "m", prompt]);
  });

  it("delivers a stdin prompt on stdin", () => {
    const viaStdin = parseAdapterSpec({
      ...exampleSpec,
      prompt: { via: "stdin" },
      args: [["run"]],
    });
    const plan = planLaunch(viaStdin, "example-agent", request());
    assert.equal(plan.stdin, "Review the quoted diff.");
  });

  it("refuses a profile or an auth mode the adapter does not offer", () => {
    const narrow = parseAdapterSpec({
      ...exampleSpec,
      profiles: { "read-only": { enforcement: "tool-policy" } },
      auth: { subscription: {} },
    });
    assert.throws(
      () => planLaunch(narrow, "x", request({ profile: "workspace-write" })),
      /does not offer the "workspace-write" profile/u,
    );
    assert.throws(() => planLaunch(narrow, "x", request({ auth: apiKey })), /"api-key" auth mode/u);
  });
});

describe("planEnv", () => {
  it("subscription: passes the config home through and strips every API-key variable", () => {
    const env = planEnv(spec, request());
    assert.deepEqual(env.inherit, ["EXAMPLE_HOME", "EXAMPLE_SESSION"]);
    assert.deepEqual(env.strip, ["EXAMPLE_API_KEY", "EXAMPLE_ALT_KEY"]);
    assert.deepEqual(env.set, {});
  });

  it("subscription: a key variable is stripped even when something asks to inherit it", () => {
    const env = planEnv(
      spec,
      request({
        auth: {
          mode: "subscription",
          apiKeyEnv: ["OTHER_KEY"],
          passthroughEnv: ["OTHER_KEY", "HTTPS_PROXY"],
        },
      }),
    );
    assert.deepEqual(env.inherit, ["EXAMPLE_HOME", "EXAMPLE_SESSION", "HTTPS_PROXY"]);
    assert.ok(env.strip.includes("OTHER_KEY"));
  });

  it("api-key: inherits only the named variables and isolates the config home", () => {
    const env = planEnv(spec, request({ auth: apiKey }));
    assert.deepEqual(env.inherit, ["EXAMPLE_API_KEY"]);
    assert.deepEqual(env.strip, ["EXAMPLE_ALT_KEY"]);
    assert.deepEqual(env.set, { EXAMPLE_HOME: join("scratch", "home") });
    const plan = planLaunch(spec, "x", request({ auth: apiKey }));
    assert.deepEqual(plan.files?.at(-1), { path: "home/.keep", content: "" });
  });

  it("api-key with no variable named gives the child no credential at all", () => {
    const env = planEnv(spec, request({ auth: { mode: "api-key" } }));
    assert.deepEqual(env.inherit, []);
    assert.deepEqual(env.strip, ["EXAMPLE_API_KEY", "EXAMPLE_ALT_KEY"]);
  });

  it("expands scratch paths in fixed values and leaves other brace text alone", () => {
    const withSet = parseAdapterSpec({
      ...exampleSpec,
      auth: {
        subscription: { set: { EXAMPLE_DATA: "{scratch:data}", EXAMPLE_FMT: "{model}-{x}" } },
      },
    });
    assert.deepEqual(planEnv(withSet, request()).set, {
      EXAMPLE_DATA: join("scratch", "data"),
      EXAMPLE_FMT: "{model}-{x}",
    });
    assert.throws(
      () =>
        parseAdapterSpec({
          ...exampleSpec,
          auth: { subscription: { set: { EXAMPLE_DATA: "{scratch:../../etc}" } } },
        }),
      /must stay inside scratch/u,
    );
  });

  it("adds the profile's fixed environment", () => {
    const env = planEnv(spec, request({ profile: "workspace-write" }));
    assert.deepEqual(env.set, { EXAMPLE_WRITE: "1" });
  });
});
