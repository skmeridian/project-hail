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

  it("names everything in the configuration that keeps it from starting, at once", async () => {
    const bare = MINIMAL.replace(/^workspace:\r?\n(?: .*\r?\n)+/mu, "")
      .replace(/^routing:\r?\n(?: .*\r?\n)+/mu, "")
      .replace("{ mode: shadow }", "{ mode: live }");
    const result = await worker(["--mode", "once", "--capabilities", "agent"], bare);
    assert.equal(result.code, EXIT_FAILURE);
    assert.match(result.err, /^hail: worker cannot start: the configuration does not allow it\n/u);
    assert.match(result.err, /^ {2}- routing\.instance_id: is required/mu);
    assert.match(result.err, /^ {2}- workspace\.root: is required/mu);
    assert.match(result.err, /^ {2}- workspace\.host_root: is required/mu);
    assert.doesNotMatch(result.err, /shadow mode only/u);
    assert.doesNotMatch(result.err, /only a GitHub repository/u);
    assert.equal(result.out, "", "nothing is logged before the refusal");

    const short = await worker(["--mode", "once"], bare);
    assert.ok(!short.err.includes("workspace"), "a worker without agent jobs needs no directories");
  });

  it("has no flag that keeps state in memory", async () => {
    const result = await worker(["--mode", "once", "--ephemeral-state"]);
    assert.equal(result.code, EXIT_USAGE);
  });

  it("does not refuse a GitHub repository for being live", async () => {
    const bare = MINIMAL.replace(/^routing:\r?\n(?: .*\r?\n)+/mu, "").replace(
      "{ mode: shadow }",
      "{ mode: live }",
    );
    const result = await worker(["--mode", "once"], bare);
    assert.equal(result.code, EXIT_FAILURE);
    assert.match(result.err, /routing\.instance_id: is required/u);
    assert.doesNotMatch(result.err, /shadow mode only/u);
    assert.doesNotMatch(result.err, /only a GitHub repository/u);
  });

  it("takes a duration as its time limit and nothing else", async () => {
    for (const bad of ["soon", "0m", "1.5h", "30"]) {
      const result = await worker(["--mode", "once", "--time-limit", bad]);
      assert.equal(result.code, EXIT_FAILURE, bad);
      assert.match(result.err, /--time-limit needs a duration such as/u);
    }
  });

  it("refuses a time limit that no job of a kind it offers fits in", async () => {
    const short = await worker(["--mode", "once", "--time-limit", "1m"]);
    assert.equal(short.code, EXIT_FAILURE);
    assert.match(short.err, /worker cannot start: --time-limit is too short for .*at least 2m\./u);
    assert.equal(short.out, "", "nothing is opened before the refusal");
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
