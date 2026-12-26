import assert from "node:assert/strict";
import { readdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { after, before, describe, it } from "node:test";

import { decideCarry, readCarryFacts } from "../../src/workspace/carry.js";
import type { Workspace } from "../../src/workspace/types.js";
import type { Origin, TempRoot } from "./support/harness.js";
import { makeOrigin, makeTempRoot } from "./support/harness.js";
import type { HostRig } from "./support/rig.js";
import { makeHostRig, rebuildWith } from "./support/rig.js";

describe("a merge without the working tree", () => {
  let root: TempRoot;
  let origin: Origin;
  let rig: HostRig;
  let auth: { readonly url: string };

  const inWorkspace = async (
    branch: string,
    head: string,
    use: (workspace: Workspace) => Promise<void>,
  ): Promise<void> => {
    const lease = await rig.checkout(branch, head);
    try {
      await use(lease.workspace);
    } finally {
      await lease.release();
    }
  };
  const read = (ws: Workspace, file: string): Promise<string> =>
    readFile(path.join(ws.path, file), "utf8");
  const status = async (ws: Workspace): Promise<string> =>
    root.git.text(["status", "--porcelain"], { cwd: ws.path });
  /** A branch off `main` and, after it, a commit on `main`. */
  const diverge = async (
    branch: string,
    topic: Record<string, string>,
    base: Record<string, string>,
  ): Promise<{ head: string; tip: string }> => {
    await origin.branch(branch, "main");
    const head = await origin.commit(branch, topic, "topic");
    return { head, tip: await origin.commit("main", base, "base") };
  };

  before(async () => {
    root = await makeTempRoot();
    origin = await makeOrigin(root);
    await origin.commit("main", { "a.txt": "a\n", "list.txt": "list\n", "other.txt": "o\n" }, "s");
    rig = await makeHostRig(root, origin, "work");
    auth = { url: origin.url };
  });
  after(async () => {
    await root.dispose();
  });

  it("keeps a conflict a conflict, whatever the attributes in the pull request say", async () => {
    const attributes = { ".gitattributes": "* merge=union\n" };
    const committed = await diverge(
      "committed",
      { ...attributes, "a.txt": "topic 1\n" },
      { "a.txt": "base 1\n" },
    );
    await inWorkspace("committed", committed.head, async (ws) => {
      const outcome = await rig.host.mergeBase(ws, "main", auth);
      assert.equal(outcome.kind, "conflict");
      assert.equal(await status(ws), "");
    });
    const left = await diverge("left", { "a.txt": "topic 2\n" }, { "a.txt": "base 2\n" });
    await inWorkspace("left", left.head, async (ws) => {
      await writeFile(path.join(ws.path, ".gitattributes"), attributes[".gitattributes"], "utf8");
      assert.equal((await rig.host.mergeBase(ws, "main", auth)).kind, "conflict");
      assert.equal(await status(ws), "?? .gitattributes");
    });
  });

  it("does not take attributes from the pull request's own remote head either", async () => {
    await origin.branch("moved", "main");
    const start = await origin.commit("moved", { "b.txt": "start\n" }, "start");
    await inWorkspace("moved", start, async (ws) => {
      await writeFile(path.join(ws.path, "b.txt"), "host\n", "utf8");
      assert.equal(await rig.host.commitLeftovers(ws, "chore: host"), true);
      await origin.commit("moved", { ".gitattributes": "* merge=union\n", "b.txt": "r\n" }, "r");
      assert.equal((await rig.host.mergeRemoteHead(ws, auth)).kind, "conflict");
    });
  });

  it("follows the attributes of the base branch, and an approval is carried over such a merge", async () => {
    await origin.commit(
      "main",
      {
        ".gitattributes": "list.txt merge=union\n",
        "d/.gitattributes": "l merge=union\n",
        "d/l": "",
      },
      "attributes",
    );
    // The pull request takes both back. The base still says so, and that counts.
    const { head, tip } = await diverge(
      "listed",
      {
        ...{ "list.txt": "list\ntopic\n", "d/l": "topic\n" },
        ...{ ".gitattributes": "* -merge\n", "d/.gitattributes": "* -merge\n" },
      },
      { "list.txt": "list\nbase\n", "d/l": "base\n" },
    );
    await inWorkspace("listed", head, async (ws) => {
      const outcome = await rig.host.mergeBase(ws, "main", auth);
      assert.equal(outcome.kind, "merged");
      assert.equal(await read(ws, "list.txt"), "list\ntopic\nbase\n");
      assert.equal(await read(ws, "d/l"), "topic\nbase\n");
      assert.deepEqual(await readdir(path.join(ws.hostDir, "tmp")), []);
      assert.equal(await status(ws), "");
      const facts = await readCarryFacts(root.git, {
        ...{ workspace: ws, head: await rig.host.head(ws), baseTip: tip, maxHops: 2 },
        anchor: { sha: head, origin: "external-review" },
      });
      assert.equal(facts.hops[0]?.treeIsCleanMerge, true);
      // Both sides changed the file, so the approval itself still does not carry.
      assert.deepEqual(decideCarry(facts, { maxHops: 2 }).carry, false);
    });
  });

  it("keeps uncommitted work, and changes nothing when that work is in the way", async () => {
    const { head } = await diverge("dirty", { "c.txt": "c\n" }, { "other.txt": "base\n" });
    await inWorkspace("dirty", head, async (ws) => {
      await writeFile(path.join(ws.path, "other.txt"), "not committed\n", "utf8");
      await assert.rejects(rig.host.mergeBase(ws, "main", auth));
      assert.equal(await rig.host.head(ws), head);
      assert.equal(await read(ws, "other.txt"), "not committed\n");
      await writeFile(path.join(ws.path, "other.txt"), "o\n", "utf8");
      await writeFile(path.join(ws.path, "c.txt"), "not committed\n", "utf8");
      assert.equal((await rig.host.mergeBase(ws, "main", auth)).kind, "merged");
      assert.equal(await read(ws, "other.txt"), "base\n");
      assert.equal(await read(ws, "c.txt"), "not committed\n");
    });
  });

  it("does not touch the working tree when a lockfile cannot be rebuilt", async () => {
    await origin.commit("main", { "deps.lock": "0\n" }, "a lockfile");
    const { head } = await diverge(
      "locked",
      { "deps.lock": "topic\n" },
      { "deps.lock": "base\n", "new.txt": "new\n" },
    );
    await inWorkspace("locked", head, async (ws) => {
      const seen: string[] = [];
      const outcome = await rig.host.mergeBase(ws, "main", auth, {
        regenerate: async (job) => {
          const at = { cwd: ws.hostDir, gitDir: ws.gitDir };
          for (const file of [job.lockfile, "new.txt"]) {
            seen.push(await root.git.text(["cat-file", "blob", `${job.tree}:${file}`], at));
          }
          seen.push(await read(ws, job.lockfile), await status(ws));
          return null;
        },
      });
      // The rebuild is given the merge, while the working tree is still the branch's.
      assert.deepEqual(seen, ["base", "new", "topic\n", ""]);
      assert.equal(outcome.kind === "conflict" && outcome.lockfilesOnly, true);
      assert.equal(await rig.host.head(ws), head);
      assert.equal(await read(ws, "deps.lock"), "topic\n");
      assert.equal(await status(ws), "");
    });
  });

  it("does not touch the working tree when the rebuild throws or is aborted", async () => {
    await origin.commit("main", { "deps.lock": "00\n" }, "a lockfile");
    const { head } = await diverge(
      "thrown",
      { "deps.lock": "topic\n" },
      { "deps.lock": "base 2\n", "new2.txt": "new\n" },
    );
    await inWorkspace("thrown", head, async (ws) => {
      for (const aborted of [false, true]) {
        const controller = new AbortController();
        const merge = rig.host.mergeBase(ws, "main", auth, {
          signal: controller.signal,
          regenerate: () => {
            if (!aborted) return Promise.reject(new Error("out of time"));
            controller.abort(new Error("out of time"));
            return Promise.resolve(null);
          },
        });
        await assert.rejects(merge, /out of time/u);
        assert.equal(await read(ws, "deps.lock"), "topic\n");
        assert.equal(await status(ws), "");
        assert.equal(await rig.host.commitLeftovers(ws, "leftovers"), false);
        assert.equal(await rig.host.head(ws), head);
      }
    });
  });

  it("takes nothing from a working tree that could not be put back", async () => {
    await origin.commit("main", { "deps.lock": "000\n" }, "a lockfile");
    const { head } = await diverge(
      "stuck",
      { "deps.lock": "topic\n" },
      { "deps.lock": "base 3\n", "new3.txt": "new\n" },
    );
    await inWorkspace("stuck", head, async (ws) => {
      const merge = rig.host.mergeBase(ws, "main", auth, {
        regenerate: async (job) => {
          // Another program holds the index.
          await writeFile(path.join(ws.gitDir, "index.lock"), "", "utf8");
          return rebuildWith(root.git, () => "rebuilt\n")(job);
        },
      });
      await assert.rejects(merge, /update-index exited/u);
      await rm(path.join(ws.gitDir, "index.lock"));
      await assert.rejects(
        rig.host.commitLeftovers(ws, "leftovers"),
        /neither finished nor put back/u,
      );
      await assert.rejects(rig.host.adopt(ws), /neither finished nor put back/u);
    });
  });
});
