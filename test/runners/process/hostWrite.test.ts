import assert from "node:assert/strict";
import {
  linkSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { after, describe, it } from "node:test";

import { HostWriteRefusedError, writeHostFile } from "../../../src/runners/process/hostWrite.js";
import { nodeScratchFs } from "../../../src/runners/process/scratchFs.js";
import { tempDir } from "./support.js";

const work = tempDir("hail-host-write-");
const windows = process.platform === "win32";
let counter = 0;

/** A fresh root the host trusts and a directory of the host's that must never change. */
function places(): { root: string; outside: string; hostFile: string } {
  counter += 1;
  const root = path.join(work.dir, `case-${String(counter)}`, "root");
  const outside = path.join(work.dir, `case-${String(counter)}`, "host");
  mkdirSync(root, { recursive: true });
  mkdirSync(outside, { recursive: true });
  const hostFile = path.join(outside, "host-file.txt");
  writeFileSync(hostFile, "host content");
  return { root, outside, hostFile };
}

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

const refused = (run: () => void): void => {
  assert.throws(run, HostWriteRefusedError);
};

after(() => work.remove());

describe("host writes next to agent-writable directories", () => {
  it("creates, replaces and appends a regular file under real directories", () => {
    const { root } = places();
    const file = path.join(root, "a", "b", "notes.txt");
    nodeScratchFs.writeFile(file, "first version, long", root);
    nodeScratchFs.writeFile(file, "second", root);
    assert.equal(readFileSync(file, "utf8"), "second");
    nodeScratchFs.appendFile(file, " line\n", root);
    nodeScratchFs.appendFile(file, "more\n", root);
    assert.equal(readFileSync(file, "utf8"), "second line\nmore\n");
  });

  it("refuses a planted link at the file and leaves the host's file alone", (t) => {
    const { root, hostFile } = places();
    const file = path.join(root, "transcript.log");
    if (!link(hostFile, file, "file")) {
      t.skip("this account may not create file links");
      return;
    }
    refused(() => nodeScratchFs.appendFile(file, "appended by the host", root));
    refused(() => nodeScratchFs.writeFile(file, "replaced by the host", root));
    assert.equal(readFileSync(hostFile, "utf8"), "host content");
  });

  it("refuses a dangling link instead of creating its target", (t) => {
    const { root, outside } = places();
    const file = path.join(root, "new.txt");
    if (!link(path.join(outside, "created-by-mistake.txt"), file, "file")) {
      t.skip("this account may not create file links");
      return;
    }
    refused(() => nodeScratchFs.writeFile(file, "x", root));
    assert.deepEqual(readdirSync(outside), ["host-file.txt"]);
  });

  it("refuses a linked directory on the way (a junction on Windows)", () => {
    const { root, outside, hostFile } = places();
    // A junction needs no privilege on Windows; elsewhere this is a directory link.
    assert.equal(link(outside, path.join(root, "out"), "junction"), true);
    refused(() => nodeScratchFs.writeFile(path.join(root, "out", "host-file.txt"), "x", root));
    refused(() => nodeScratchFs.appendFile(path.join(root, "out", "host-file.txt"), "x", root));
    refused(() => nodeScratchFs.writeFile(path.join(root, "out", "deep", "new.txt"), "x", root));
    assert.equal(readFileSync(hostFile, "utf8"), "host content");
    assert.deepEqual(
      readdirSync(outside),
      ["host-file.txt"],
      "nothing was created through the link",
    );
  });

  it("refuses a root that is itself a link, and a file outside its root", () => {
    const { root, outside, hostFile } = places();
    const linkedRoot = path.join(path.dirname(root), "linked-root");
    assert.equal(link(outside, linkedRoot, "junction"), true);
    refused(() =>
      nodeScratchFs.appendFile(path.join(linkedRoot, "host-file.txt"), "x", linkedRoot),
    );
    refused(() => nodeScratchFs.writeFile(hostFile, "x", root));
    assert.equal(readFileSync(hostFile, "utf8"), "host content");
  });

  it("refuses a second name of a host file (a hard link)", () => {
    const { root, hostFile } = places();
    const file = path.join(root, "alias.txt");
    linkSync(hostFile, file);
    refused(() => nodeScratchFs.writeFile(file, "x", root));
    refused(() => writeHostFile(file, "x", { root, mode: "append" }));
    assert.equal(readFileSync(hostFile, "utf8"), "host content");
  });

  it("refuses a directory at the file's place", () => {
    const { root } = places();
    mkdirSync(path.join(root, "is-a-dir"));
    refused(() => nodeScratchFs.writeFile(path.join(root, "is-a-dir"), "x", root));
  });

  it("reads nothing through the adapter's reader without a positive bound", () => {
    const { root } = places();
    const file = path.join(root, "big.txt");
    writeFileSync(file, "abcdef");
    assert.equal(nodeScratchFs.readFile(file, 4), "abcd");
    assert.equal(nodeScratchFs.readFile(file, 0), "");
    assert.equal(nodeScratchFs.readFile(file, Number.NaN), "");
  });
});
