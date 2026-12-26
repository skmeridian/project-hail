import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import { after, before, describe, it } from "node:test";

import { readMergedBase } from "../../src/workspace/lostBase.js";
import type { TempRoot } from "./support/harness.js";
import { makeTempRoot, TEST_IDENTITY } from "./support/harness.js";

/** Content by path. `x:` before a path makes the file executable. */
type Files = Readonly<Record<string, string>>;

const lines = (...changed: readonly (readonly [number, string])[]): string => {
  const all = Array.from({ length: 30 }, (_, index) => `line ${String(index + 1)}`);
  for (const [number, text] of changed) all[number - 1] = text;
  return `${all.join("\n")}\n`;
};
const crlf = (text: string): string => text.replaceAll("\n", "\r\n");

describe("readMergedBase", () => {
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
      const mode = name.startsWith("x:") ? "100755" : "100644";
      const entry = `${mode},${id},${name.replace(/^x:/u, "")}`;
      await git.run(["update-index", "--add", "--cacheinfo", entry], index);
    }
    const tree = await git.text(["write-tree"], index);
    const from = parents.flatMap((one) => ["-p", one]);
    return git.text(["commit-tree", ...from, "-m", "x", tree], { ...at, identity: TEST_IDENTITY });
  };
  /** The branch and the base part from `point`; the run merges the base and ends with `result`. */
  const lostIn = async (point: Files, branch: Files, base: Files, result: Files) => {
    const from = await commit(point);
    const remoteHead = await commit(branch, from);
    const tip = await commit(base, from);
    const newHead = await commit(result, remoteHead, tip);
    return readMergedBase(root.git, at, { remoteHead, newHead }, () => Promise.resolve(tip));
  };

  const plain = lines();
  const theirs = lines([20, "theirs"]);
  const ours = lines([2, "ours"]);
  const both = lines([2, "ours"], [20, "theirs"]);
  const binary = (end: string): string => `\0\u0001binary\0${end}`;
  const cases: readonly [string, Files, Files, Files, Files, readonly string[]][] = [
    ["both changes are in", { a: plain }, { a: ours }, { a: theirs }, { a: both }, []],
    ["the base's change is left out", { a: plain }, { a: ours }, { a: theirs }, { a: ours }, ["a"]],
    [
      "it is left out and the fixer changed another line",
      { a: plain },
      { a: ours },
      { a: theirs },
      { a: lines([2, "ours"], [10, "fix"]) },
      ["a"],
    ],
    [
      "a file only the base changed keeps its old content",
      { a: plain, b: plain },
      { a: plain, b: ours },
      { a: theirs, b: plain },
      { a: plain, b: ours },
      ["a"],
    ],
    [
      "a file the base added is missing",
      { a: plain },
      { a: ours },
      { a: plain, n: "n\n" },
      { a: ours },
      ["n"],
    ],
    [
      "a file the base deleted is still there",
      { a: plain, d: "d\n" },
      { a: ours, d: "d\n" },
      { a: plain },
      { a: ours, d: "d\n" },
      ["d"],
    ],
    [
      "the branch deleted a file the base changed, and it stays deleted",
      { a: plain, d: plain },
      { a: ours },
      { a: plain, d: theirs },
      { a: ours },
      [],
    ],
    [
      "the branch moved a file and rewrote it, and the base changed it",
      { a: plain, d: plain },
      { a: ours, e: "nothing of the old text\n" },
      { a: plain, d: theirs },
      { a: ours, e: "nothing of the old text\n" },
      [],
    ],
    [
      "the run deleted a file the base changed",
      { a: plain, d: plain },
      { a: ours, d: plain },
      { a: plain, d: theirs },
      { a: ours },
      ["d"],
    ],
    [
      "the run deleted a file both sides changed",
      { a: plain, d: plain },
      { a: plain, d: ours },
      { a: plain, d: theirs },
      { a: plain },
      ["d"],
    ],
    [
      "a conflict is settled with something of both",
      { a: plain },
      { a: lines([5, "ours"]) },
      { a: lines([5, "theirs"]) },
      { a: lines([5, "ours and theirs"]) },
      [],
    ],
    [
      "a conflict is settled with the branch's side",
      { a: plain },
      { a: lines([5, "ours"]) },
      { a: lines([5, "theirs"]) },
      { a: lines([5, "ours"]) },
      ["a"],
    ],
    [
      "a conflict is settled with the base's side",
      { a: plain },
      { a: lines([5, "ours"]) },
      { a: lines([5, "theirs"]) },
      { a: lines([5, "theirs"]) },
      [],
    ],
    [
      "the branch had the base's change before, beside one of its own",
      { a: plain },
      { a: lines([5, "theirs"], [6, "ours"]) },
      { a: lines([5, "theirs"]) },
      { a: lines([5, "theirs"], [6, "ours"]) },
      [],
    ],
    [
      "the base deleted a file the branch changed, and it stays",
      { a: plain, k: "k\n" },
      { a: ours, k: "k\n" },
      { k: "k\n" },
      { a: ours, k: "k\n" },
      ["a"],
    ],
    [
      "the branch renamed the file and has the change",
      { a: plain },
      { b: ours },
      { a: theirs },
      { b: both },
      [],
    ],
    [
      "the branch renamed the file and lacks it",
      { a: plain },
      { b: ours },
      { a: theirs },
      { b: ours },
      ["b"],
    ],
    [
      "the base renamed the file and it is followed",
      { a: plain },
      { a: ours },
      { b: theirs },
      { b: both },
      [],
    ],
    [
      "the base renamed the file and it is not followed",
      { a: plain },
      { a: ours },
      { b: theirs },
      { a: ours },
      ["a", "b"],
    ],
    [
      "only the mode changed, and it is there",
      { a: plain },
      { a: ours },
      { "x:a": plain },
      { "x:a": ours },
      [],
    ],
    [
      "only the mode changed, and it is not",
      { a: plain },
      { a: ours },
      { "x:a": plain },
      { a: ours },
      ["a"],
    ],
    [
      "a binary file is there",
      { a: "k\n", b: binary("1") },
      { a: "o\n", b: binary("1") },
      { a: "k\n", b: binary("2") },
      { a: "o\n", b: binary("2") },
      [],
    ],
    [
      "a binary file has the old content",
      { a: "k\n", b: binary("1") },
      { a: "o\n", b: binary("1") },
      { a: "k\n", b: binary("2") },
      { a: "o\n", b: binary("1") },
      ["b"],
    ],
    [
      "a binary file both changed keeps the branch's",
      { b: binary("1") },
      { b: binary("o") },
      { b: binary("2") },
      { b: binary("o") },
      ["b"],
    ],
    [
      "the branch went to CRLF and has the change",
      { a: plain },
      { a: crlf(plain) },
      { a: theirs },
      { a: crlf(theirs) },
      [],
    ],
    [
      "the branch went to CRLF and lacks it",
      { a: plain },
      { a: crlf(plain) },
      { a: theirs },
      { a: crlf(plain) },
      ["a"],
    ],
    [
      "the base went to CRLF and the branch's LF stays",
      { a: plain },
      { a: ours },
      { a: crlf(plain) },
      { a: ours },
      ["a"],
    ],
  ];
  /** Both sides collide in these, and the result is neither of the two. */
  const byHand = [
    "the branch deleted a file the base changed, and it stays deleted",
    "the branch moved a file and rewrote it, and the base changed it",
    "a conflict is settled with something of both",
    "the branch went to CRLF and has the change",
  ];
  for (const [name, point, branch, base, result, expected] of cases) {
    it(name, async () => {
      const { lost, settledByHand, goneFromBranch } = await lostIn(point, branch, base, result);
      assert.deepEqual(lost, expected);
      assert.equal(settledByHand, byHand.includes(name) ? 1 : 0);
      // Named, because git cannot tell a file that was moved and rewritten from a deleted one.
      assert.deepEqual(
        goneFromBranch,
        name.startsWith("the branch ") && !("d" in result) && "d" in point ? ["d"] : [],
      );
    });
  }

  it("looks at every merge of the run, not only at the last one", async () => {
    const from = await commit({ a: plain, b: plain });
    const remoteHead = await commit({ a: ours, b: plain }, from);
    const first = await commit({ a: theirs, b: plain }, from);
    const second = await commit({ a: theirs, b: theirs }, first);
    const one = await commit({ a: ours, b: plain }, remoteHead, first);
    const two = await commit({ a: ours, b: theirs }, one, second);
    const heads = { remoteHead, newHead: two };
    const tip = () => Promise.resolve(second);
    assert.deepEqual((await readMergedBase(root.git, at, heads, tip)).lost, ["a"]);
    // What a later commit of the run puts back is there.
    const repaired = await commit({ a: both, b: theirs }, two);
    assert.deepEqual(
      (await readMergedBase(root.git, at, { remoteHead, newHead: repaired }, tip)).lost,
      [],
    );
  });

  it("does not read the base without a merge, and says when nothing can be compared", async () => {
    const from = await commit({ a: plain });
    const remoteHead = await commit({ a: ours }, from);
    const unread = () => Promise.reject(new Error("the base was read"));
    const newHead = await commit({ a: both }, remoteHead);
    assert.deepEqual(
      (await readMergedBase(root.git, at, { remoteHead, newHead }, unread)).lost,
      [],
    );

    const stranger = await commit({ z: "z\n" });
    const joined = { remoteHead, newHead: await commit({ a: ours }, remoteHead, stranger) };
    const tip = () => Promise.resolve(stranger);
    assert.equal((await readMergedBase(root.git, at, joined, tip)).lost, "unknown");
  });
});
