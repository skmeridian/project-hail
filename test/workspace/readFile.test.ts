/**
 * One read of one file at one commit, against real git. Absent is a path the
 * commit does not have. A symlink, a file over 1 MiB and a missing commit are
 * unreadable, and none of them is reported as absent.
 */
import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import { after, describe, it } from "node:test";

import { sealGitDir } from "../../src/workspace/agentRepo.js";
import { GitHost } from "../../src/workspace/hostGit.js";
import type { Workspace } from "../../src/workspace/types.js";
import { MemoryLogger } from "../fakes/logger.js";
import { commitFiles, makeTempRoot, TEST_IDENTITY } from "./support/harness.js";
import type { TempRoot } from "./support/harness.js";
import { TEST_LOCKFILES, TEST_POLICY } from "./support/rig.js";

describe("reading one file at one commit", () => {
  let root: TempRoot | undefined;
  after(() => root?.dispose());

  it("tells text, absent and unreadable apart", async () => {
    root = await makeTempRoot();
    const repo = path.join(root.dir, "repo");
    await mkdir(repo);
    await root.git.run(["init", "--quiet", "--initial-branch=main", "--", repo], {
      cwd: root.dir,
    });
    const text = "export const n = 1;\n";
    await commitFiles(root.git, repo, { "src/widget.ts": text }, "widget");
    const at = { cwd: repo };
    const link = await root.git.text(["hash-object", "-w", "--stdin"], {
      ...at,
      stdin: "src/widget.ts",
    });
    await root.git.run(
      ["update-index", "--add", "--cacheinfo", `120000,${link},vendor/link.ts`],
      at,
    );
    const big = await root.git.text(["hash-object", "-w", "--stdin"], {
      ...at,
      stdin: "a".repeat(1024 * 1024 + 1),
    });
    await root.git.run(["update-index", "--add", "--cacheinfo", `100644,${big},vendor/big.ts`], at);
    await root.git.run(["commit", "--quiet", "-m", "odd files"], {
      ...at,
      identity: TEST_IDENTITY,
    });
    const sha = await root.git.text(["rev-parse", "HEAD"], at);
    const gitDir = path.join(repo, ".git");
    const hostDir = path.join(root.dir, "host");
    await mkdir(hostDir);
    const workspace = {
      gitDir,
      gitDirSeal: await sealGitDir(gitDir),
      hostDir,
    } as unknown as Workspace;
    const host = new GitHost({
      git: root.git,
      log: new MemoryLogger(),
      identity: TEST_IDENTITY,
      lockfiles: TEST_LOCKFILES,
      pushPolicy: TEST_POLICY,
    });
    const missing = "a".repeat(40);

    assert.deepEqual(await host.readFile(workspace, sha, "src/widget.ts"), {
      kind: "text",
      text,
    });
    assert.deepEqual(await host.readFile(workspace, sha, "src/missing.ts"), { kind: "absent" });
    assert.deepEqual(await host.readFile(workspace, sha, "vendor/link.ts"), {
      kind: "unreadable",
    });
    assert.deepEqual(await host.readFile(workspace, sha, "vendor/big.ts"), {
      kind: "unreadable",
    });
    assert.deepEqual(await host.readFile(workspace, missing, "src/widget.ts"), {
      kind: "unreadable",
    });
    assert.equal(await host.blobOf(workspace, missing, "src/widget.ts"), null);
    assert.equal(await host.blobOf(workspace, sha, "vendor/link.ts"), null);
    assert.equal(typeof (await host.blobOf(workspace, sha, "vendor/big.ts")), "string");
  });
});
