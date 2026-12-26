import assert from "node:assert/strict";
import { readdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { after, before, describe, it } from "node:test";

import { agentConfig } from "../../src/workspace/agentRepo.js";
import type { CarryFacts, CarryHop, CarryOptions } from "../../src/workspace/carry.js";
import { decideCarry, readCarryFacts } from "../../src/workspace/carry.js";
import type { Origin, TempRoot } from "./support/harness.js";
import { makeOrigin, makeTempRoot, TEST_FORMAT, TEST_IDENTITY } from "./support/harness.js";
import type { HostRig } from "./support/rig.js";
import { makeHostRig } from "./support/rig.js";

const OPTIONS: CarryOptions = { maxHops: 2 };
const sha = (letter: string): string => letter.repeat(40);

const hop = (commit: string, prParent: string, overrides: Partial<CarryHop> = {}): CarryHop => ({
  commit,
  parents: [prParent, sha("f")],
  parentsOnBase: 1,
  prParent,
  baseParent: sha("f"),
  treeIsCleanMerge: true,
  prFiles: ["src/widget.ts"],
  baseFiles: ["docs/guide.md"],
  ...overrides,
});

const facts = (hops: CarryHop[], overrides: Partial<CarryFacts> = {}): CarryFacts => ({
  head: sha("c"),
  anchor: { sha: sha("a"), origin: "external-review" },
  hops,
  ...overrides,
});

describe("decideCarry", () => {
  it("carries across clean, disjoint base merges back to the anchor", () => {
    assert.deepEqual(decideCarry(facts([hop(sha("c"), sha("a"))]), OPTIONS), {
      carry: true,
      hops: 1,
    });
    assert.deepEqual(
      decideCarry(facts([hop(sha("c"), sha("b")), hop(sha("b"), sha("a"))]), OPTIONS),
      { carry: true, hops: 2 },
    );
    assert.deepEqual(decideCarry(facts([], { head: sha("a") }), OPTIONS), { carry: true, hops: 0 });
  });

  it("starts only from an externally approved anchor", () => {
    const one = [hop(sha("c"), sha("a"))];
    for (const origin of ["internal-review", "carried"] as const) {
      assert.deepEqual(decideCarry(facts(one, { anchor: { sha: sha("a"), origin } }), OPTIONS), {
        carry: false,
        reason: "anchor-not-accepted",
      });
      // Not even for a head that is the anchor itself.
      assert.equal(
        decideCarry(facts([], { head: sha("a"), anchor: { sha: sha("a"), origin } }), OPTIONS)
          .carry,
        false,
      );
    }
  });

  it("refuses each way a hop can fail", () => {
    const reason = (hops: CarryHop[]): string => {
      const decision = decideCarry(facts(hops), OPTIONS);
      return decision.carry ? "carried" : decision.reason;
    };
    assert.equal(reason([hop(sha("c"), sha("a"), { parents: [sha("a")] })]), "not-a-merge");
    assert.equal(reason([hop(sha("c"), sha("a"), { parentsOnBase: 2 })]), "ambiguous-parents");
    assert.equal(reason([hop(sha("c"), sha("a"), { parentsOnBase: 0 })]), "ambiguous-parents");
    assert.equal(
      reason([hop(sha("c"), sha("a"), { treeIsCleanMerge: false })]),
      "not-a-clean-merge",
    );
    assert.equal(
      reason([hop(sha("c"), sha("a"), { baseFiles: ["SRC/Widget.ts"] })]),
      "files-overlap",
    );
    assert.equal(reason([hop(sha("d"), sha("a"))]), "chain-broken"); // does not start at the head
    assert.equal(reason([hop(sha("c"), sha("b"))]), "chain-broken"); // does not reach the anchor
    assert.equal(reason([]), "chain-broken"); // head is not the anchor and nothing links them
    assert.equal(
      reason([hop(sha("c"), sha("e"), { parents: [sha("b"), sha("f")] })]),
      "chain-broken",
    );
    assert.equal(
      reason([hop(sha("c"), sha("b")), hop(sha("b"), sha("d")), hop(sha("d"), sha("a"))]),
      "too-many-hops",
    );
  });
});

describe("readCarryFacts", () => {
  let root: TempRoot;
  let origin: Origin;
  let rig: HostRig;
  let anchor: string;

  const seed = (args: string[]): Promise<string> => root.git.text(args, { cwd: origin.seed });
  /** Merges `main` into the checked-out branch of the seed clone, pushes it, and returns the merge commit. */
  const mergeMain = async (branch: string): Promise<string> => {
    await root.git.run(["checkout", "--quiet", branch], { cwd: origin.seed });
    await root.git.run(["merge", "--no-ff", "--no-edit", "--quiet", "main"], {
      cwd: origin.seed,
      identity: TEST_IDENTITY,
    });
    await root.git.run(["push", "--quiet", "origin", `HEAD:refs/heads/${branch}`], {
      cwd: origin.seed,
    });
    return seed(["rev-parse", "HEAD"]);
  };
  /** Checks the branch out in a workspace and decides the carry there, in the host's git directory. */
  const decide = async (
    branch: string,
    head: string,
    from = anchor,
    maxHops = 2,
  ): Promise<string> => {
    const lease = await rig.checkout(branch, head);
    try {
      const baseTip = await rig.host.fetchBranch(lease.workspace, "main", { url: origin.url });
      const read = await readCarryFacts(root.git, {
        workspace: lease.workspace,
        head,
        anchor: { sha: from, origin: "external-review" },
        baseTip,
        maxHops,
      });
      const decision = decideCarry(read, { maxHops });
      return decision.carry ? `carried:${String(decision.hops)}` : decision.reason;
    } finally {
      await lease.release();
    }
  };

  before(async () => {
    root = await makeTempRoot();
    origin = await makeOrigin(root);
    await origin.commit(
      "main",
      { "src/widget.txt": "a\nb\nc\nd\ne\nf\ng\nh\n", "docs/guide.md": "guide\n" },
      "seed",
    );
    await origin.branch("topic", "main");
    anchor = await origin.commit(
      "topic",
      { "src/feature.txt": "feature\n" },
      "the reviewed commit",
    );
    rig = await makeHostRig(root, origin, "work");
  });
  after(async () => {
    assert.deepEqual(rig.tracker.active(), []);
    await root.dispose();
  });

  it("proves a carry across one and two disjoint base merges", async () => {
    await origin.commit("main", { "docs/guide.md": "guide v2\n" }, "base: docs");
    await origin.branch("carry-ok", anchor);
    const first = await mergeMain("carry-ok");
    assert.equal(await decide("carry-ok", first), "carried:1");

    await origin.commit("main", { "docs/more.md": "more\n" }, "base: more docs");
    const second = await mergeMain("carry-ok");
    assert.equal(await decide("carry-ok", second), "carried:2");
    assert.equal(await decide("carry-ok", second, anchor, 1), "too-many-hops");
  });

  it("refuses a plain commit on top of the anchor", async () => {
    await origin.branch("carry-commit", anchor);
    const next = await origin.commit(
      "carry-commit",
      { "src/feature.txt": "changed\n" },
      "new work",
    );
    assert.equal(await decide("carry-commit", next), "not-a-merge");
  });

  it("refuses a merge that was edited by hand", async () => {
    await origin.branch("carry-edited", anchor);
    await root.git.run(["merge", "--no-ff", "--no-commit", "--quiet", "main"], {
      cwd: origin.seed,
      identity: TEST_IDENTITY,
    });
    await writeFile(path.join(origin.seed, "src", "feature.txt"), "slipped in\n", "utf8");
    await root.git.run(["add", "--all"], { cwd: origin.seed });
    await root.git.run(["commit", "--quiet", "--no-edit"], {
      cwd: origin.seed,
      identity: TEST_IDENTITY,
    });
    await root.git.run(["push", "--quiet", "origin", "HEAD:refs/heads/carry-edited"], {
      cwd: origin.seed,
    });
    assert.equal(
      await decide("carry-edited", await seed(["rev-parse", "HEAD"])),
      "not-a-clean-merge",
    );
  });

  it("refuses when the base changed a file the pull request also changed, even if it merged cleanly", async () => {
    await origin.branch("overlap", "main");
    const reviewed = await origin.commit(
      "overlap",
      { "src/widget.txt": "A\nb\nc\nd\ne\nf\ng\nh\n" },
      "edit the first line",
    );
    await origin.commit(
      "main",
      { "src/widget.txt": "a\nb\nc\nd\ne\nf\ng\nH\n" },
      "base edits the last line",
    );
    const merged = await mergeMain("overlap");
    assert.equal(await decide("overlap", merged, reviewed), "files-overlap");
    await origin.commit("main", { "src/widget.txt": "a\nb\nc\nd\ne\nf\ng\nh\n" }, "restore");
  });

  it("does not run a planted merge driver and does not carry across the merge it would forge", async () => {
    // The pull request names a merge driver for its files and conflicts with the base.
    await origin.branch("forged", "main");
    const reviewed = await origin.commit(
      "forged",
      { ".gitattributes": "*.txt merge=evil\n", "src/widget.txt": "pull request side\n" },
      "reviewed, with attributes",
    );
    await origin.commit("main", { "src/widget.txt": "base side\n" }, "base rewrites the file");
    // A hand-made merge commit that keeps the pull request's side, as the driver would.
    await root.git.run(["checkout", "--quiet", "forged"], { cwd: origin.seed });
    await root.git.run(["merge", "--no-ff", "--no-commit", "main"], {
      cwd: origin.seed,
      identity: TEST_IDENTITY,
      okExitCodes: [0, 1],
    });
    await writeFile(path.join(origin.seed, "src", "widget.txt"), "pull request side\n", "utf8");
    await root.git.run(["add", "--all"], { cwd: origin.seed });
    await root.git.run(["commit", "--quiet", "--no-edit"], {
      cwd: origin.seed,
      identity: TEST_IDENTITY,
    });
    await root.git.run(["push", "--quiet", "origin", "HEAD:refs/heads/forged"], {
      cwd: origin.seed,
    });
    const forged = await seed(["rev-parse", "HEAD"]);
    const baseSha = await seed(["rev-parse", "main"]);

    const lease = await rig.checkout("forged", forged);
    try {
      const ws = lease.workspace;
      const slash = (file: string): string => file.split(path.sep).join("/");
      const marker = path.join(ws.agentDir, "driver-ran");
      const script = path.join(ws.agentDir, "driver.js");
      await writeFile(
        script,
        `require("fs").writeFileSync(${JSON.stringify(marker)}, "x");\n`,
        "utf8",
      );
      const command = `\\"${slash(process.execPath)}\\" \\"${slash(script)}\\"`;
      const config = path.join(ws.path, ".git", "config");
      await writeFile(
        config,
        `${agentConfig(process.platform, TEST_FORMAT)}[merge "evil"]\n\tdriver = "${command}"\n`,
        "utf8",
      );

      // Control: in the agent's own repository the driver runs and the merge looks clean.
      const inAgentRepo = await root.git.run(
        ["merge-tree", "--write-tree", "--name-only", "--no-messages", "-z", reviewed, baseSha],
        { cwd: ws.path, okExitCodes: [0, 1] },
      );
      assert.equal(inAgentRepo.exitCode, 0);
      assert.equal((await readdir(ws.agentDir)).includes("driver-ran"), true);
      await rm(marker);

      const baseTip = await rig.host.fetchBranch(ws, "main", { url: origin.url });
      const read = await readCarryFacts(root.git, {
        workspace: ws,
        head: forged,
        anchor: { sha: reviewed, origin: "external-review" },
        baseTip,
        maxHops: 2,
      });
      assert.equal((await readdir(ws.agentDir)).includes("driver-ran"), false);
      assert.equal(read.hops[0]?.treeIsCleanMerge, false);
      assert.deepEqual(decideCarry(read, OPTIONS), {
        carry: false,
        reason: "not-a-clean-merge",
        at: forged,
      });
    } finally {
      await lease.release();
    }
  });

  it("rejects anything that is not a full commit id", async () => {
    const lease = await rig.checkout("topic", anchor);
    try {
      await assert.rejects(
        readCarryFacts(root.git, {
          workspace: lease.workspace,
          head: "HEAD",
          anchor: { sha: anchor, origin: "external-review" },
          baseTip: anchor,
          maxHops: 2,
        }),
        TypeError,
      );
    } finally {
      await lease.release();
    }
  });
});
