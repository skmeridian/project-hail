import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import { after, before, describe, it } from "node:test";

import { CiFilesError, readCiFiles } from "../../src/workspace/ciFiles.js";
import type { TempRoot } from "./support/harness.js";
import { commitFiles, makeTempRoot } from "./support/harness.js";

describe("readCiFiles", () => {
  let root: TempRoot;
  let repo: string;
  let start: string;
  before(async () => {
    root = await makeTempRoot();
    repo = path.join(root.dir, "repo");
    await mkdir(repo);
    await git("init", "--quiet", "--initial-branch=main");
    const files = {
      "ci/build.yml": "run: ./old.sh\n",
      "old.sh": "one\ntwo\nthree\n",
      "a.ts": "a\n",
    };
    start = await commitFiles(root.git, repo, files, "start");
  });
  after(async () => {
    await root.dispose();
  });

  const git = (...args: string[]) => root.git.run(args, { cwd: repo });
  const commitOn = async (from: string, files: Record<string, string>): Promise<string> => {
    await git("switch", "--quiet", "--detach", from);
    return commitFiles(root.git, repo, files, "change");
  };
  const read = (base: string, head: string) =>
    readCiFiles(
      root.git,
      { cwd: repo, gitDir: path.join(repo, ".git") },
      { base, head },
      (file) => file.startsWith("ci/"),
      "package.json",
    );

  it("takes the definitions from the base's tip and the changed paths from the pull request alone", async () => {
    const base = await commitOn(start, { "ci/build.yml": "run: ./new.sh\n", "b.ts": "b\n" });
    const head = await commitOn(start, { "ci/build.yml": "run: nothing\n", "a.ts": "changed\n" });
    assert.deepEqual(await read(base, head), {
      changed: ["a.ts", "ci/build.yml"],
      definitions: [{ path: "ci/build.yml", text: "run: ./new.sh\n" }],
    });
  });

  it("names both paths of a renamed file", async () => {
    await git("switch", "--quiet", "--detach", start);
    await git("mv", "old.sh", "moved.sh");
    const head = await commitFiles(root.git, repo, {}, "move");
    assert.deepEqual((await read(start, head)).changed, ["moved.sh", "old.sh"]);
  });

  it("reads the manifest before and after the change, and only when it changed", async () => {
    const { manifest: added } = await read(
      start,
      await commitOn(start, { "package.json": "{}\n" }),
    );
    assert.deepEqual(added, { before: null, after: "{}\n" });
    const base = await commitOn(start, { "package.json": "{}\n" });
    const head = await commitOn(base, { "package.json": "[]\n" });
    assert.deepEqual((await read(base, head)).manifest, { before: "{}\n", after: "[]\n" });
    assert.equal((await read(start, await commitOn(start, { "a.ts": "b\n" }))).manifest, undefined);
  });

  it("gives an error for a definition that is too large, never a part of it", async () => {
    const base = await commitOn(start, { "ci/large.yml": "#".repeat(600 * 1024) });
    await assert.rejects(read(base, start), CiFilesError);
  });
});
