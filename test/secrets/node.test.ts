import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import { nodeSecretExecRunner, nodeSecretFileReader } from "../../src/secrets/index.js";
import type { SecretExecSpec } from "../../src/secrets/index.js";
import { inventedValue } from "../fakes/secrets.js";

const value = inventedValue("node-shell");

/** Runs this Node binary with an inline script: a real process that exists on every host. */
function spec(script: string, extra: Partial<SecretExecSpec> = {}): SecretExecSpec {
  return {
    command: process.execPath,
    args: ["-e", script, "--", "an argument; with $shell `characters`"],
    env: { HAIL_INVENTED: value },
    timeoutMs: 20_000,
    maxOutputBytes: 4_096,
    ...extra,
  };
}

describe("nodeSecretFileReader", () => {
  it("reads a file, flags an oversized one, and reports a missing one by code", async () => {
    const dir = await mkdtemp(join(tmpdir(), "hail-secrets-test-"));
    try {
      const path = join(dir, "token");
      await writeFile(path, `${value}\r\n`, "utf8");
      assert.deepEqual(await nodeSecretFileReader.read(path, 1_024), {
        text: `${value}\r\n`,
        tooLarge: false,
      });
      assert.deepEqual(await nodeSecretFileReader.read(path, 8), { text: "", tooLarge: true });
      await assert.rejects(nodeSecretFileReader.read(join(dir, "absent"), 8), { code: "ENOENT" });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("nodeSecretExecRunner", () => {
  it("passes arguments verbatim and does not inherit the parent environment", async () => {
    // The operating system may add variables of its own to any child, so the
    // test plants a marker in this process and checks that it is not inherited.
    const marker = "HAIL_TEST_PARENT_ONLY";
    const script = `process.stdout.write(JSON.stringify({arg: process.argv.at(-1), v: process.env.HAIL_INVENTED, inherited: process.env.${marker} !== undefined}))`;
    process.env[marker] = "1";
    try {
      const result = await nodeSecretExecRunner.run(spec(script));
      assert.equal(result.exitCode, 0);
      assert.deepEqual(JSON.parse(result.stdout), {
        arg: "an argument; with $shell `characters`",
        v: value,
        inherited: false,
      });
    } finally {
      delete process.env[marker];
    }
  });

  it("reports a non-zero exit without returning output", async () => {
    const result = await nodeSecretExecRunner.run(
      spec("process.stdout.write('partial'); process.stderr.write('noise'); process.exit(4)"),
    );
    assert.deepEqual(result, {
      exitCode: 4,
      stdout: "",
      timedOut: false,
      outputTooLarge: false,
      launchFailed: false,
    });
  });

  it("reports a program that cannot be started", async () => {
    const result = await nodeSecretExecRunner.run(
      spec("", { command: join(tmpdir(), "hail-no-such-program-for-test") }),
    );
    assert.equal(result.launchFailed, true);
    assert.equal(result.exitCode, null);
  });

  it("reports too much output and a timeout", async () => {
    const big = await nodeSecretExecRunner.run(
      spec("process.stdout.write('x'.repeat(100000))", { maxOutputBytes: 64 }),
    );
    assert.equal(big.outputTooLarge, true);
    assert.equal(big.stdout, "");
    const slow = await nodeSecretExecRunner.run(
      spec("setTimeout(() => {}, 60000)", { timeoutMs: 300 }),
    );
    assert.equal(slow.timedOut, true);
    assert.equal(slow.exitCode, null);
  });
});
