import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { actorOf, parseScope } from "../../src/cli/commands/breaker.js";
import { EXIT_FAILURE, EXIT_USAGE, runCli } from "../../src/cli/run.js";
import { scopeKey } from "../../src/pipeline/budget.js";
import { FakeConfigFiles } from "../fakes/configFiles.js";

async function run(argv: string[], env: Record<string, string>) {
  let text = "";
  const write = (part: string): void => {
    text += part;
  };
  const code = await runCli(["breaker", ...argv], {
    ...{ stdout: write, stderr: write, env, files: new FakeConfigFiles({}), version: "0.0.0" },
    connectDb: () => assert.fail("no database in this test"),
    readMigrations: () => Promise.resolve([]),
  });
  return { code, text };
}

describe("hail breaker", () => {
  it("reads every scope the way the notices print it", () => {
    for (const [scope, scopeId] of [
      ["runner", "hosted"],
      ["repo", "octo-org/widgets"],
      ["repo", "id:42@second"],
      ["thread", "octo-org/widgets#7"],
      ["run", "run-1"],
      ["global", ""],
    ] as const) {
      assert.deepEqual(parseScope(scopeKey(scope, scopeId)), { scope, scopeId });
    }
    for (const text of ["", "hosted", "runner", "runner:", ":x", "global:x", "agent:hosted"]) {
      assert.equal(parseScope(text), null, text);
    }
  });

  it("takes who did it from --by, else from the operating system", () => {
    const env = { USER: "alice" };
    assert.equal(actorOf({ env }, "bob"), "cli:bob");
    assert.equal(actorOf({ env }, undefined), "cli:alice");
    assert.equal(actorOf({ env: { USERNAME: "alice" } }, undefined), "cli:alice");
    assert.equal(actorOf({ env: {} }, undefined), null);
    assert.equal(actorOf({ env }, "a\nb"), null);
  });

  it("refuses a bad scope or an unknown actor before it connects", async () => {
    const bad = await run(["clear", "hosted"], { USER: "alice" });
    assert.equal(bad.code, EXIT_USAGE);
    assert.match(bad.text, /"hosted" is not a scope; use runner:<id>/);
    const nobody = await run(["clear", "runner:hosted"], {});
    assert.equal(nobody.code, EXIT_USAGE);
    assert.match(nobody.text, /--by/);
    const noUrl = await run(["list"], {});
    assert.equal(noUrl.code, EXIT_FAILURE);
    assert.match(noUrl.text, /HAIL_DATABASE_URL is not set/);
  });
});
