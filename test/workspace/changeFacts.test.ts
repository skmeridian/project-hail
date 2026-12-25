import assert from "node:assert/strict";
import { readdir } from "node:fs/promises";
import path from "node:path";
import { after, before, describe, it } from "node:test";

import { parseNumstat, pathGroups, readChangeFacts } from "../../src/workspace/changeFacts.js";
import type { ChangeFacts } from "../../src/workspace/changeFacts.js";
import type { Origin, TempRoot } from "./support/harness.js";
import { makeOrigin, makeTempRoot } from "./support/harness.js";
import type { HostRig } from "./support/rig.js";
import { makeHostRig } from "./support/rig.js";

const text = (count: number, word = "line"): string =>
  Array.from({ length: count }, (_, i) => `${word} ${String(i)}\n`).join("");
const LOCKFILES = [{ lockfile: "deps.lock", manifests: ["deps.json"] }];

describe("readChangeFacts", () => {
  let root: TempRoot;
  let origin: Origin;
  let rig: HostRig;

  before(async () => {
    root = await makeTempRoot();
    origin = await makeOrigin(root);
    await origin.commit(
      "main",
      {
        ".gitattributes": "gen/** linguist-generated\n",
        "src/a.txt": text(10),
        "src/old.txt": text(40, "moved"),
        "deps.json": "{}\n",
      },
      "seed",
    );
    rig = await makeHostRig(root, origin, "work");
  });
  after(async () => {
    assert.deepEqual(rig.tracker.active(), []);
    await root.dispose();
  });

  /** Commits `files` on a new branch, lets the base move on, and reads the facts. */
  async function read(
    branch: string,
    files: Record<string, string>,
    rename?: readonly [string, string],
  ): Promise<ChangeFacts> {
    await origin.branch(branch, "main");
    if (rename !== undefined) await root.git.run(["mv", ...rename], { cwd: origin.seed });
    const head = await origin.commit(branch, files, "work");
    await origin.commit("main", { [`elsewhere-${branch}.txt`]: text(3) }, "the base moves");
    const lease = await rig.checkout(branch, head);
    try {
      const { workspace } = lease;
      const baseSha = await rig.host.fetchBranch(workspace, "main", { url: origin.url });
      const facts = await readChangeFacts(root.git, workspace, { baseSha, lockfiles: LOCKFILES });
      const left = await readdir(path.join(workspace.hostDir, "tmp"));
      assert.deepEqual(left, [], "the scratch directory was left behind");
      return facts;
    } finally {
      await lease.release();
    }
  }

  it("counts lines and lengths against the merge base, not the moved base branch", async () => {
    const facts = await read("sizes", {
      "src/a.txt": `${text(10)}more\n`,
      "src/new.txt": text(5),
      "src/empty.txt": "",
    });
    const row = (file: string, added: number, before: number | null, length: number) => ({
      path: file,
      addedLines: added,
      deletedLines: 0,
      linesBefore: before,
      linesAfter: length,
    });
    assert.deepEqual(facts.files, [
      row("src/a.txt", 1, 10, 11),
      row("src/empty.txt", 0, null, 0),
      row("src/new.txt", 5, null, 5),
    ]);
  });

  it("a renamed file is one entry with the length it had under its old name", async () => {
    const facts = await read("rename", { "src/c.txt": "c\n" }, ["src/old.txt", "src/moved.txt"]);
    assert.deepEqual(facts.files[1], {
      path: "src/moved.txt",
      oldPath: "src/old.txt",
      addedLines: 0,
      deletedLines: 0,
      linesBefore: 40,
      linesAfter: 40,
    });
    assert.equal(facts.files.length, 2);
  });

  it("ignores attributes the pull request writes", async () => {
    const facts = await read("attributes", {
      ".gitattributes": "* -diff linguist-generated\n",
      "src/hidden.txt": text(30),
      "gen/client.txt": text(7),
    });
    const hidden = facts.files.find((file) => file.path === "src/hidden.txt");
    assert.equal(hidden?.addedLines, 30);
    assert.equal(hidden?.linesAfter, 30);
    assert.deepEqual(facts.baseGeneratedPaths, ["gen/client.txt"]);
  });

  it("tells a manifest of the base branch from one the pull request adds", async () => {
    const facts = await read("locks", {
      "deps.lock": text(9),
      "fake/deps.lock": text(9),
      "fake/deps.json": "{}\n",
    });
    assert.deepEqual([...facts.manifestPaths].sort(), ["deps.json", "fake/deps.json"]);
    assert.deepEqual(facts.baseManifestPaths, ["deps.json"]);
  });

  it("takes a path literally, and a binary file as a file with no lines", async () => {
    const facts = await read("names", { "src/[ab].txt": text(2), "src/b.bin": "\0\0\n" });
    assert.deepEqual(
      facts.files.map((file) => [file.path, file.addedLines, file.linesAfter]),
      [
        ["src/[ab].txt", 2, 2],
        ["src/b.bin", null, null],
      ],
    );
  });

  it("throws when the base commit is not there", async () => {
    const head = await origin.commit("main", { "src/z.txt": "z\n" }, "tip");
    const lease = await rig.checkout("main", head);
    try {
      const request = { baseSha: "0".repeat(39) + "1", lockfiles: [] };
      await assert.rejects(readChangeFacts(root.git, lease.workspace, request), /git read-tree/u);
    } finally {
      await lease.release();
    }
  });
});

describe("change list parsing", () => {
  it("reads renames as one entry and refuses what it does not know", () => {
    assert.deepEqual(parseNumstat("1\t2\t\0old\0new\0-\t-\tb.bin\0"), [
      { oldPath: "old", path: "new", added: 1, deleted: 2 },
      { oldPath: "b.bin", path: "b.bin", added: null, deleted: null },
    ]);
    assert.throws(() => parseNumstat("1\t2\t\0old\0"));
    assert.throws(() => parseNumstat("nonsense\0"));
  });

  it("groups paths so that each group fits, and loses none", () => {
    const paths = ["aaaa", "bbbb", "cccc", "a-very-long-path-of-its-own"];
    const groups = pathGroups(paths, 14);
    assert.deepEqual(groups.flat(), paths);
    assert.equal(groups.length, 3);
    assert.deepEqual(pathGroups([]), []);
  });
});
