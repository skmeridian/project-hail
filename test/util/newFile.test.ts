import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import path from "node:path";
import { describe, it } from "node:test";

import { createNewFile } from "../../src/util/newFile.js";
import { useTempRoot } from "./fsRemove.support.js";

const BYTES = new Uint8Array([0, 13, 10, 255]);

describe("createNewFile", () => {
  const temp = useTempRoot("new-file");

  it("writes the bytes as they are, for the owner only", async () => {
    const dir = await temp.dir("new");
    const target = path.join(dir, "a.patch");
    assert.equal(await createNewFile(target, BYTES), true);
    assert.deepEqual(new Uint8Array(await fs.readFile(target)), BYTES);
    if (process.platform !== "win32") assert.equal((await fs.stat(target)).mode & 0o077, 0);
    await fs.rm(dir, { recursive: true });
  });

  it("leaves alone what is there already, of two at once one writes, and a missing directory is an error", async () => {
    const dir = await temp.dir("there");
    const target = path.join(dir, "a.patch");
    await fs.writeFile(target, "mine");
    assert.equal(await createNewFile(target, BYTES), false);
    assert.equal(await fs.readFile(target, "utf8"), "mine");
    const other = path.join(dir, "b.patch");
    const answers = await Promise.all([createNewFile(other, BYTES), createNewFile(other, BYTES)]);
    assert.deepEqual(answers.sort(), [false, true]);
    await assert.rejects(createNewFile(path.join(dir, "missing", "a.patch"), BYTES));
    await fs.rm(dir, { recursive: true });
  });

  it("does not write through a link", { skip: process.platform === "win32" }, async () => {
    const dir = await temp.dir("link");
    await fs.symlink(path.join(dir, "elsewhere"), path.join(dir, "a.patch"));
    assert.equal(await createNewFile(path.join(dir, "a.patch"), BYTES), false);
    assert.deepEqual(await fs.readdir(dir), ["a.patch"]);
    await fs.rm(dir, { recursive: true });
  });
});
