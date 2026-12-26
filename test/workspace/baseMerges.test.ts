import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import { after, before, describe, it } from "node:test";

import type { BaseMergesInput } from "../../src/workspace/baseMerges.js";
import { readBaseMerges } from "../../src/workspace/baseMerges.js";
import type { Exec } from "../../src/workspace/exec.js";
import { NodeExec } from "../../src/workspace/exec.js";
import { GitRunner } from "../../src/workspace/git.js";
import type { TempRoot } from "./support/harness.js";
import { makeTempRoot, TEST_IDENTITY } from "./support/harness.js";

const NEVER = new AbortController().signal;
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
    readBaseMerges(root.git, at, { head, baseTip, deadline: NEVER, ...more });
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
    assert.deepEqual(await read(branch, base), { merges: [], found: [], unjudged: [], judged: [] });
    const merge = await commit({ a: both }, branch, base);
    assert.deepEqual(await read(merge, base), {
      merges: [{ merge, parents: [branch, base], fromBase: [base] }],
      found: [],
      unjudged: [],
      judged: [{ merge, fromBase: [base], lost: [], settled: [], gone: [] }],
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
      assert.deepEqual((await read(head, base)).found, [
        { merge, lost: ["a"], unsure: [], gone: [] },
      ]);
    }
  });

  it("looks at a merge although the base has moved on since", async () => {
    const { branch, base } = await start();
    const merge = await commit({ a: ours }, branch, base);
    const tip = await commit({ a: theirs, later: "l\n" }, base);
    assert.deepEqual((await read(merge, tip)).found, [
      { merge, lost: ["a"], unsure: [], gone: [] },
    ]);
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
    assert.deepEqual(seen.found, [{ merge: first, lost: ["a"], unsure: [], gone: [] }]);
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
    assert.deepEqual((await read(other, base)).found, [
      { merge, lost: ["a"], unsure: [], gone: [] },
    ]);
  });

  it("still names a file that a later commit removed: the purpose is not known here", async () => {
    const { branch, base } = await start();
    const merge = await commit({ a: ours, k: "k\n" }, branch, base);
    const removed = await commit({ k: "k\n" }, merge);
    assert.deepEqual((await read(removed, base)).found, [
      { merge, lost: ["a"], unsure: [], gone: [] },
    ]);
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
    assert.deepEqual((await read(merge, base)).found, [
      { merge, lost: ["a"], unsure: [], gone: [] },
    ]);
  });

  it("says apart which files the branch no longer had", async () => {
    const from = await commit({ a: plain, k: "k\n" });
    const branch = await commit({ k: "k\n" }, from);
    const base = await commit({ a: theirs, k: "k\n" }, from);
    const merge = await commit({ k: "k\n" }, branch, base);
    assert.deepEqual((await read(merge, base)).found, [
      { merge, lost: [], unsure: [], gone: ["a"] },
    ]);
  });

  it("no longer names a file that the base has dropped too, or that the head has again", async () => {
    const from = await commit({ a: plain, k: "k\n" });
    const branch = await commit({ k: "k\n" }, from);
    const base = await commit({ a: theirs, k: "k\n" }, from);
    const merge = await commit({ k: "k\n" }, branch, base);
    assert.deepEqual((await read(merge, await commit({ k: "k\n" }, base))).found, []);
    assert.deepEqual((await read(await commit({ a: plain, k: "k\n" }, merge), base)).found, []);
    const later = await commit({ a: theirs, k: "k\n", l: "l\n" }, base);
    assert.equal((await read(merge, later)).found.length, 1);
  });

  it("leaves out ignored files, but lists the merge", async () => {
    const { branch, base } = await start();
    const merge = await commit({ a: ours }, branch, base);
    const seen = await read(merge, base, { ignore: (name) => name === "a" });
    assert.deepEqual(seen.merges, [{ merge, parents: [branch, base], fromBase: [base] }]);
    assert.deepEqual([seen.found, seen.unjudged], [[], []]);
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
    const few = await read(second, tip, { maxMerges: 1 });
    assert.deepEqual(few.found, [{ merge: second, lost: ["later"], unsure: [], gone: [] }]);
    assert.deepEqual(few.unjudged, [{ merge: first, because: "too-many-merges" }]);
    // What is known needs no judging, so the next call gets further.
    const next = await read(second, tip, { maxMerges: 1, known: few.judged });
    assert.deepEqual(next.unjudged, []);
    assert.deepEqual(
      next.found.map(({ merge }) => merge),
      [second, first],
    );

    const time = new AbortController();
    const ignore = () => {
      time.abort();
      return false;
    };
    const slow = await read(second, tip, { deadline: time.signal, ignore });
    assert.deepEqual(slow.unjudged, [
      { merge: second, because: "too-long" },
      { merge: first, because: "too-long" },
    ]);
    assert.deepEqual(slow.found, []);
    const mine = new AbortController();
    mine.abort(new Error("shutdown"));
    const local = { ...at, signal: mine.signal };
    const input = { head: second, baseTip: tip, deadline: time.signal };
    await assert.rejects(readBaseMerges(root.git, local, input), /shutdown/u);
  });

  it("asks a known merge only what the head has, and only for the same sides", async () => {
    const { branch, base } = await start();
    const merge = await commit({ a: ours }, branch, base);
    const known = [{ merge, fromBase: [base], lost: [], settled: [], gone: [] }];
    assert.deepEqual((await read(merge, base, { known })).found, []);
    const others = [{ ...known[0], merge, fromBase: [branch], lost: [], settled: [], gone: [] }];
    assert.equal((await read(merge, base, { known: others })).found.length, 1);
    const { judged } = await read(merge, base);
    assert.deepEqual(judged, [{ merge, fromBase: [base], lost: ["a"], settled: [], gone: [] }]);
    const repaired = await commit({ a: both }, merge);
    assert.deepEqual((await read(repaired, base, { known: judged })).found, []);
  });

  describe("how sure it is", () => {
    /** The branch and the base part from `point`; `result` is the merge, `after` a commit on it. */
    const sureIn = async (
      point: Files,
      branch: Files,
      base: Files,
      result: Files,
      after?: Files,
    ) => {
      const from = await commit(point);
      const tip = await commit(base, from);
      const merge = await commit(result, await commit(branch, from), tip);
      const head = after === undefined ? merge : await commit(after, merge);
      const [found] = (await read(head, tip)).found;
      return { lost: found?.lost ?? [], unsure: found?.unsure ?? [] };
    };
    const binary = (end: string): string => `\0\u0001binary\0${end}`;
    const cases: readonly [string, readonly [Files, Files, Files, Files, Files?], string][] = [
      [
        "the file has the branch's old content",
        [{ a: plain }, { a: ours }, { a: theirs }, { a: ours }],
        "lost",
      ],
      [
        "a file the base added is missing",
        [{ k: "k\n" }, { k: "o\n" }, { k: "k\n", a: "n\n" }, { k: "o\n" }],
        "lost",
      ],
      [
        "it was added under another name",
        [{ k: "k\n" }, { k: "o\n" }, { k: "k\n", a: "n\n" }, { k: "o\n", b: "n\n" }],
        "unsure",
      ],
      [
        "a file the base deleted is still there",
        [{ a: plain }, { a: plain, k: "k\n" }, {}, { a: plain, k: "k\n" }],
        "lost",
      ],
      [
        "the base only removed lines",
        [{ a: plain }, { a: ours }, { a: plain.replace("line 20\n", "") }, { a: ours }],
        "lost",
      ],
      [
        "a binary file is the old one",
        [{ a: binary("1") }, { a: binary("o") }, { a: binary("2") }, { a: binary("o") }],
        "lost",
      ],
      [
        "the base's line is in another file the branch changed",
        [{ a: plain }, { a: ours }, { a: theirs }, { a: ours, b: "  theirs\n" }],
        "unsure",
      ],
      [
        "other lines were put there since",
        [
          { a: plain },
          { a: ours },
          { a: theirs },
          { a: ours },
          { a: lines([2, "ours"], [20, "other"]) },
        ],
        "lost",
      ],
      [
        "a part of it is there, between other lines",
        [
          { a: plain },
          { a: ours },
          { a: lines([19, "one"], [20, "two"]) },
          { a: ours },
          { a: lines([2, "ours"], [19, "one"], [20, "x"]) },
        ],
        "unsure",
      ],
      [
        "the file was removed since and its lines are nowhere",
        [{ a: plain }, { a: ours }, { a: theirs }, { a: ours }, { k: "k\n" }],
        "lost",
      ],
      [
        "the file was moved and rewritten since, with the line",
        [{ a: plain }, { a: ours }, { a: theirs }, { a: ours }, { b: "all new\ntheirs\n" }],
        "unsure",
      ],
    ];
    for (const [name, sides, expected] of cases) {
      it(`${expected}: ${name}`, async () => {
        const seen = await sureIn(...sides);
        const all = { lost: [] as string[], unsure: [] as string[] };
        assert.deepEqual(seen, { ...all, [expected]: ["a"] });
      });
    }

    it("unsure: a conflict was settled by hand, like neither side", async () => {
      const point = { a: plain };
      const base = { a: lines([5, "theirs"], [20, "theirs too"]) };
      const seen = await sureIn(point, { a: lines([5, "ours"]) }, base, {
        a: lines([5, "ours and theirs"]),
      });
      assert.deepEqual(seen, { lost: [], unsure: ["a"] });
    });

    it("reads a path with signs that a shell or git would take for more", async () => {
      const odd = "a $(b) 'c' \u202e%d [e].ts";
      const seen = await sureIn(
        { [odd]: plain },
        { [odd]: ours },
        { [odd]: theirs },
        { [odd]: ours },
      );
      assert.deepEqual(seen, { lost: [odd], unsure: [] });
    });
  });

  describe("once the base has moved on", () => {
    /** Merge 1 drops the base's line, the base goes on to `tip`, merge 2 is git's own and gives `result`. */
    const afterwards = async (tip: Files, result: Files) => {
      const { branch, base } = await start();
      const first = await commit({ a: ours }, branch, base);
      const next = await commit(tip, base);
      const second = await commit(result, first, next);
      const { found } = await read(second, next);
      return found.map(({ merge, lost, unsure }) => [merge === first ? 1 : 2, lost, unsure]);
    };
    it("a change it took back is not missing", async () => {
      assert.deepEqual(await afterwards({ a: plain }, { a: ours }), []);
    });
    it("nor is one it replaced", async () => {
      const replaced = lines([20, "newer"]);
      const merged = lines([2, "ours"], [20, "newer"]);
      assert.deepEqual(await afterwards({ a: replaced }, { a: merged }), []);
    });
    it("nor one in a file it removed", async () => {
      assert.deepEqual(await afterwards({ k: "k\n" }, { k: "k\n" }), []);
      assert.deepEqual(await afterwards({ k: "k\n" }, { k: "k\n", a: ours }), [[2, ["a"], []]]);
    });
    it("in a file it moved, it is looked for at the new place", async () => {
      assert.deepEqual(await afterwards({ b: theirs }, { b: both }), []);
      assert.deepEqual(await afterwards({ b: plain }, { b: ours }), []);
      assert.deepEqual(await afterwards({ b: theirs }, { b: ours }), [[1, [], ["b"]]]);
    });
    it("what it still has is missing, and a part of it is a guess", async () => {
      const kept = { a: lines([20, "theirs"], [28, "later"]) };
      const merged = { a: lines([2, "ours"], [28, "later"]) };
      assert.deepEqual(await afterwards(kept, merged), [[1, ["a"], []]]);
      const from = await commit({ a: plain });
      const base = await commit({ a: lines([10, "ten"], [20, "twenty"]) }, from);
      const merge = await commit({ a: ours }, await commit({ a: ours }, from), base);
      const tip = await commit({ a: lines([20, "twenty"]) }, base);
      const [found] = (await read(merge, tip)).found;
      assert.deepEqual([found?.lost, found?.unsure], [[], ["a"]]);
    });
  });

  /** Git of which every `cat-file` ends in another way than by its own. */
  const catFileEnds = (how: { timedOut?: true; truncated?: true }): GitRunner => {
    const exec = new NodeExec();
    const run: Exec["run"] = async (spec) => {
      const result = await exec.run(spec);
      if (!spec.args.includes("cat-file")) return result;
      return { ...result, exitCode: null, ...how };
    };
    return new GitRunner({ exec: { run }, hostEnv: process.env });
  };

  it("takes a slow git for a failure, and only a file that is too long for one it cannot read", async () => {
    const { branch, base } = await start();
    const merge = await commit({ a: ours }, branch, base);
    // Settled by hand since, so the lines of the file have to be read.
    const head = await commit({ a: lines([2, "ours"], [20, "something else"]) }, merge);
    const input = { head, baseTip: base, deadline: NEVER };
    await assert.rejects(readBaseMerges(catFileEnds({ timedOut: true }), at, input), {
      ...{ name: "GitError", timedOut: true },
    });
    const { found } = await readBaseMerges(catFileEnds({ truncated: true }), at, input);
    assert.deepEqual(
      found.map(({ lost }) => lost),
      [["a"]],
    );
  });

  it("stops in the middle of one merge when the time is up", async () => {
    const { branch, base } = await start();
    const merge = await commit({ a: ours }, branch, base);
    const time = new AbortController();
    const exec = new NodeExec();
    const calls: string[] = [];
    const run: Exec["run"] = (spec) => {
      const isMerge = spec.args.includes("merge-tree");
      if (isMerge) time.abort();
      calls.push(isMerge ? "merge-tree" : "other");
      return exec.run(spec);
    };
    const git = new GitRunner({ exec: { run }, hostEnv: process.env });
    const seen = await readBaseMerges(git, at, {
      ...{ head: merge, baseTip: base, deadline: time.signal },
    });
    assert.deepEqual(seen.unjudged, [{ merge, because: "too-long" }]);
    assert.deepEqual([seen.found, seen.judged], [[], []]);
    assert.equal(calls.at(-1), "merge-tree", "nothing is started after it");
  });

  it("throws when git cannot read a commit", async () => {
    const { base } = await start();
    await assert.rejects(read("0123456789".repeat(4), base));
  });
});
