// Test support: a private temp root per test file that must be EMPTY when the
// file's tests finish. A test that leaves anything behind fails the suite,
// which is the same standard the cleanup code is held to.
import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { after, before } from "node:test";

/** A temp root that fails the suite if a test leaves anything in it. */
export interface TempRoot {
  /** The root directory (real path, so link resolution cannot surprise a test). */
  readonly path: string;
  /** Creates and returns a fresh empty directory inside the root. */
  dir(name: string): Promise<string>;
}

/**
 * Registers `before`/`after` hooks on the current suite. The `after` hook
 * asserts the root is empty, then removes it either way so a failing test
 * does not also litter the machine.
 */
export function useTempRoot(label: string): TempRoot {
  let root = "";
  let counter = 0;
  before(async () => {
    root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), `hail-test-${label}-`)));
  });
  after(async () => {
    const left = await fs.readdir(root);
    await fs.rm(root, { recursive: true, force: true, maxRetries: 5 });
    assert.deepEqual(left, [], `tests left entries behind in the temp root: ${left.join(", ")}`);
  });
  return {
    get path(): string {
      assert.notEqual(root, "", "temp root used before the suite started");
      return root;
    },
    async dir(name: string): Promise<string> {
      counter += 1;
      const target = path.join(root, `${String(counter)}-${name}`);
      await fs.mkdir(target, { recursive: true });
      return target;
    },
  };
}

/** Writes a file of `size` bytes, creating parent directories. */
export async function writeFile(target: string, size = 1): Promise<void> {
  await fs.mkdir(path.dirname(target), { recursive: true });
  await fs.writeFile(target, "x".repeat(size));
}

/** True when the path exists (without following a final link). */
export async function exists(target: string): Promise<boolean> {
  try {
    await fs.lstat(target);
    return true;
  } catch {
    return false;
  }
}

/**
 * Makes a directory link that works without privileges everywhere: a junction
 * on Windows, a symbolic link elsewhere.
 */
export async function linkDir(destination: string, linkPath: string): Promise<void> {
  await fs.symlink(destination, linkPath, "junction");
}

/** Sets a path's modification time `ageMs` into the past. */
export async function age(target: string, ageMs: number, now = Date.now()): Promise<void> {
  const when = new Date(now - ageMs);
  await fs.lutimes(target, when, when);
}
