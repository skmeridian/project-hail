import assert from "node:assert/strict";
import { chmod, mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { after, before, describe, it } from "node:test";

import { NodeExec } from "../../src/workspace/exec.js";
import { makeTempRoot } from "./support/harness.js";
import type { TempRoot } from "./support/harness.js";

const windows = process.platform === "win32";

describe("NodeExec", () => {
  let root: TempRoot;
  let checkout: string;
  before(async () => {
    root = await makeTempRoot();
    checkout = path.join(root.dir, "checkout");
    // Files of a checkout with the name of a program of the host. Started, they fail.
    for (const dir of [checkout, path.join(checkout, "bin")]) {
      await mkdir(dir);
      const file = path.join(dir, path.basename(process.execPath));
      await writeFile(file, windows ? "not a program" : "#!/bin/sh\nexit 77\n");
      await chmod(file, 0o755);
    }
  });
  after(() => root.dispose());

  const run = (command: string, PATH: readonly string[]) =>
    new NodeExec().run({
      ...{ command, args: ["-p", "'from the host'"], cwd: checkout },
      env: {
        PATH: PATH.join(path.delimiter),
        ...(windows ? { SystemRoot: process.env["SystemRoot"] ?? "C:\\Windows" } : {}),
      },
      ...{ timeoutMs: 60_000, maxOutputBytes: 10_000 },
    });

  it("starts the program of the host, never one of the working directory", async () => {
    const name = path.basename(process.execPath, ".exe");
    const { exitCode, stdout } = await run(name, ["", ".", "bin", path.dirname(process.execPath)]);
    assert.equal(exitCode, 0);
    assert.match(stdout.toString("utf8"), /from the host/u);
  });

  it("starts nothing when only the working directory has it", async () => {
    const name = path.basename(process.execPath);
    for (const command of [name, `.${path.sep}${name}`, path.join("bin", name)]) {
      const { exitCode, launchError } = await run(command, ["", ".", "bin"]);
      assert.equal(exitCode, null, command);
      assert.match(launchError ?? "", /ENOENT/u);
    }
  });
});
