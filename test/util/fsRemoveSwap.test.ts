// A live process can swap a directory for a link while the walk is inside
// it. These tests perform that swap at chosen moments, and once as a real
// race, and require that nothing outside the root is ever deleted.
import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import path from "node:path";
import { describe, it } from "node:test";

import type { RemoveFs, RemoveTreeResult } from "../../src/util/fsRemove.js";
import { NODE_REMOVE_FS, removeTree } from "../../src/util/fsRemove.js";
import { exists, linkDir, useTempRoot, writeFile } from "./fsRemove.support.js";

type Operation = "lstat" | "realpath" | "readdir" | "unlink" | "rmdir" | "chmod" | "openDir";

/** Called ahead of every file-system call the walk makes, with its 1-based index. */
type BeforeCall = (index: number, operation: Operation, target: string) => Promise<void>;

/**
 * Wraps a file system so a test can act between any two calls of the walk.
 * `pinned: false` withholds `openDir`, which is how the walk runs on a
 * platform that cannot open a directory link-safely.
 */
function instrumented(before: BeforeCall, pinned: boolean): RemoveFs {
  let index = 0;
  const base = NODE_REMOVE_FS;
  const step = (operation: Operation, target: string): Promise<void> => {
    index += 1;
    return before(index, operation, target);
  };
  return {
    lstat: async (target) => (await step("lstat", target), base.lstat(target)),
    realpath: async (target) => (await step("realpath", target), base.realpath(target)),
    readdir: async (target) => (await step("readdir", target), base.readdir(target)),
    unlink: async (target) => (await step("unlink", target), base.unlink(target)),
    rmdir: async (target) => (await step("rmdir", target), base.rmdir(target)),
    chmod: async (target, mode) => (await step("chmod", target), base.chmod(target, mode)),
    ...(pinned && base.openDir !== undefined
      ? {
          openDir: async (target: string) => {
            await step("openDir", target);
            return (await base.openDir?.(target)) ?? null;
          },
        }
      : {}),
  };
}

const NAMES = ["one.txt", "two.txt", path.join("deep", "x.txt"), path.join("deep", "y.txt")];

describe("removeTree: a directory swapped for a link during the walk", () => {
  const temp = useTempRoot("rm-swap");

  interface Fixture {
    readonly root: string;
    readonly job: string;
    readonly sub: string;
    readonly outside: string;
    readonly parked: string;
  }

  /**
   * `root/job/sub` and `outside` hold files of the same names, so a delete
   * that follows a link from one to the other finds something to destroy.
   */
  async function fixture(): Promise<Fixture> {
    const root = await temp.dir("root");
    const outside = await temp.dir("outside");
    const parked = await temp.dir("parked");
    const job = path.join(root, "job");
    const sub = path.join(job, "sub");
    for (const name of NAMES) {
      await writeFile(path.join(sub, name));
      await writeFile(path.join(outside, name), 7);
    }
    await writeFile(path.join(job, "a.txt"));
    return { root, job, sub, outside, parked };
  }

  /** What a hostile process does: move the real directory away, put a link in its place. */
  async function swap(f: Fixture): Promise<void> {
    await fs.rename(f.sub, path.join(f.parked, "sub"));
    await linkDir(f.outside, f.sub);
  }

  async function untouched(f: Fixture): Promise<boolean> {
    for (const name of NAMES) {
      if (!(await exists(path.join(f.outside, name)))) return false;
    }
    return true;
  }

  async function discard(f: Fixture): Promise<void> {
    for (const dir of [f.root, f.outside, f.parked]) {
      await fs.rm(dir, { recursive: true, force: true, maxRetries: 5 });
    }
  }

  /** Runs one removal with the swap made just before the walk's `at`-th call. */
  async function swapBeforeCall(
    at: number,
    pinned: boolean,
  ): Promise<{ result: RemoveTreeResult; safe: boolean }> {
    const f = await fixture();
    const walkFs = instrumented(async (index) => {
      if (index === at) await swap(f);
    }, pinned);
    try {
      const result = await removeTree(f.job, { root: f.root, fs: walkFs, retries: 0 });
      return { result, safe: await untouched(f) };
    } finally {
      await discard(f);
    }
  }

  /** The calls an undisturbed removal makes, in order. */
  async function trace(pinned: boolean): Promise<Operation[]> {
    const f = await fixture();
    const calls: Operation[] = [];
    const walkFs = instrumented((_index, operation) => {
      calls.push(operation);
      return Promise.resolve();
    }, pinned);
    try {
      const result = await removeTree(f.job, { root: f.root, fs: walkFs });
      assert.equal(result.removed, true);
      return calls;
    } finally {
      await discard(f);
    }
  }

  it("throws away a listing read after the directory was swapped, and stops", async () => {
    const f = await fixture();
    let swapped = false;
    const walkFs = instrumented(async (_index, operation, target) => {
      // Between the walk examining `sub` and listing it: the classic window.
      if (!swapped && operation === "readdir" && path.basename(target) === "sub") {
        swapped = true;
        await swap(f);
      }
    }, false);

    const result = await removeTree(f.job, { root: f.root, fs: walkFs });

    assert.equal(swapped, true);
    assert.equal(await untouched(f), true, "files behind the swapped-in link were deleted");
    assert.equal(result.removed, false);
    assert.deepEqual(
      result.failures.map((failure) => [failure.code, failure.path]),
      [["ESWAPPED", f.sub]],
    );
    // The real directory was moved away by the swap; the walk did not chase it.
    assert.equal(await exists(path.join(f.parked, "sub", "one.txt")), true);
    await discard(f);
  });

  it("verifies again at every level: a swapped ancestor is caught below it", async () => {
    const f = await fixture();
    let swapped = false;
    const walkFs = instrumented(async (_index, operation, target) => {
      if (!swapped && operation === "readdir" && path.basename(target) === "deep") {
        swapped = true;
        await swap(f); // swaps `sub`, the PARENT of the directory being listed
      }
    }, false);

    const result = await removeTree(f.job, { root: f.root, fs: walkFs });

    assert.equal(swapped, true);
    assert.equal(await untouched(f), true);
    assert.equal(result.failures[0]?.code, "ESWAPPED");
    await discard(f);
  });

  it("is safe whenever the swap lands before a listing or a check, without link-safe opens", async () => {
    const calls = await trace(false);
    let tried = 0;
    for (const [i, operation] of calls.entries()) {
      // Before `unlink` and before the `lstat` of an entry there is a window
      // that path checks cannot close; killing the writer first closes it.
      if (operation !== "readdir" && operation !== "realpath") continue;
      const { safe } = await swapBeforeCall(i + 1, false);
      assert.equal(safe, true, `swap before call ${String(i + 1)} (${operation}) deleted outside`);
      tried += 1;
    }
    assert.ok(tried >= 6, "the walk lists and verifies every directory");
  });

  it(
    "is safe wherever the swap lands when entries are addressed through opened directories",
    { skip: process.platform !== "linux" },
    async () => {
      const calls = await trace(true);
      assert.ok(calls.includes("openDir"));
      for (let at = 1; at <= calls.length; at += 1) {
        const { safe } = await swapBeforeCall(at, true);
        const operation = calls[at - 1] ?? "?";
        assert.equal(safe, true, `swap before call ${String(at)} (${operation}) deleted outside`);
      }
    },
  );

  it(
    "survives a process that keeps swapping the directory while it is removed",
    { skip: process.platform !== "linux" },
    async () => {
      for (let round = 0; round < 5; round += 1) {
        const f = await fixture();
        for (let i = 0; i < 60; i += 1) {
          await writeFile(path.join(f.sub, `f${String(i)}.txt`));
          await writeFile(path.join(f.outside, `f${String(i)}.txt`));
        }
        let racing = true;
        const parkedSub = path.join(f.parked, "sub");
        const racer = (async (): Promise<void> => {
          while (racing) {
            // Any step may fail once the walk has deleted what it touches.
            await fs.rename(f.sub, parkedSub).catch(() => undefined);
            await linkDir(f.outside, f.sub).catch(() => undefined);
            await fs.unlink(f.sub).catch(() => undefined);
            await fs.rename(parkedSub, f.sub).catch(() => undefined);
          }
        })();
        try {
          await removeTree(f.job, { root: f.root, retries: 0 });
        } finally {
          racing = false;
          await racer;
        }
        const survivors = await fs.readdir(f.outside);
        const intact = await untouched(f);
        await discard(f);
        // 60 extra files, `one.txt`, `two.txt` and the `deep` directory.
        const message = `round ${String(round)}: files outside the root were deleted`;
        assert.equal(survivors.length, 63, message);
        assert.equal(intact, true, message);
      }
    },
  );
});
