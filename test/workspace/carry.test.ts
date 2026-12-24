import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { after, before, describe, it } from "node:test";

import type { CarryFacts, CarryHop, CarryOptions } from "../../src/workspace/carry.js";
import { decideCarry, readCarryFacts } from "../../src/workspace/carry.js";
import type { Origin, TempRoot } from "./support/harness.js";
import { makeOrigin, makeTempRoot, TEST_IDENTITY } from "./support/harness.js";

const OPTIONS: CarryOptions = { maxHops: 2, acceptedAnchors: ["external-review"] };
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

  it("starts only from an anchor a real, accepted review cleared", () => {
    const one = [hop(sha("c"), sha("a"))];
    for (const origin of ["internal-review", "carried"] as const) {
      assert.deepEqual(decideCarry(facts(one, { anchor: { sha: sha("a"), origin } }), OPTIONS), {
        carry: false,
        reason: "anchor-not-accepted",
      });
    }
    const lenient: CarryOptions = {
      maxHops: 2,
      acceptedAnchors: ["external-review", "internal-review"],
    };
    assert.equal(
      decideCarry(facts(one, { anchor: { sha: sha("a"), origin: "internal-review" } }), lenient)
        .carry,
      true,
    );
    // A carried anchor is refused even if a caller lists it by mistake.
    const wrong = { maxHops: 2, acceptedAnchors: ["carried"] } as unknown as CarryOptions;
    assert.equal(
      decideCarry(facts(one, { anchor: { sha: sha("a"), origin: "carried" } }), wrong).carry,
      false,
    );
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
  let anchor: string;

  const git = (args: string[]): Promise<string> => root.git.text(args, { cwd: origin.seed });
  /** Merges `main` into the checked-out branch in the seed clone and returns the merge commit. */
  const mergeMain = async (): Promise<string> => {
    await root.git.run(["merge", "--no-ff", "--no-edit", "--quiet", "main"], {
      cwd: origin.seed,
      identity: TEST_IDENTITY,
    });
    return git(["rev-parse", "HEAD"]);
  };
  const decide = async (head: string, maxHops = 2): Promise<string> => {
    const read = await readCarryFacts(root.git, {
      repoDir: origin.seed,
      head,
      anchor: { sha: anchor, origin: "external-review" },
      baseTip: await git(["rev-parse", "main"]),
      maxHops,
    });
    const decision = decideCarry(read, { maxHops, acceptedAnchors: ["external-review"] });
    return decision.carry ? `carried:${String(decision.hops)}` : decision.reason;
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
  });
  after(async () => {
    await root.dispose();
  });

  it("proves a carry across one and two disjoint base merges", async () => {
    await origin.commit("main", { "docs/guide.md": "guide v2\n" }, "base: docs");
    await origin.branch("carry-ok", anchor);
    const first = await mergeMain();
    assert.equal(await decide(first), "carried:1");

    await origin.commit("main", { "docs/more.md": "more\n" }, "base: more docs");
    await root.git.run(["checkout", "--quiet", "carry-ok"], { cwd: origin.seed });
    const second = await mergeMain();
    assert.equal(await decide(second), "carried:2");
    assert.equal(await decide(second, 1), "too-many-hops");
    assert.equal(await decide(anchor), "carried:0");
  });

  it("refuses a plain commit on top of the anchor", async () => {
    await origin.branch("carry-commit", anchor);
    const next = await origin.commit(
      "carry-commit",
      { "src/feature.txt": "changed\n" },
      "new work",
    );
    assert.equal(await decide(next), "not-a-merge");
  });

  it("refuses a merge that was edited by hand", async () => {
    await origin.branch("carry-evil", anchor);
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
    assert.equal(await decide(await git(["rev-parse", "HEAD"])), "not-a-clean-merge");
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
    await root.git.run(["checkout", "--quiet", "overlap"], { cwd: origin.seed });
    const merged = await mergeMain();
    const read = await readCarryFacts(root.git, {
      repoDir: origin.seed,
      head: merged,
      anchor: { sha: reviewed, origin: "external-review" },
      baseTip: await git(["rev-parse", "main"]),
      maxHops: 2,
    });
    assert.equal(read.hops[0]?.treeIsCleanMerge, true);
    assert.deepEqual(decideCarry(read, OPTIONS), {
      carry: false,
      reason: "files-overlap",
      at: merged,
    });
  });

  it("rejects anything that is not a full commit id", async () => {
    await assert.rejects(
      readCarryFacts(root.git, {
        repoDir: origin.seed,
        head: "HEAD",
        anchor: { sha: anchor, origin: "external-review" },
        baseTip: anchor,
        maxHops: 2,
      }),
      TypeError,
    );
  });
});
