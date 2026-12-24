import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import path from "node:path";
import { describe, it } from "node:test";

import type { RemoveFs } from "../../src/util/fsRemove.js";
import {
  UnsafePathError,
  isAcceptableRoot,
  isInside,
  isInsideOrEqual,
  removeTree,
} from "../../src/util/fsRemove.js";
import { exists, linkDir, useTempRoot, writeFile } from "./fsRemove.support.js";

function failing(code: string): Error {
  return Object.assign(new Error(`${code}: simulated`), { code });
}

/** Real file system with chosen operations failing a number of times. */
function flaky(
  rule: (operation: "unlink" | "rmdir" | "readdir", target: string) => string | undefined,
): RemoveFs {
  const guard = (operation: "unlink" | "rmdir" | "readdir", target: string): void => {
    const code = rule(operation, target);
    if (code !== undefined) throw failing(code);
  };
  return {
    lstat: (target) => fs.lstat(target),
    realpath: (target) => fs.realpath(target),
    chmod: (target, mode) => fs.chmod(target, mode),
    readdir: async (target) => {
      guard("readdir", target);
      return fs.readdir(target);
    },
    unlink: async (target) => {
      guard("unlink", target);
      await fs.unlink(target);
    },
    rmdir: async (target) => {
      guard("rmdir", target);
      await fs.rmdir(target);
    },
  };
}

describe("path confinement helpers", () => {
  const root = path.resolve("/srv/hail/work");

  it("isInside accepts only strict descendants", () => {
    assert.equal(isInside(root, path.join(root, "a")), true);
    assert.equal(isInside(root, path.join(root, "a", "b")), true);
    assert.equal(isInside(root, root), false);
    assert.equal(isInside(root, path.dirname(root)), false);
    assert.equal(isInside(root, path.join(root, "..", "other")), false);
    assert.equal(isInside(root, path.join(root, "a", "..", "..", "x")), false);
  });

  it("isInside is not fooled by a sibling that shares the root's prefix", () => {
    assert.equal(isInside(root, `${root}-evil`), false);
    assert.equal(isInside(root, path.join(`${root}-evil`, "a")), false);
  });

  it("isInsideOrEqual also accepts the root", () => {
    assert.equal(isInsideOrEqual(root, root), true);
    assert.equal(isInsideOrEqual(root, path.join(root, "a")), true);
    assert.equal(isInsideOrEqual(root, path.dirname(root)), false);
  });

  it("isAcceptableRoot refuses relative and shallow roots", () => {
    assert.equal(isAcceptableRoot("work"), false);
    assert.equal(isAcceptableRoot(path.parse(root).root), false);
    assert.equal(isAcceptableRoot(path.resolve("/home")), false);
    assert.equal(isAcceptableRoot(path.resolve("/var/hail")), true);
  });
});

describe("removeTree", () => {
  const temp = useTempRoot("remove");

  it("removes a nested tree and reports what it freed", async () => {
    const root = await temp.dir("root");
    const target = path.join(root, "job-1");
    await writeFile(path.join(target, "a.txt"), 10);
    await writeFile(path.join(target, "sub", "deep", "b.bin"), 300);
    await fs.mkdir(path.join(target, "empty"));

    const result = await removeTree(target, { root });

    assert.equal(result.existed, true);
    assert.equal(result.removed, true);
    assert.equal(result.bytes, 310);
    assert.equal(result.files, 2);
    assert.equal(result.dirs, 4); // target, sub, deep, empty
    assert.equal(result.failureCount, 0);
    assert.equal(await exists(target), false);
    assert.equal(await exists(root), true, "the root itself is never removed");
    await fs.rmdir(root);
  });

  it("removes a single file target", async () => {
    const root = await temp.dir("root");
    const target = path.join(root, "transcript.log");
    await writeFile(target, 42);
    const result = await removeTree(target, { root });
    assert.deepEqual([result.removed, result.bytes, result.files, result.dirs], [true, 42, 1, 0]);
    await fs.rmdir(root);
  });

  it("treats a missing target as success, so a repeat is harmless", async () => {
    const root = await temp.dir("root");
    const target = path.join(root, "never-created");
    for (let round = 0; round < 2; round += 1) {
      const result = await removeTree(target, { root });
      assert.equal(result.existed, false);
      assert.equal(result.removed, true);
    }
    const underMissingParent = await removeTree(path.join(root, "no", "such", "dir"), { root });
    assert.equal(underMissingParent.removed, true);
    await fs.rmdir(root);
  });

  it("treats a missing root as nothing to remove", async () => {
    const root = path.join(temp.path, "absent-root");
    const result = await removeTree(path.join(root, "x"), { root });
    assert.deepEqual([result.existed, result.removed], [false, true]);
  });

  it("refuses the root itself, anything outside it, and relative paths", async () => {
    const root = await temp.dir("root");
    const outside = await temp.dir("outside");
    await writeFile(path.join(outside, "keep.txt"));

    const refused = [
      root,
      outside,
      path.join(outside, "keep.txt"),
      path.join(root, "..", path.basename(outside)),
      path.dirname(root),
      `${root}-sibling`,
    ];
    for (const target of refused) {
      await assert.rejects(removeTree(target, { root }), UnsafePathError, target);
    }
    await assert.rejects(removeTree("relative/path", { root }), UnsafePathError);
    await assert.rejects(removeTree(path.join(root, "x"), { root: "relative" }), UnsafePathError);
    assert.equal(await exists(path.join(outside, "keep.txt")), true);

    await fs.rm(outside, { recursive: true });
    await fs.rmdir(root);
  });

  it("refuses a root shallow enough to be a system directory", async () => {
    const shallow = path.resolve("/home");
    await assert.rejects(removeTree(path.join(shallow, "someone"), { root: shallow }), (error) => {
      assert.ok(error instanceof UnsafePathError);
      assert.match(error.message, /shallow root/u);
      return true;
    });
  });

  it("unlinks a link inside the tree without touching what it points to", async () => {
    const root = await temp.dir("root");
    const outside = await temp.dir("outside");
    await writeFile(path.join(outside, "precious.txt"), 5);
    const target = path.join(root, "workspace");
    await writeFile(path.join(target, "own.txt"), 3);
    await linkDir(outside, path.join(target, "escape"));

    const result = await removeTree(target, { root });

    assert.equal(result.removed, true);
    assert.equal(result.links, 1);
    assert.equal(result.bytes, 3, "bytes behind the link are not counted as freed");
    assert.equal(await exists(path.join(outside, "precious.txt")), true);
    await fs.rm(outside, { recursive: true });
    await fs.rmdir(root);
  });

  it("removes only the link when the target itself is a link", async () => {
    const root = await temp.dir("root");
    const outside = await temp.dir("outside");
    await writeFile(path.join(outside, "precious.txt"));
    const target = path.join(root, "looks-like-a-workspace");
    await linkDir(outside, target);

    const result = await removeTree(target, { root });

    assert.deepEqual([result.removed, result.links, result.files], [true, 1, 0]);
    assert.equal(await exists(target), false);
    assert.equal(await exists(path.join(outside, "precious.txt")), true);
    await fs.rm(outside, { recursive: true });
    await fs.rmdir(root);
  });

  it("refuses a target reached through a link that leaves the root", async () => {
    const root = await temp.dir("root");
    const outside = await temp.dir("outside");
    await writeFile(path.join(outside, "victim", "data.txt"));
    await linkDir(outside, path.join(root, "tunnel"));

    // As written the path is inside the root; resolved, it is not.
    await assert.rejects(
      removeTree(path.join(root, "tunnel", "victim"), { root }),
      UnsafePathError,
    );
    assert.equal(await exists(path.join(outside, "victim", "data.txt")), true);

    await fs.rm(path.join(root, "tunnel"), { recursive: false, force: true }).catch(async () => {
      await fs.rmdir(path.join(root, "tunnel"));
    });
    await fs.rm(outside, { recursive: true });
    await fs.rmdir(root);
  });

  it("removes a dangling link", async () => {
    const root = await temp.dir("root");
    const target = path.join(root, "dangling");
    await linkDir(path.join(root, "does-not-exist"), target);
    const result = await removeTree(target, { root });
    assert.deepEqual([result.existed, result.removed, result.links], [true, true, 1]);
    await fs.rmdir(root);
  });

  it("retries a briefly locked file with growing backoff", async () => {
    const root = await temp.dir("root");
    const target = path.join(root, "job");
    await writeFile(path.join(target, "locked.txt"), 7);
    let failuresLeft = 3;
    const sleeps: number[] = [];

    const result = await removeTree(target, {
      root,
      baseDelayMs: 10,
      fs: flaky((operation, file) =>
        operation === "unlink" && file.endsWith("locked.txt") && failuresLeft-- > 0
          ? "EBUSY"
          : undefined,
      ),
      sleep: (ms) => {
        sleeps.push(ms);
        return Promise.resolve();
      },
    });

    assert.equal(result.removed, true);
    assert.equal(result.bytes, 7);
    assert.deepEqual(sleeps, [10, 20, 40]);
    await fs.rmdir(root);
  });

  for (const code of ["EPERM", "EBUSY", "ENOTEMPTY", "EACCES"]) {
    it(`retries ${code} on a directory removal`, async () => {
      const root = await temp.dir("root");
      const target = path.join(root, "job");
      await fs.mkdir(target);
      let failuresLeft = 2;
      const result = await removeTree(target, {
        root,
        fs: flaky((operation) => (operation === "rmdir" && failuresLeft-- > 0 ? code : undefined)),
        sleep: () => Promise.resolve(),
      });
      assert.equal(result.removed, true);
      assert.equal(await exists(target), false);
      await fs.rmdir(root);
    });
  }

  it("clears a file written into a directory while it was being removed", async () => {
    const root = await temp.dir("root");
    const target = path.join(root, "job");
    await writeFile(path.join(target, "first.txt"));
    let raced = false;
    const base = flaky(() => undefined);
    const racing: RemoveFs = {
      ...base,
      rmdir: async (directory) => {
        if (!raced && directory === target) {
          raced = true;
          await writeFile(path.join(target, "late.txt"), 9); // a straggling writer
        }
        await fs.rmdir(directory); // really fails with ENOTEMPTY the first time
      },
    };

    const result = await removeTree(target, { root, fs: racing, sleep: () => Promise.resolve() });

    assert.equal(result.removed, true);
    assert.equal(result.files, 2);
    assert.equal(await exists(target), false);
    await fs.rmdir(root);
  });

  it("reports what it could not delete, keeps going, and does not throw", async () => {
    const root = await temp.dir("root");
    const target = path.join(root, "job");
    await writeFile(path.join(target, "stuck.txt"), 4);
    await writeFile(path.join(target, "fine.txt"), 6);
    const sleeps: number[] = [];

    const result = await removeTree(target, {
      root,
      retries: 2,
      fs: flaky((operation, file) =>
        operation === "unlink" && file.endsWith("stuck.txt") ? "EPERM" : undefined,
      ),
      sleep: (ms) => {
        sleeps.push(ms);
        return Promise.resolve();
      },
    });

    assert.equal(result.removed, false);
    assert.equal(result.failureCount, 1, "the parent directory is not reported a second time");
    assert.equal(result.failures[0]?.code, "EPERM");
    assert.equal(result.failures[0]?.path, path.join(target, "stuck.txt"));
    assert.equal(result.bytes, 6, "the sibling was still removed");
    assert.equal(sleeps.length, 2);
    assert.equal(await exists(path.join(target, "fine.txt")), false);

    const second = await removeTree(target, { root });
    assert.equal(second.removed, true, "a later run finishes the job");
    await fs.rmdir(root);
  });

  it("does not retry an error that waiting cannot fix", async () => {
    const root = await temp.dir("root");
    const target = path.join(root, "job");
    await writeFile(path.join(target, "odd.txt"));
    let calls = 0;
    const result = await removeTree(target, {
      root,
      fs: flaky((operation) => {
        if (operation !== "unlink") return undefined;
        calls += 1;
        return "EIO";
      }),
      sleep: () => assert.fail("must not sleep"),
    });
    assert.equal(result.removed, false);
    assert.equal(calls, 1);
    await removeTree(target, { root });
    await fs.rmdir(root);
  });

  it("stops waiting once the retry budget is spent", async () => {
    const root = await temp.dir("root");
    const target = path.join(root, "job");
    for (let index = 0; index < 5; index += 1) {
      await writeFile(path.join(target, `locked-${String(index)}.txt`));
    }
    let slept = 0;
    const result = await removeTree(target, {
      root,
      baseDelayMs: 100,
      maxDelayMs: 100,
      retries: 50,
      retryBudgetMs: 250,
      fs: flaky((operation) => (operation === "unlink" ? "EBUSY" : undefined)),
      sleep: (ms) => {
        slept += ms;
        return Promise.resolve();
      },
    });
    assert.equal(result.removed, false);
    assert.equal(result.failureCount, 5);
    assert.equal(slept, 300, "three waits in total, not fifty per file");
    await removeTree(target, { root });
    await fs.rmdir(root);
  });

  it("removes read-only files and files under a read-only directory", async () => {
    const root = await temp.dir("root");
    const target = path.join(root, "job");
    const packDir = path.join(target, "objects");
    await writeFile(path.join(packDir, "pack.idx"), 8);
    await fs.chmod(path.join(packDir, "pack.idx"), 0o444);
    await fs.chmod(packDir, 0o555);

    const result = await removeTree(target, { root, baseDelayMs: 1 });

    assert.equal(result.removed, true, JSON.stringify(result.failures));
    assert.equal(result.bytes, 8);
    await fs.rmdir(root);
  });

  it("removes a tree whose paths are longer than 260 characters", async () => {
    const root = await temp.dir("root");
    const target = path.join(root, "deep");
    let deepest = target;
    while (deepest.length < 400) deepest = path.join(deepest, "segment-".padEnd(40, "x"));
    await writeFile(path.join(deepest, "leaf.txt"), 2);

    const result = await removeTree(target, { root });

    assert.equal(result.removed, true, JSON.stringify(result.failures));
    assert.equal(result.bytes, 2);
    await fs.rmdir(root);
  });

  it("caps the listed failures but counts them all", async () => {
    const root = await temp.dir("root");
    const target = path.join(root, "job");
    for (let index = 0; index < 25; index += 1) {
      await writeFile(path.join(target, `f${String(index)}`));
    }
    const result = await removeTree(target, {
      root,
      retries: 0,
      fs: flaky((operation) => (operation === "unlink" ? "EBUSY" : undefined)),
    });
    assert.equal(result.failureCount, 25);
    assert.equal(result.failures.length, 20);
    await removeTree(target, { root });
    await fs.rmdir(root);
  });
});
