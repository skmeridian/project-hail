import assert from "node:assert/strict";
import { readdir } from "node:fs/promises";
import path from "node:path";
import { after, before, describe, it } from "node:test";

import {
  BundleDamagedError,
  bundleCommit,
  unbundleCommit,
} from "../../src/workspace/commitBundle.js";
import type { BundledCommit } from "../../src/workspace/commitBundle.js";
import type { Workspace } from "../../src/workspace/types.js";
import type { Origin, TempRoot } from "./support/harness.js";
import { commitFiles, makeOrigin, makeTempRoot } from "./support/harness.js";
import type { HostRig } from "./support/rig.js";
import { makeHostRig } from "./support/rig.js";

const LIMITS = { maxBytes: 100_000 };

describe("a commit carried between checkouts", () => {
  let root: TempRoot;
  let origin: Origin;
  let rig: HostRig;
  let remoteSha: string;
  let good: BundledCommit;

  const inCheckout = async <T>(use: (workspace: Workspace) => Promise<T>): Promise<T> => {
    const lease = await rig.checkout("topic", remoteSha);
    try {
      return await use(lease.workspace);
    } finally {
      await lease.release();
    }
  };
  const has = (workspace: Workspace, sha: string): Promise<boolean> =>
    root.git
      .run(["cat-file", "-e", sha], {
        ...{ cwd: workspace.hostDir, gitDir: workspace.gitDir, okExitCodes: [0, 1, 128] },
      })
      .then((result) => result.exitCode === 0);

  before(async () => {
    root = await makeTempRoot();
    origin = await makeOrigin(root);
    await origin.branch("topic", "main");
    // Text that does not compress, so a bundle that held it would be large.
    const old = Array.from({ length: 4_000 }, (_, i) => String(Math.sin(i))).join("\n");
    remoteSha = await origin.commit("topic", { "src/a.txt": "one\n", "src/old.txt": old }, "work");
    rig = await makeHostRig(root, origin, "bundles");
    good = await inCheckout(async (workspace) => {
      await commitFiles(root.git, workspace.path, { "src/a.txt": "two\n" }, "first");
      await commitFiles(root.git, workspace.path, { "src/b.txt": "new\n" }, "second");
      const headSha = await rig.host.head(workspace);
      const made = await bundleCommit(root.git, workspace, { headSha, remoteSha }, LIMITS);
      assert.ok(made !== "too-large");
      const refs = ["for-each-ref", "refs/hail/shadow"];
      const local = { cwd: workspace.hostDir, gitDir: workspace.gitDir };
      assert.equal(await root.git.text(refs, local), "", "no ref is left behind");
      assert.deepEqual(
        (await readdir(path.join(workspace.hostDir, "tmp"))).filter((f) => f.endsWith(".bundle")),
        [],
      );
      assert.equal(
        await bundleCommit(root.git, workspace, { headSha, remoteSha }, { maxBytes: 100 }),
        "too-large",
      );
      return made;
    });
  });
  after(async () => {
    await root.dispose();
  });

  it("arrives whole, with the same id, and changes no branch", async () => {
    await inCheckout(async (workspace) => {
      assert.equal(await has(workspace, good.headSha), false);
      await unbundleCommit(root.git, workspace, good);
      await unbundleCommit(root.git, workspace, good);
      const local = { cwd: workspace.hostDir, gitDir: workspace.gitDir };
      assert.equal(await root.git.text(["show", `${good.headSha}:src/b.txt`], local), "new");
      const log = ["rev-list", "--count", `${remoteSha}..${good.headSha}`];
      assert.equal(await root.git.text(log, local), "2");
      assert.equal(await rig.host.head(workspace), remoteSha);
    });
  });

  it("holds only what the remote head does not have", () => {
    assert.ok(good.bundle.byteLength < 5_000, String(good.bundle.byteLength));
  });

  it("is refused when it is not what its record says", async () => {
    const flipped = Uint8Array.from(good.bundle);
    const at = flipped.length - 30;
    flipped[at] = (flipped[at] ?? 0) ^ 0xff;
    const cases: Record<string, BundledCommit> = {
      "another id": { ...good, headSha: good.parentSha },
      "another parent": { ...good, parentSha: remoteSha },
      "another remote head": { ...good, remoteSha: good.parentSha },
      "a changed byte": { ...good, bundle: flipped },
      "a cut bundle": { ...good, bundle: good.bundle.slice(0, -40) },
      "no bundle": { ...good, bundle: new Uint8Array() },
    };
    for (const [name, commit] of Object.entries(cases)) {
      await inCheckout((workspace) =>
        assert.rejects(unbundleCommit(root.git, workspace, commit), BundleDamagedError, name),
      );
    }
  });

  it("stops at an abort with the caller's own reason", async () => {
    const reason = new Error("stopped by the test");
    await inCheckout((workspace) =>
      assert.rejects(
        unbundleCommit(root.git, workspace, good, AbortSignal.abort(reason)),
        (error) => error === reason,
      ),
    );
  });
});
