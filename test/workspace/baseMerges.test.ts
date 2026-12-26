import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import { after, before, describe, it } from "node:test";

import type { BaseMergesInput } from "../../src/workspace/baseMerges.js";
import { readBaseMerges } from "../../src/workspace/baseMerges.js";
import type { TempRoot } from "./support/harness.js";
import { makeTempRoot, TEST_IDENTITY } from "./support/harness.js";

/** Content by path. */
type Files = Readonly<Record<string, string>>;

const lines = (...changed: readonly (readonly [number, string])[]): string => {
  const all = Array.from({ length: 30 }, (_, index) => `line ${String(index + 1)}`);
  for (const [number, text] of changed) all[number - 1] = text;
  return `${all.join("\n")}\n`;
};
const plain = lines();
const theirs = lines([20, "theirs"]);
const ours = lines([2, "ours"]);
const both = lines([2, "ours"], [20, "theirs"]);

describe("readBaseMerges", () => {
  let root: TempRoot;
  let at: { cwd: string; gitDir: string };

  before(async () => {
    root = await makeTempRoot();
    const cwd = path.join(root.dir, "host");
    await mkdir(cwd);
    await root.git.run(["init", "--quiet", "--bare", "--", "repo.git"], { cwd });
    at = { cwd, gitDir: path.join(cwd, "repo.git") };
  });
  after(() => root.dispose());

  let trees = 0;
  const commit = async (files: Files, ...parents: string[]): Promise<string> => {
    const { git } = root;
    const index = { ...at, env: { GIT_INDEX_FILE: path.join(at.cwd, `index-${String(trees++)}`) } };
    for (const [name, content] of Object.entries(files)) {
      const id = await git.text(["hash-object", "-w", "--stdin"], { ...at, stdin: content });
      await git.run(["update-index", "--add", "--cacheinfo", `100644,${id},${name}`], index);
    }
    const tree = await git.text(["write-tree"], index);
    const from = parents.flatMap((one) => ["-p", one]);
    return git.text(["commit-tree", ...from, "-m", "x", tree], { ...at, identity: TEST_IDENTITY });
  };
  const read = (head: string, baseTip: string, more: Partial<BaseMergesInput> = {}) =>
    readBaseMerges(root.git, at, { head, baseTip, now: () => 0, ...more });
  /** A branch with one change of its own and a base with one, both in file `a`. */
  const start = async () => {
    const from = await commit({ a: plain });
    return {
      from,
      branch: await commit({ a: ours }, from),
      base: await commit({ a: theirs }, from),
    };
  };

  it("finds nothing in a head without a merge, and in a merge git made", async () => {
    const { branch, base } = await start();
    assert.deepEqual(await read(branch, base), { merges: [], found: [], unjudged: [] });
    const merge = await commit({ a: both }, branch, base);
    assert.deepEqual(await read(merge, base), {
      merges: [{ merge, parents: [branch, base] }],
      found: [],
      unjudged: [],
    });
  });

  it("names the merge and the file, also with commits after it and its parents turned round", async () => {
    const { branch, base } = await start();
    for (const parents of [
      [branch, base],
      [base, branch],
    ]) {
      const merge = await commit({ a: ours }, ...parents);
      const head = await commit({ a: ours, n: "n\n" }, merge);
      assert.deepEqual((await read(head, base)).found, [{ merge, lost: ["a"], gone: [] }]);
    }
  });

  it("looks at a merge although the base has moved on since", async () => {
    const { branch, base } = await start();
    const merge = await commit({ a: ours }, branch, base);
    const tip = await commit({ a: theirs, later: "l\n" }, base);
    assert.deepEqual((await read(merge, tip)).found, [{ merge, lost: ["a"], gone: [] }]);
  });

  it("finds what an earlier merge lost behind a later clean one", async () => {
    const { branch, base } = await start();
    const first = await commit({ a: ours }, branch, base);
    const tip = await commit({ a: theirs, later: "l\n" }, base);
    const second = await commit({ a: ours, later: "l\n" }, first, tip);
    const seen = await read(second, tip);
    assert.deepEqual(
      seen.merges.map(({ merge }) => merge),
      [second, first],
    );
    assert.deepEqual(seen.found, [{ merge: first, lost: ["a"], gone: [] }]);
  });

  it("is content when a later commit brings the change back", async () => {
    const { branch, base } = await start();
    const merge = await commit({ a: ours }, branch, base);
    const repaired = await commit({ a: both }, merge);
    assert.deepEqual((await read(repaired, base)).found, []);
    // Also when the branch worked on the lines beside it afterwards.
    const beside = lines([2, "ours"], [20, "theirs"], [21, "ours too"]);
    assert.deepEqual((await read(await commit({ a: beside }, repaired), base)).found, []);
  });

  it("does not take another change of the same lines for the lost one", async () => {
    const { branch, base } = await start();
    const merge = await commit({ a: ours }, branch, base);
    const other = await commit({ a: lines([2, "ours"], [20, "something else"]) }, merge);
    assert.deepEqual((await read(other, base)).found, [{ merge, lost: ["a"], gone: [] }]);
  });

  it("still names a file that a later commit removed: the purpose is not known here", async () => {
    const { branch, base } = await start();
    const merge = await commit({ a: ours, k: "k\n" }, branch, base);
    const removed = await commit({ k: "k\n" }, merge);
    assert.deepEqual((await read(removed, base)).found, [{ merge, lost: ["a"], gone: [] }]);
  });

  it("does not look at a merge of two branches of the pull request", async () => {
    const { from, branch, base } = await start();
    const side = await commit({ a: plain, s: "s\n" }, from);
    const joined = await commit({ a: ours }, branch, side);
    assert.deepEqual((await read(joined, base)).merges, []);
  });

  it("looks at a merge of the base together with another branch", async () => {
    const { from, branch, base } = await start();
    const side = await commit({ a: plain, s: "s\n" }, from);
    const merge = await commit({ a: ours, s: "s\n" }, branch, side, base);
    assert.deepEqual((await read(merge, base)).found, [{ merge, lost: ["a"], gone: [] }]);
  });

  it("says apart which files the branch no longer had", async () => {
    const from = await commit({ a: plain, k: "k\n" });
    const branch = await commit({ k: "k\n" }, from);
    const base = await commit({ a: theirs, k: "k\n" }, from);
    const merge = await commit({ k: "k\n" }, branch, base);
    assert.deepEqual((await read(merge, base)).found, [{ merge, lost: [], gone: ["a"] }]);
  });

  it("leaves out ignored files and skipped merges, but lists every merge", async () => {
    const { branch, base } = await start();
    const merge = await commit({ a: ours }, branch, base);
    const listed = [{ merge, parents: [branch, base] }];
    const nothing = { merges: listed, found: [], unjudged: [] };
    assert.deepEqual(await read(merge, base, { ignore: (name) => name === "a" }), nothing);
    assert.deepEqual(await read(merge, base, { skip: new Set([merge]) }), nothing);
  });

  it("does not judge sides without a commit in common", async () => {
    const { branch } = await start();
    const stranger = await commit({ z: "z\n" });
    const merge = await commit({ a: ours, z: "z\n" }, branch, stranger);
    const seen = await read(merge, stranger);
    assert.deepEqual(seen.unjudged, [{ merge, because: "no-common-commit" }]);
    assert.deepEqual(seen.found, []);
  });

  it("says which merges it did not reach, by number and by time", async () => {
    const { branch, base } = await start();
    const first = await commit({ a: ours }, branch, base);
    const tip = await commit({ a: theirs, later: "l\n" }, base);
    const second = await commit({ a: ours }, first, tip);
    const few = await read(second, tip, { limits: { merges: 1, ms: 1000 } });
    assert.deepEqual(few.found, [{ merge: second, lost: ["later"], gone: [] }]);
    assert.deepEqual(few.unjudged, [{ merge: first, because: "too-many-merges" }]);
    let clock = 0;
    const slow = await read(second, tip, {
      now: () => (clock += 600),
      limits: { merges: 9, ms: 1000 },
    });
    assert.deepEqual(slow.unjudged, [{ merge: first, because: "too-long" }]);
    // A merge that needs no look does not use up the number.
    const skipped = { skip: new Set([second]), limits: { merges: 1, ms: 1000 } };
    assert.deepEqual((await read(second, tip, skipped)).unjudged, []);
  });

  it("throws when git cannot read a commit", async () => {
    const { base } = await start();
    await assert.rejects(read("0123456789".repeat(4), base));
  });
});
