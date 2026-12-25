import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import path from "node:path";
import { describe, it } from "node:test";

import {
  formatBytes,
  measureTree,
  parseByteSize,
  readDiskSpace,
} from "../../src/util/diskSpace.js";
import { age, linkDir, useTempRoot, writeFile } from "./fsRemove.support.js";

describe("measureTree", () => {
  const temp = useTempRoot("measure");

  it("sums file sizes and reports the newest write in the tree", async () => {
    const dir = await temp.dir("tree");
    const now = Date.now();
    await writeFile(path.join(dir, "a"), 100);
    await writeFile(path.join(dir, "sub", "b"), 23);
    await age(path.join(dir, "a"), 5_000_000, now);
    await age(path.join(dir, "sub", "b"), 1_000_000, now);
    await age(path.join(dir, "sub"), 9_000_000, now);
    await age(dir, 9_000_000, now);

    const measure = await measureTree(dir);

    assert.equal(measure.exists, true);
    assert.equal(measure.type, "dir");
    assert.equal(measure.bytes, 123);
    assert.equal(measure.files, 2);
    assert.equal(measure.dirs, 2);
    assert.equal(measure.complete, true);
    assert.ok(Math.abs(measure.newestMtimeMs - (now - 1_000_000)) < 2_000);
    await fs.rm(dir, { recursive: true });
  });

  it("reports a missing path as not existing rather than failing", async () => {
    const measure = await measureTree(path.join(temp.path, "nothing-here"));
    assert.deepEqual(
      [measure.exists, measure.bytes, measure.newestMtimeMs, measure.complete],
      [false, 0, 0, true],
    );
  });

  it("does not follow links, so outside data never counts as ours", async () => {
    const dir = await temp.dir("tree");
    const outside = await temp.dir("outside");
    await writeFile(path.join(outside, "big"), 5000);
    await writeFile(path.join(dir, "own"), 7);
    await linkDir(outside, path.join(dir, "link"));

    const measure = await measureTree(dir);
    assert.equal(measure.bytes, 7);
    assert.equal(measure.files, 1);

    const top = await measureTree(path.join(dir, "link"));
    assert.deepEqual([top.exists, top.type, top.bytes], [true, "link", 0]);

    await fs.rm(dir, { recursive: true });
    await fs.rm(outside, { recursive: true });
  });

  it("measures a single file", async () => {
    const dir = await temp.dir("tree");
    await writeFile(path.join(dir, "one"), 64);
    const measure = await measureTree(path.join(dir, "one"));
    assert.deepEqual(
      [measure.type, measure.bytes, measure.files, measure.dirs],
      ["file", 64, 1, 0],
    );
    await fs.rm(dir, { recursive: true });
  });

  it("marks the measurement incomplete when part of the tree is unreadable", async () => {
    const denied = Object.assign(new Error("EACCES: simulated"), { code: "EACCES" });
    const measure = await measureTree("/x", {
      lstat: () =>
        Promise.resolve({
          isDirectory: () => true,
          isSymbolicLink: () => false,
          size: 0,
          mtimeMs: 1,
        }),
      readdir: () => Promise.reject(denied),
    });
    assert.equal(measure.exists, true);
    assert.equal(measure.complete, false);
  });
});

describe("readDiskSpace", () => {
  const temp = useTempRoot("statfs");

  it("reads plausible numbers for a real directory", async () => {
    const space = await readDiskSpace(temp.path);
    assert.ok(space !== null);
    assert.ok(space.totalBytes > 0);
    assert.ok(space.freeBytes >= 0 && space.freeBytes <= space.totalBytes);
  });

  it("uses the space available to an unprivileged process", async () => {
    const space = await readDiskSpace("/x", () =>
      Promise.resolve({ bsize: 4096, blocks: 1000, bavail: 250 }),
    );
    assert.deepEqual(space, { totalBytes: 4_096_000, freeBytes: 1_024_000 });
  });

  it("returns null instead of a made-up number when the disk cannot be read", async () => {
    assert.equal(await readDiskSpace(path.join(temp.path, "missing", "deeper")), null);
    assert.equal(await readDiskSpace("/x", () => Promise.reject(new Error("boom"))), null);
  });
});

describe("byte sizes", () => {
  it("parses plain numbers, decimal and binary units", () => {
    assert.equal(parseByteSize("512"), 512);
    assert.equal(parseByteSize("1kB"), 1000);
    assert.equal(parseByteSize("1KiB"), 1024);
    assert.equal(parseByteSize("200 MB"), 200_000_000);
    assert.equal(parseByteSize("10GiB"), 10 * 1024 ** 3);
    assert.equal(parseByteSize("1.5g"), 1.5 * 1024 ** 3);
    assert.equal(parseByteSize(" 2 tib "), 2 * 1024 ** 4);
  });

  it("rejects anything it does not understand", () => {
    for (const bad of ["", "ten", "-5", "5 parsecs", "1e9", "5GB extra", "0x10"]) {
      assert.equal(parseByteSize(bad), null, bad);
    }
  });

  it("formats in binary units", () => {
    assert.equal(formatBytes(0), "0 B");
    assert.equal(formatBytes(1023), "1023 B");
    assert.equal(formatBytes(1536), "1.5 KiB");
    assert.equal(formatBytes(5 * 1024 ** 3), "5.0 GiB");
    assert.equal(formatBytes(-1), "unknown");
  });
});
