import assert from "node:assert/strict";
import { resolve as resolvePath } from "node:path";
import { describe, it } from "node:test";
import { pathToFileURL } from "node:url";

import {
  createEnvProvider,
  createExecProvider,
  createFileProvider,
  MAX_SECRET_FILE_BYTES,
  parseSecretDeclarations,
  SecretError,
} from "../../../src/secrets/index.js";
import type {
  SecretDeclaration,
  SecretExecResult,
  SecretProvider,
} from "../../../src/secrets/index.js";
import { FakeSecretExec, FakeSecretFiles, inventedValue } from "../../fakes/secrets.js";

const value = inventedValue("local");

function declare(entry: unknown): SecretDeclaration {
  const [declaration] = parseSecretDeclarations({ s: entry });
  assert.ok(declaration !== undefined);
  return declaration;
}

async function reveal(provider: SecretProvider, entry: unknown): Promise<string> {
  return (await provider.resolve({ declaration: declare(entry) })).secret.reveal();
}

async function failure(provider: SecretProvider, entry: unknown): Promise<SecretError> {
  try {
    await provider.resolve({ declaration: declare(entry) });
  } catch (error) {
    assert.ok(error instanceof SecretError, "expected a SecretError");
    assert.equal(error.secretName, "s");
    return error;
  }
  return assert.fail("expected a rejection");
}

describe("env provider", () => {
  it("reads the named variable", async () => {
    assert.equal(await reveal(createEnvProvider({ HAIL_X: value }), "env:HAIL_X"), value);
  });

  it("finds a variable whose case differs, as on Windows", async () => {
    assert.equal(await reveal(createEnvProvider({ Hail_X: value }), "env:HAIL_X"), value);
  });

  it("reports an unset or empty variable as not found, naming the variable only", async () => {
    const provider = createEnvProvider({ EMPTY: "", OTHER: value });
    assert.equal((await failure(provider, "env:MISSING")).code, "not-found");
    const empty = await failure(provider, "env:EMPTY");
    assert.equal(empty.code, "not-found");
    assert.match(empty.message, /EMPTY is not set/u);
    assert.equal(empty.message.includes(value), false);
  });

  it("rejects a locator that is not a variable name", async () => {
    assert.equal((await failure(createEnvProvider({}), "env:NOT A NAME")).code, "invalid");
  });
});

describe("file provider", () => {
  const path = resolvePath("invented-root", "secrets", "token");

  it("reads an absolute path and strips exactly one trailing line ending", async () => {
    const files = new FakeSecretFiles();
    const provider = createFileProvider(files);
    files.files.set(path, `${value}\n`);
    assert.equal(await reveal(provider, `file:${path}`), value);
    files.files.set(path, `${value}\r\n`);
    assert.equal(await reveal(provider, `file:${path}`), value);
    files.files.set(path, ` ${value}\n\n`);
    assert.equal(await reveal(provider, `file:${path}`), ` ${value}\n`);
  });

  it("accepts a file URL", async () => {
    const files = new FakeSecretFiles();
    files.files.set(path, value);
    const url = pathToFileURL(path).href;
    assert.equal(await reveal(createFileProvider(files), url), value);
    assert.deepEqual(files.reads, [path]);
  });

  it("refuses a relative path without touching the file system", async () => {
    const files = new FakeSecretFiles();
    assert.equal((await failure(createFileProvider(files), "file:secrets/token")).code, "invalid");
    assert.deepEqual(files.reads, []);
  });

  it("maps file-system failures to codes and never quotes contents", async () => {
    const files = new FakeSecretFiles();
    const provider = createFileProvider(files);
    assert.equal((await failure(provider, `file:${path}`)).code, "not-found");
    files.failures.set(path, "EACCES");
    assert.equal((await failure(provider, `file:${path}`)).code, "access-denied");
    files.failures.set(path, "EISDIR");
    assert.equal((await failure(provider, `file:${path}`)).code, "invalid");
    files.failures.set(path, "EIO");
    const io = await failure(provider, `file:${path}`);
    assert.equal(io.code, "unavailable");
    assert.equal(io.retryClass, "transient");
    files.failures.clear();
    files.files.set(path, "\r\n");
    assert.equal((await failure(provider, `file:${path}`)).code, "not-found");
    files.files.set(path, value.repeat(MAX_SECRET_FILE_BYTES / value.length + 1));
    const large = await failure(provider, `file:${path}`);
    assert.equal(large.code, "invalid");
    assert.equal(large.message.includes(value), false);
  });
});

describe("exec provider", () => {
  const entry = {
    source: "exec:password-manager",
    command: ["pm", "read", "--field", "hail model; rm -rf $HOME"],
    pass_env: ["PM_SESSION", "NOT_SET"],
    timeout: "7s",
  };
  const hostEnv = { Path: "bin-dir", HOME: "home-dir", PM_SESSION: "session", FORGE_TOKEN: value };

  it("passes an argument array and an allowlisted environment, and trims one line ending", async () => {
    const runner = new FakeSecretExec({ stdout: `${value}\r\n` });
    assert.equal(await reveal(createExecProvider(runner, hostEnv), entry), value);
    const [call] = runner.calls;
    assert.equal(call?.command, "pm");
    assert.deepEqual(call?.args, ["read", "--field", "hail model; rm -rf $HOME"]);
    assert.deepEqual(call?.env, { PATH: "bin-dir", HOME: "home-dir", PM_SESSION: "session" });
    assert.equal(call?.timeoutMs, 7_000);
  });

  it("describes the source by its label, never by its arguments", () => {
    const provider = createExecProvider(new FakeSecretExec(), {});
    assert.equal(provider.describe?.(declare(entry)), "exec:password-manager");
    assert.equal(
      provider.describe?.(declare({ source: "exec:", command: ["pm"] })),
      "exec:(command)",
    );
  });

  it("maps every way a command can fail, without quoting its output", async () => {
    const cases: [Partial<SecretExecResult>, string][] = [
      [{ launchFailed: true, exitCode: null }, "invalid"],
      [{ timedOut: true, exitCode: null }, "unavailable"],
      [{ outputTooLarge: true, exitCode: null }, "invalid"],
      [{ exitCode: 3, stdout: value }, "unavailable"],
      [{ exitCode: null, stdout: value }, "unavailable"],
      [{ exitCode: 0, stdout: "\n" }, "not-found"],
    ];
    for (const [answer, code] of cases) {
      const error = await failure(createExecProvider(new FakeSecretExec(answer), {}), entry);
      assert.equal(error.code, code);
      assert.equal(error.message.includes(value), false);
      assert.equal(error.message.includes("rm -rf"), false);
    }
  });
});
