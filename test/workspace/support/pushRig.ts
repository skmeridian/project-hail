/** What the tests of `GitHost` share: a remote, checkouts of it, and the right to push. */
import assert from "node:assert/strict";
import { readdir } from "node:fs/promises";
import path from "node:path";

import type { CodeHost } from "../../../src/forge/types.js";
import type { PushAuth } from "../../../src/workspace/types.js";
import type { FakeCodeHost } from "../../fakes/fakeCodeHost.js";
import type { Origin, TempRoot } from "./harness.js";
import { makeOrigin, makeTempRoot } from "./harness.js";
import type { HostRig } from "./rig.js";
import { makeHostRig } from "./rig.js";

export interface PushRig {
  readonly root: TempRoot;
  readonly origin: Origin;
  readonly rig: HostRig;
  readonly auth: PushAuth;
  /** A fresh branch off `main` with one commit, so tests do not affect each other. */
  readonly freshBranch: (files: Record<string, string>) => Promise<{ name: string; sha: string }>;
  /** The commit a branch of the remote is at. */
  readonly remoteSha: (branch: string) => Promise<string>;
  /** Checks that every checkout is gone, and removes the rest. */
  readonly dispose: () => Promise<void>;
}

/** Makes a remote with three files on `main`. `live` is the guarded form of `fake`. */
export async function makePushRig(fake: FakeCodeHost, live: CodeHost): Promise<PushRig> {
  const root = await makeTempRoot();
  const origin = await makeOrigin(root);
  await origin.commit(
    "main",
    { "deps.json": "{}\n", "deps.lock": "base\n", "src/a.txt": "one\n" },
    "seed",
  );
  const rig = await makeHostRig(root, origin, "work");
  // The only credential a push accepts: issued by the guarded host, for this repository.
  const repo = fake.addRepo("octo-org/widgets");
  const auth = { url: origin.url, credentials: await live.identity.pushCredentials(repo) };
  let branchNo = 0;
  return {
    ...{ root, origin, rig, auth },
    async freshBranch(files) {
      const name = `topic-${String((branchNo += 1))}`;
      await origin.branch(name, "main");
      return { name, sha: await origin.commit(name, files, `work on ${name}`) };
    },
    remoteSha: (branch) =>
      root.git.text(["rev-parse", `refs/heads/${branch}`], { cwd: origin.url }),
    async dispose() {
      assert.deepEqual(await readdir(path.join(rig.workRoot, "jobs")), []);
      assert.deepEqual(rig.tracker.active(), []);
      await root.dispose();
    },
  };
}
