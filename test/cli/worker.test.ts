import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { EXIT_FAILURE, EXIT_USAGE, runCli } from "../../src/cli/run.js";
import { FakeConfigFiles } from "../fakes/configFiles.js";
import { testContext } from "./support.js";

const MINIMAL = readFileSync(new URL("../../examples/minimal.yaml", import.meta.url), "utf8");
const ENV = {
  HAIL_APP_ID: "1001",
  HAIL_WEBHOOK_SECRET: "invented-webhook-secret-value",
  HAIL_DATABASE_URL: "postgres://db.invalid/hail?application_name=invented-marker-value",
};

async function worker(argv: readonly string[], yaml = MINIMAL) {
  const { context, out, err } = testContext({
    env: ENV,
    files: new FakeConfigFiles({ "hail.yaml": yaml }),
  });
  const code = await runCli(["worker", "--config", "hail.yaml", ...argv], context);
  for (const value of Object.values(ENV).slice(1)) {
    assert.ok(!(out() + err()).includes(value), "an environment value was printed");
  }
  return { code, out: out(), err: err() };
}

describe("hail worker", () => {
  it("needs a mode, and only a known one", async () => {
    assert.equal((await worker([])).code, EXIT_FAILURE);
    const bad = await worker(["--mode", "sideways"]);
    assert.equal(bad.code, EXIT_USAGE);
    assert.match(bad.err, /--mode must be one of: loop, once, drain/u);
  });

  it("refuses to start without an instance id, naming the setting", async () => {
    const result = await worker(["--mode", "once", "--ephemeral-state"]);
    assert.equal(result.code, EXIT_FAILURE);
    assert.match(result.err, /^hail: worker cannot start: routing\.instance_id is required/u);
    assert.equal(result.out, "", "nothing is logged before the refusal");
  });

  const withInstance = MINIMAL.replace(
    /^version: 1$/mu,
    "version: 1\nrouting:\n  instance_id: hail-a",
  );

  it("refuses to run without durable state unless --ephemeral-state is given", async () => {
    assert.notEqual(withInstance, MINIMAL);
    const result = await worker(["--mode", "once"], withInstance);
    assert.equal(result.code, EXIT_FAILURE);
    assert.match(result.err, /pass --ephemeral-state/u);
  });

  it("refuses --ephemeral-state for a live repository, silently doing nothing else", async () => {
    const result = await worker(["--mode", "once", "--ephemeral-state"], withInstance);
    assert.equal(result.code, EXIT_FAILURE);
    assert.match(result.err, /--ephemeral-state is refused while a served repository is live/u);
    assert.ok(!result.err.includes("WARNING"), "the warning belongs to a run that starts");
  });

  it("reports an invalid configuration with its problems", async () => {
    const result = await worker(["--mode", "once"], `${MINIMAL}\nno_such_section: 1\n`);
    assert.equal(result.code, EXIT_FAILURE);
    assert.match(result.err, /no_such_section/u);
  });
});

describe("the command line's use of the process", () => {
  const dir = fileURLToPath(new URL("../../src/cli", import.meta.url));
  const files = (at: string): string[] =>
    readdirSync(at, { withFileTypes: true }).flatMap((entry) => {
      const path = join(at, entry.name);
      if (entry.isDirectory()) return files(path);
      return entry.name.endsWith(".ts") ? [path] : [];
    });

  it("only main.ts touches `process`, so nothing else can read the environment", () => {
    const offenders = files(dir).filter((file) => {
      if (file === join(dir, "main.ts")) return false;
      const code = readFileSync(file, "utf8").replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gmu, "");
      return /\bprocess\s*\./u.test(code);
    });
    assert.deepEqual(offenders, []);
  });
});
