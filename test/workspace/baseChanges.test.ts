import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";

import { readBaseChanges } from "../../src/workspace/baseChanges.js";
import type { BaseChangeLimits, BaseChanges } from "../../src/workspace/baseChanges.js";
import type { Origin, TempRoot } from "./support/harness.js";
import { makeOrigin, makeTempRoot } from "./support/harness.js";
import type { HostRig } from "./support/rig.js";
import { makeHostRig } from "./support/rig.js";

const text = (count: number, word = "line"): string =>
  Array.from({ length: count }, (_, i) => `${word} ${String(i)}\n`).join("");
const known = (found: BaseChanges | "unknown" | null): BaseChanges | null => {
  assert.ok(found !== "unknown");
  return found;
};
const ROOMY: BaseChangeLimits = { maxFiles: 20, maxLines: 200 };

describe("readBaseChanges", () => {
  let root: TempRoot;
  let origin: Origin;
  let rig: HostRig;
  let branchNo = 0;

  before(async () => {
    root = await makeTempRoot();
    origin = await makeOrigin(root);
    const seed = { "src/a.txt": text(10), "src/b.txt": text(10), "src/[ab].txt": "odd\n" };
    await origin.commit("main", seed, "seed");
    rig = await makeHostRig(root, origin, "work");
  });
  after(async () => {
    assert.deepEqual(rig.tracker.active(), []);
    await root.dispose();
  });

  /** Commits `own` on a branch and `base` on a base branch of its own, then reads. */
  async function read(
    own: Record<string, string>,
    base: Record<string, string>,
    limits = ROOMY,
    mergeBack = false,
  ): Promise<BaseChanges | null> {
    branchNo += 1;
    const [branch, target] = [`work-${String(branchNo)}`, `base-${String(branchNo)}`];
    await origin.branch(target, "main");
    await origin.branch(branch, "main");
    let head = await origin.commit(branch, own, "work");
    await origin.commit(target, base, "the base moves");
    if (mergeBack) {
      await root.git.run(["checkout", "--quiet", branch], { cwd: origin.seed });
      await root.git.run(["merge", "--quiet", "-X", "ours", "-m", "update", target], {
        cwd: origin.seed,
        identity: { name: "alice", email: "alice.invalid" },
      });
      head = await origin.commit(branch, { "src/after.txt": "after\n" }, "more work");
    }
    const lease = await rig.checkout(branch, head);
    try {
      const { workspace } = lease;
      const tip = await rig.host.fetchBranch(workspace, target, { url: origin.url });
      return known(await readBaseChanges(root.git, workspace, tip, limits));
    } finally {
      await lease.release();
    }
  }

  it("is null when the base changed only other files, or was merged in since", async () => {
    assert.equal(await read({ "src/a.txt": "mine\n" }, { "src/b.txt": "theirs\n" }), null);
    const both = [{ "src/a.txt": "mine\n" }, { "src/a.txt": "theirs\n" }] as const;
    assert.equal(await read(...both, ROOMY, true), null);
  });

  it("gives the base's own diff of the files changed on both sides", async () => {
    const found = await read(
      { "src/a.txt": `${text(10)}mine\n`, "src/[ab].txt": "mine\n" },
      { "src/a.txt": `theirs\n${text(10)}`, "src/b.txt": "no part of it\n" },
    );
    assert.deepEqual(
      found?.files.map(({ path }) => path),
      ["src/a.txt"],
    );
    const [file] = found?.files ?? [];
    assert.match(file?.diff ?? "", /^\+theirs$/mu);
    assert.doesNotMatch(file?.diff ?? "", /mine|no part/u);
    assert.match(file?.blob ?? "", /^[0-9a-f]{40}/u);
    assert.equal(file?.partial, false);
  });

  it("keeps to the limits and names every file all the same", async () => {
    const own = { "src/a.txt": "mine\n", "src/b.txt": "mine\n", "bin/x.bin": "\0mine" };
    const base = { "src/a.txt": text(60, "long"), "src/b.txt": "short\n", "bin/x.bin": "\0a" };
    const shown = async (limits: BaseChangeLimits) =>
      (await read(own, base, limits))?.files.map(({ path, diff }) => [path, diff !== null]);
    // The long file's one hunk does not fit; the short one's does.
    const short = [
      ["bin/x.bin", false],
      ["src/a.txt", false],
      ["src/b.txt", true],
    ];
    assert.deepEqual(await shown({ maxFiles: 20, maxLines: 40 }), short);
    assert.deepEqual(await shown({ maxFiles: 1, maxLines: 200 }), short);
    assert.deepEqual(
      (await shown({ maxFiles: 20, maxLines: 0 }))?.map(([, diff]) => diff),
      [false, false, false],
    );
  });

  it("keeps the files in which the base worked nearest to the change, not those with the smallest diffs", async () => {
    const lines = Array.from({ length: 40 }, (_, i) => `row ${String(i)}`);
    const put = (at: number, ...words: string[]) =>
      `${[...lines.slice(0, at), ...words, ...lines.slice(at + 1)].join("\n")}\n`;
    const plain = put(0, "row 0");
    await origin.commit("main", { "src/far.txt": plain, "src/near.txt": plain }, "two files");
    const found = await read(
      { "src/far.txt": put(0, "mine"), "src/near.txt": put(30, "mine") },
      { "src/far.txt": put(39, "x"), "src/near.txt": put(31, "a", "b", "c", "d") },
      { maxFiles: 1, maxLines: 200 },
    );
    assert.deepEqual(
      found?.files.map(({ path, diff }) => [path, diff !== null]),
      [
        ["src/far.txt", false],
        ["src/near.txt", true],
      ],
    );
  });

  it("answers unknown, not null, when the two have no commit in common", async () => {
    await root.git.run(["checkout", "--quiet", "--orphan", "base-alone"], { cwd: origin.seed });
    await origin.commit("base-alone", { "src/a.txt": "another history\n" }, "a new root");
    const head = await originHead();
    const lease = await rig.checkout("work-alone", head);
    try {
      const auth = { url: origin.url };
      const tip = await rig.host.fetchBranch(lease.workspace, "base-alone", auth);
      assert.equal(await readBaseChanges(root.git, lease.workspace, tip, ROOMY), "unknown");
    } finally {
      await lease.release();
    }
  });

  async function originHead(): Promise<string> {
    await origin.branch("work-alone", "main");
    return origin.commit("work-alone", { "src/a.txt": "mine\n" }, "work");
  }

  it("only names a file that is too large for one git command to print", async () => {
    const large = `${"x".repeat(1024 * 1024)}\n`;
    const found = await read({ "src/a.txt": "mine\n" }, { "src/a.txt": large });
    assert.deepEqual(
      found?.files.map(({ path, diff }) => [path, diff]),
      [["src/a.txt", null]],
    );
  });

  it("shows a file the base deleted, which has no contents there", async () => {
    const gone = await readDeleted();
    assert.deepEqual(
      gone?.files.map(({ path, blob }) => [path, blob]),
      [["src/a.txt", null]],
    );
    assert.match(gone?.files[0]?.diff ?? "", /^deleted file mode/mu);
  });

  async function readDeleted(): Promise<BaseChanges | null> {
    await origin.branch("base-gone", "main");
    await root.git.run(["rm", "--quiet", "src/a.txt"], { cwd: origin.seed });
    await origin.commit("base-gone", { "src/new.txt": "moved\n" }, "delete");
    await origin.branch("work-gone", "main");
    const head = await origin.commit("work-gone", { "src/a.txt": "mine\n" }, "work");
    const lease = await rig.checkout("work-gone", head);
    try {
      const auth = { url: origin.url };
      const tip = await rig.host.fetchBranch(lease.workspace, "base-gone", auth);
      return known(await readBaseChanges(root.git, lease.workspace, tip, ROOMY));
    } finally {
      await lease.release();
    }
  }
});
