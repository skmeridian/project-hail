import assert from "node:assert/strict";
import { readdir, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { after, before, describe, it } from "node:test";

import { isAuditInput } from "../../src/cli/compose/unpushedVulns.js";
import { commitChange } from "../../src/workspace/commitChange.js";
import type { Workspace } from "../../src/workspace/types.js";
import type { TempRoot } from "./support/harness.js";
import { commitFiles, makeOrigin, makeTempRoot } from "./support/harness.js";
import type { HostRig } from "./support/rig.js";
import { makeHostRig } from "./support/rig.js";

const LIMITS = { maxBytes: 100_000 };

describe("the change of a commit nobody received", () => {
  let root: TempRoot;
  let rig: HostRig;
  let from: string;

  const inCheckout = async <T>(use: (workspace: Workspace) => Promise<T>): Promise<T> => {
    const lease = await rig.checkout("topic", from);
    try {
      return await use(lease.workspace);
    } finally {
      await lease.release();
    }
  };

  before(async () => {
    root = await makeTempRoot();
    const origin = await makeOrigin(root);
    await origin.branch("topic", "main");
    from = await origin.commit(
      "topic",
      { "src/a.txt": "one\n", "src/old.txt": "same\n", "pnpm-lock.yaml": "same lock\n" },
      "work",
    );
    rig = await makeHostRig(root, origin, "changes");
  });
  after(async () => {
    await root.dispose();
  });

  it("holds every round since the head on the code host, and git applies it there", async () => {
    await inCheckout(async (workspace) => {
      await commitFiles(root.git, workspace.path, { "src/a.txt": "two\n" }, "first round");
      // The change itself cannot hide its lines: the attributes of the tree are not read.
      const second = { ".gitattributes": "* binary\n", "src/ü.txt": "new\n", "b.bin": "\0\u0001" };
      await commitFiles(root.git, workspace.path, second, "second round");
      const to = await rig.host.head(workspace);
      const { files, patch } = await commitChange(root.git, workspace, { from, to }, LIMITS);
      assert.deepEqual(files, [
        { path: ".gitattributes", added: 1, deleted: 0 },
        { path: "b.bin", added: null, deleted: null },
        { path: "src/a.txt", added: 1, deleted: 1 },
        { path: "src/ü.txt", added: 1, deleted: 0 },
      ]);
      assert.ok(patch !== null);
      const text = new TextDecoder().decode(patch);
      assert.match(text, /^-one$/mu);
      assert.match(text, /^\+two$/mu);
      assert.match(text, /^GIT binary patch$/mu);

      // Applied to an index of the head on the code host, it gives exactly the stored tree.
      const file = path.join(workspace.hostDir, "tmp", "read.patch");
      await writeFile(file, patch);
      const local = {
        ...{ cwd: workspace.hostDir, gitDir: workspace.gitDir },
        env: { GIT_INDEX_FILE: path.join(workspace.hostDir, "tmp", "read.index") },
      };
      await root.git.run(["read-tree", from], local);
      await root.git.run(["apply", "--cached", file], local);
      const tree = await root.git.text(["write-tree"], local);
      assert.equal(tree, await root.git.text(["rev-parse", `${to}^{tree}`], local));
    });
  });

  it("names a renamed file by its old and its new name, so a lockfile cannot leave unseen", async () => {
    await inCheckout(async (workspace) => {
      const at = (name: string): string => path.join(workspace.path, name);
      await root.git.run(["config", "diff.renames", "copies"], { cwd: workspace.path });
      await rename(at("pnpm-lock.yaml"), at("notes.txt"));
      await commitFiles(root.git, workspace.path, {}, "a rename");
      const to = await rig.host.head(workspace);
      const { files } = await commitChange(root.git, workspace, { from, to }, LIMITS);
      const names = files.map((file) => file.path);
      assert.deepEqual(names, ["notes.txt", "pnpm-lock.yaml"]);
      assert.ok(names.some(isAuditInput), "the vulnerability check sees a changed input");
    });
  });

  it("leaves out a patch over the limit, names its files, and leaves no file behind", async () => {
    await inCheckout(async (workspace) => {
      await commitFiles(root.git, workspace.path, { "src/a.txt": "two\n" }, "round");
      const to = await rig.host.head(workspace);
      const range = { from, to };
      const change = await commitChange(root.git, workspace, range, { maxBytes: 20 });
      const files = [{ path: "src/a.txt", added: 1, deleted: 1 }];
      assert.deepEqual(change, { files, patch: null });
      const left = await readdir(path.join(workspace.hostDir, "tmp"));
      assert.deepEqual(
        left.filter((name) => name.endsWith(".patch")),
        [],
      );
    });
  });
});
