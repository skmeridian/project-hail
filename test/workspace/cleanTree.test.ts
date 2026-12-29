import assert from "node:assert/strict";
import { mkdir, readdir, stat } from "node:fs/promises";
import path from "node:path";
import { after, before, describe, it } from "node:test";

import { sealGitDir } from "../../src/workspace/agentRepo.js";
import { withCleanTree } from "../../src/workspace/cleanTree.js";
import type { Workspace } from "../../src/workspace/types.js";
import { MemoryTracker, commitFiles, makeTempRoot, systemClock } from "./support/harness.js";
import type { TempRoot } from "./support/harness.js";

describe("the files of a commit with another commit's version of some", () => {
  let root: TempRoot;
  before(async () => {
    root = await makeTempRoot();
  });
  after(() => root.dispose());

  for (const format of ["sha1", "sha256"]) {
    it(`removes a file the other commit lacks, in a ${format} repository`, async (t) => {
      const { git, dir } = root;
      const repo = path.join(dir, format);
      const init = ["init", "--quiet", "--initial-branch=main", `--object-format=${format}`];
      const made = await git.run([...init, "--", repo], { cwd: dir, okExitCodes: [0, 128, 129] });
      if (made.exitCode !== 0) {
        t.skip("this git does not know the object format");
        return;
      }
      const base = await commitFiles(git, repo, { "a.ts": "a\n" }, "base");
      const files = { "a.ts": "changed\n", "test/new.test.ts": "new\n" };
      const commit = await commitFiles(git, repo, files, "change");
      assert.equal(commit.length, format === "sha1" ? 40 : 64);

      const jobs = path.join(dir, `${format}-jobs`);
      const hostDir = path.join(dir, `${format}-host`);
      for (const made of [jobs, hostDir]) await mkdir(made);
      const gitDir = path.join(repo, ".git");
      const workspace = { gitDir, gitDirSeal: await sealGitDir(gitDir), hostDir };
      const tracker = new MemoryTracker();
      const seen = await withCleanTree(
        { git, tracker, clock: systemClock, layout: { root: dir, jobs }, hostname: "host-a" },
        {
          workspace: workspace as unknown as Workspace,
          ...{ commit, jobId: "1", signal: new AbortController().signal },
          overlays: [{ from: base, covers: (file) => file.startsWith("test/") }],
        },
        async ({ repoDir, overlaid }) => ({ files: await readdir(repoDir), overlaid }),
      );
      assert.deepEqual(seen, { files: ["a.ts"], overlaid: ["test/new.test.ts"] });
      assert.deepEqual(tracker.active(), []);
    });
  }

  it("lets the agent user write the files, and never the folder that holds them", async (t) => {
    if (process.platform === "win32") {
      t.skip("POSIX mode bits");
      return;
    }
    const { git, dir } = root;
    const at = (name: string): string => path.join(dir, `shared-${name}`);
    const [repo, jobs, hostDir] = [at("repo"), at("jobs"), at("host")];
    for (const made of [repo, jobs, hostDir]) await mkdir(made);
    await git.run(["init", "--quiet", "--initial-branch=main"], { cwd: repo });
    const commit = await commitFiles(git, repo, { "a.ts": "a\n" }, "base");
    const gitDir = path.join(repo, ".git");
    const workspace = { gitDir, gitDirSeal: await sealGitDir(gitDir), hostDir };
    const modes = (runAs?: { user: string }) =>
      withCleanTree(
        {
          ...{ git, tracker: new MemoryTracker(), clock: systemClock, hostname: "host-a" },
          ...{ layout: { root: dir, jobs }, ...(runAs === undefined ? {} : { runAs }) },
        },
        {
          workspace: workspace as unknown as Workspace,
          ...{ commit, jobId: "1", signal: new AbortController().signal },
        },
        async ({ repoDir, scratchDir }) =>
          Promise.all(
            [path.dirname(repoDir), scratchDir, repoDir].map(
              async (one) => (await stat(one)).mode & 0o022,
            ),
          ),
      );
    const before = process.umask(0o002);
    try {
      assert.deepEqual(await modes(), [0, 0, 0]);
      assert.deepEqual(await modes({ user: "hail-agent" }), [0, 0, 0o020]);
    } finally {
      process.umask(before);
    }
  });
});
