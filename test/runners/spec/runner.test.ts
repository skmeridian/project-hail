import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { createCliRunner } from "../../../src/runners/spec/runner.js";
import { apiKey, exampleSpec, exit, request } from "./example.js";

describe("createCliRunner", () => {
  it("declares what the spec offers", () => {
    const runner = createCliRunner(exampleSpec, { id: "example" });
    assert.equal(runner.family, "cli");
    assert.equal(runner.id, "example");
    assert.deepEqual(runner.profiles, {
      "read-only": "tool-policy",
      "workspace-write": "prompt-only",
    });
    assert.deepEqual(runner.authModes, ["subscription", "api-key"]);
    assert.equal(runner.local, false);
    assert.equal("probe" in runner, false);
  });

  it("splices a spec option in by its default and lets a runner switch it", () => {
    const spec = {
      ...exampleSpec,
      options: {
        strict: { default: true, args: ["--strict", "{cwd}"] },
        trace: { default: false, args: ["--trace"] },
      },
      args: [["run"], ["{option:strict}"], ["{option:trace}"], ["{profile}"]],
    };
    const plan = (options?: Record<string, boolean>) =>
      createCliRunner(spec, { id: "example", ...(options === undefined ? {} : { options }) }).plan(
        request(),
      ).args;
    assert.deepEqual(plan(), ["run", "--strict", "workspace", "--mode", "read"]);
    assert.deepEqual(plan({ strict: false, trace: true }), ["run", "--trace", "--mode", "read"]);
    assert.throws(
      () => createCliRunner(spec, { id: "example", options: { typo: true } }),
      /sets an option "typo" its adapter does not declare/u,
    );
  });

  it("rejects an option that is undeclared, shares a group or is not a whole argument", () => {
    const bad = (args: string[][]) => () =>
      createCliRunner(
        { ...exampleSpec, options: { strict: { default: true, args: ["--strict"] } }, args },
        { id: "broken" },
      );
    assert.throws(bad([["{option:missing}"], ["{profile}"]]), /not declared under `options`/u);
    assert.throws(bad([["run", "{option:strict}"], ["{profile}"]]), /a group of its own/u);
    assert.throws(bad([["--x={option:strict}"], ["{profile}"]]), /must be a whole argument/u);
  });

  it("rejects an invalid spec at construction, naming the runner", () => {
    assert.throws(
      () => createCliRunner({ ...exampleSpec, command: "" }, { id: "broken" }),
      /Invalid adapter spec for "broken"/u,
    );
  });

  it("applies installation overrides: command, defaults and real enforcement", () => {
    const runner = createCliRunner(exampleSpec, {
      id: "example",
      command: "bin/example-agent",
      defaults: { model: "default-model", effort: "max" },
      enforcement: { "read-only": "prompt-only" },
    });
    assert.equal(runner.profiles["read-only"], "prompt-only");
    const plan = runner.plan(request());
    assert.equal(plan.command, "bin/example-agent");
    assert.deepEqual(plan.args.slice(2, 5), ["--model", "default-model", "--effort=high"]);
    const own = runner.plan(request({ model: "request-model", auth: apiKey }));
    assert.equal(own.args[3], "request-model");
    assert.throws(
      () =>
        createCliRunner(
          { ...exampleSpec, profiles: { "read-only": { enforcement: "sandboxed" } } },
          { id: "example", enforcement: { "workspace-write": "sandboxed" } },
        ),
      /no "workspace-write" profile/u,
    );
  });

  it("gives each run a fresh parser and classifies through the spec", () => {
    const runner = createCliRunner(exampleSpec, { id: "example" });
    const plan = runner.plan(request());
    const first = runner.parser(request(), plan);
    first.onStdout(JSON.stringify({ type: "done", answer: "first" }));
    const second = runner.parser(request(), plan);
    assert.equal(second.finish(exit()).finalMessage, "");
    const verdict = runner.classify(exit({ stderr: "request failed (status 401)" }));
    assert.equal(verdict.class, "auth");
  });

  it("probes through the injected function only, with the spec's version arguments", async () => {
    const calls: unknown[] = [];
    const runner = createCliRunner(exampleSpec, {
      id: "example",
      probe: (command, args) => {
        calls.push([command, args]);
        return Promise.resolve({ ok: true, version: "1.2.3" });
      },
    });
    assert.deepEqual(await runner.probe?.(), { ok: true, version: "1.2.3" });
    assert.deepEqual(calls, [["example-agent", ["--version"]]]);
  });
});

describe("agent_git_hooks", () => {
  it("defaults to off and accepts repo only when every profile is sandboxed", () => {
    assert.equal(createCliRunner(exampleSpec, { id: "example" }).agentGitHooks, "off");
    assert.throws(
      () => createCliRunner(exampleSpec, { id: "example", agentGitHooks: "repo" }),
      /agent_git_hooks.*sandboxed/u,
    );
    const levels = Object.fromEntries(
      Object.keys(createCliRunner(exampleSpec, { id: "example" }).profiles).map((name) => [
        name,
        "sandboxed",
      ]),
    );
    const sandboxed = createCliRunner(exampleSpec, {
      id: "example",
      enforcement: levels,
      agentGitHooks: "repo",
    });
    assert.equal(sandboxed.agentGitHooks, "repo");
    assert.throws(
      () => createCliRunner(exampleSpec, { id: "example", agentGitHooks: "on" as "repo" }),
      TypeError,
    );
  });
});
