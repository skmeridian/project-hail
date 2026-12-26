import assert from "node:assert/strict";
import { chmod, mkdir, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { after, before, describe, it } from "node:test";

import { KeyedLock } from "../../src/workspace/lock.js";
import { isInside, safeDirName } from "../../src/workspace/paths.js";
import { assertLinear } from "../util/growth.js";
import {
  clearStaleGitLocks,
  pathExists,
  removeTree,
  withScratch,
} from "../../src/workspace/remove.js";
import type { TempRoot } from "./support/harness.js";
import { makeTempRoot, memoryAdvisory } from "./support/harness.js";

describe("removeTree", () => {
  let root: TempRoot;
  before(async () => {
    root = await makeTempRoot();
  });
  after(async () => {
    await root.dispose();
  });

  it("refuses the root itself and anything outside it", async () => {
    const outside = path.join(root.dir, "..", "somewhere-else");
    await assert.rejects(removeTree(root.dir, root.dir), /outside the work root/u);
    await assert.rejects(removeTree(root.dir, outside), /outside the work root/u);
    await assert.rejects(
      removeTree(path.join(root.dir, "a"), path.join(root.dir, "a", "..", "b")),
      /outside the work root/u,
    );
  });

  it("succeeds when the target is already gone", async () => {
    await removeTree(root.dir, path.join(root.dir, "never-existed"));
  });

  it("unlinks a link without touching what it points at", async (t) => {
    const keep = path.join(root.dir, "keep");
    const doomed = path.join(root.dir, "doomed");
    await mkdir(keep);
    await writeFile(path.join(keep, "precious.txt"), "keep me", "utf8");
    await mkdir(doomed);
    try {
      // A junction needs no special privilege on Windows; elsewhere this is a symlink.
      await symlink(keep, path.join(doomed, "link"), "junction");
    } catch {
      t.skip("links cannot be created here");
      return;
    }
    await removeTree(root.dir, doomed);
    assert.equal(await pathExists(doomed), false);
    assert.equal(await pathExists(path.join(keep, "precious.txt")), true);
    await removeTree(root.dir, keep);
  });

  it("removes read-only files and directories", async () => {
    const tree = path.join(root.dir, "readonly");
    await mkdir(path.join(tree, "sub"), { recursive: true });
    await writeFile(path.join(tree, "sub", "pack.bin"), "data", "utf8");
    await chmod(path.join(tree, "sub", "pack.bin"), 0o444);
    await chmod(path.join(tree, "sub"), 0o555);
    await removeTree(root.dir, tree);
    assert.equal(await pathExists(tree), false);
  });

  it("clears lock files a killed git left behind and nothing else", async () => {
    const gitDir = path.join(root.dir, "stale", ".git");
    await mkdir(path.join(gitDir, "refs", "heads", "topic"), { recursive: true });
    await mkdir(path.join(gitDir, "objects", "pack"), { recursive: true });
    await writeFile(path.join(gitDir, "index.lock"), "");
    await writeFile(path.join(gitDir, "refs", "heads", "topic", "a.lock"), "");
    await writeFile(path.join(gitDir, "objects", "pack", "tmp_pack_abc"), "");
    await writeFile(path.join(gitDir, "refs", "heads", "main"), "ref");
    await writeFile(path.join(gitDir, "objects", "pack", "pack-1.pack"), "");
    // Fresh lock files may belong to a git process that is still running.
    assert.equal(await clearStaleGitLocks(gitDir, new Date()), 0);
    assert.equal(await clearStaleGitLocks(gitDir, new Date(Date.now() + 3_600_000)), 3);
    assert.equal(await pathExists(path.join(gitDir, "refs", "heads", "main")), true);
    assert.equal(await pathExists(path.join(gitDir, "objects", "pack", "pack-1.pack")), true);
    await removeTree(root.dir, path.join(root.dir, "stale"));
  });
});

describe("paths", () => {
  it("keeps untrusted names inside one safe directory component", () => {
    const name = safeDirName("j", "octo-org/widgets#12:../../etc");
    assert.match(name, /^j-[a-z0-9_-]+-[0-9a-f]{12}$/u);
    assert.equal(name.includes(".."), false);
    assert.ok(name.length <= 50);
    // Inputs that differ only by case or punctuation never share a directory.
    assert.notEqual(safeDirName("t", "Octo/Widgets#1"), safeDirName("t", "octo/widgets#1"));
    assert.notEqual(safeDirName("t", "a/b#1"), safeDirName("t", "a_b#1"));
    assert.match(safeDirName("t", "///"), /^t-[0-9a-f]{12}$/u);
  });

  it("makes a name in time that grows with the text", () => {
    assertLinear((text) => safeDirName("t", `a${text}a`), ["-", "_", "-/", "a-"]);
  });

  it("judges containment on resolved paths", () => {
    const root = path.resolve("work");
    assert.equal(isInside(root, path.join(root, "jobs", "x")), true);
    assert.equal(isInside(root, root), false);
    assert.equal(isInside(root, path.join(root, "..", "work-other")), false);
    assert.equal(isInside(root, path.join(root, "jobs", "..", "..", "x")), false);
  });
});

describe("KeyedLock", () => {
  it("runs holders of one key in arrival order and different keys independently", async () => {
    const lock = new KeyedLock(memoryAdvisory());
    const order: string[] = [];
    let openFirst: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      openFirst = resolve;
    });
    const first = lock.withLock("a", async () => {
      await gate;
      order.push("a1");
    });
    const second = lock.withLock("a", () => Promise.resolve(order.push("a2")));
    await lock.withLock("b", () => Promise.resolve(order.push("b1")));
    openFirst();
    await Promise.all([first, second]);
    assert.deepEqual(order, ["b1", "a1", "a2"]);
    assert.equal(lock.activeKeys, 0);
  });

  it("releases when the holder throws, and an aborted waiter stops at once", async () => {
    const lock = new KeyedLock(memoryAdvisory());
    await assert.rejects(
      lock.withLock("a", () => Promise.reject(new Error("boom"))),
      /boom/u,
    );
    const release = await lock.acquire("a");
    const controller = new AbortController();
    const waiter = lock.withLock("a", () => Promise.resolve("ran"), controller.signal);
    const order: string[] = [];
    const behind = lock.withLock("a", () => Promise.resolve(order.push("behind")));
    controller.abort(new Error("gave up"));
    // The aborted waiter stops while the lock is still held by someone else.
    await assert.rejects(waiter, /gave up/u);
    assert.deepEqual(order, []);
    await release();
    await behind;
    assert.deepEqual(order, ["behind"]);
    assert.equal(await lock.withLock("a", () => Promise.resolve("next")), "next");
    assert.equal(lock.activeKeys, 0);
  });

  it("takes the cross-process lock inside the in-process turn", async () => {
    const held: string[] = [];
    let concurrent = 0;
    let worst = 0;
    const lock = new KeyedLock((key) => {
      held.push(key);
      concurrent += 1;
      worst = Math.max(worst, concurrent);
      return Promise.resolve(() => {
        concurrent -= 1;
        return Promise.resolve();
      });
    });
    await Promise.all([1, 2, 3].map(() => lock.withLock("k", () => Promise.resolve())));
    assert.deepEqual(held, ["k", "k", "k"]);
    assert.equal(worst, 1);
  });
});

describe("withScratch", () => {
  const held = (): Promise<void> => Promise.reject(new Error("EBUSY"));

  it("removes the files after the work, also when it fails", async () => {
    const removed: string[] = [];
    const remove = (target: string): Promise<void> => {
      removed.push(target);
      return Promise.resolve();
    };
    assert.equal(await withScratch(["a", "b"], () => Promise.resolve(7), remove), 7);
    const failing = withScratch(["c"], () => Promise.reject(new Error("work")), remove);
    await assert.rejects(failing, /work/u);
    assert.deepEqual(removed, ["a", "b", "c"]);
  });

  it("calls a file that stays held a transient error, and keeps the work's own error", async () => {
    await assert.rejects(
      withScratch(["a"], () => Promise.resolve(7), held),
      { name: "TransientError" },
    );
    await assert.rejects(
      withScratch(["a"], () => Promise.reject(new Error("work")), held),
      /work/u,
    );
  });
});
