import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { after, describe, it } from "node:test";

import { nodeScratchFs } from "../../../src/runners/process/scratchFs.js";
import { tempDir } from "./support.js";

const work = tempDir("hail-result-file-");
const scratch = path.join(work.dir, "scratch");
const outside = path.join(work.dir, "host");
mkdirSync(scratch, { recursive: true });
mkdirSync(outside, { recursive: true });
writeFileSync(path.join(outside, "host-file.txt"), "host content that must never be an answer");
const options = { root: scratch, maxBytes: 1024, timeoutMs: 2_000 };
const windows = process.platform === "win32";

/** Creates a link, or reports that this account may not (file links need a privilege on Windows). */
function link(target: string, at: string, type: "file" | "junction"): boolean {
  try {
    symlinkSync(target, at, type);
    return true;
  } catch (error) {
    if (windows && error instanceof Error && "code" in error && error.code === "EPERM")
      return false;
    throw error;
  }
}

after(() => work.remove());

describe("reading an agent's result file", () => {
  it("reads a regular file, up to the byte limit", async () => {
    const file = path.join(scratch, "result.txt");
    writeFileSync(file, "the answer");
    assert.deepEqual(await nodeScratchFs.readResult(file, options), {
      status: "read",
      text: "the answer",
    });
    assert.deepEqual(await nodeScratchFs.readResult(file, { ...options, maxBytes: 3 }), {
      status: "read",
      text: "the",
    });
    assert.equal(nodeScratchFs.readFile(file, 3), "the");
  });

  it("reports a missing file as absent, not as an error", async () => {
    const file = path.join(scratch, "never-written.txt");
    assert.deepEqual(await nodeScratchFs.readResult(file, options), { status: "absent" });
    assert.equal(nodeScratchFs.readFile(file, 1024), null);
  });

  it("refuses a link to a file of the host's", async (t) => {
    const file = path.join(scratch, "linked.txt");
    if (!link(path.join(outside, "host-file.txt"), file, "file")) {
      t.skip("this account may not create file links");
      return;
    }
    const read = await nodeScratchFs.readResult(file, options);
    assert.deepEqual(read, { status: "refused", reason: "it is not a regular file" });
    assert.equal(nodeScratchFs.readFile(file, 1024), null, "the adapter's reader refuses it too");
  });

  it("refuses a file reached through a linked directory", async () => {
    // A junction needs no privilege on Windows; elsewhere this is a directory link.
    const dir = path.join(scratch, "out");
    assert.equal(link(outside, dir, "junction"), true);
    const file = path.join(dir, "host-file.txt");
    const read = await nodeScratchFs.readResult(file, options);
    assert.deepEqual(read, { status: "refused", reason: "it is reached through a link" });
  });

  it("refuses a directory", async () => {
    const dir = path.join(scratch, "a-directory");
    mkdirSync(dir);
    assert.equal((await nodeScratchFs.readResult(dir, options)).status, "refused");
    assert.equal(nodeScratchFs.readFile(dir, 1024), null);
  });

  it("refuses a pipe at once instead of waiting for a writer", { skip: windows }, async () => {
    const fifo = path.join(scratch, "pipe.txt");
    execFileSync("mkfifo", [fifo]);
    const startedAt = Date.now();
    const read = await nodeScratchFs.readResult(fifo, { ...options, timeoutMs: 60_000 });
    assert.deepEqual(read, { status: "refused", reason: "it is not a regular file" });
    assert.equal(nodeScratchFs.readFile(fifo, 1024), null);
    assert.ok(Date.now() - startedAt < 20_000, "nothing waited on the pipe");
  });
});
