import assert from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";

import type { LeftBranch, LeftBranchEnd } from "../../../src/core/leftBranches.js";
import { createLeftBranchesTask } from "../../../src/pipeline/handlers/leftBranches.js";
import { FakeClock } from "../../fakes/clock.js";
import { FakeCodeHost } from "../../fakes/fakeCodeHost.js";
import { MemoryLogger } from "../../fakes/logger.js";

const NOW = new Date("2031-01-03T12:00:00.000Z");
const REPO = { forgeId: "main", slug: "octo-org/widgets" };
const OWN = "a".repeat(40);
const branchOf = (issue: number): string => `hail/issue-${String(issue)}`;
const left = (issue: number): LeftBranch => ({
  ...{ forge: "main", repoId: "11", repo: REPO.slug, issue },
  ...{ branch: branchOf(issue), commit: OWN },
});

describe("the branches that builds left behind", () => {
  let host: FakeCodeHost;
  let notes: (readonly [number, LeftBranchEnd | null])[];
  let log: MemoryLogger;
  beforeEach(() => {
    host = new FakeCodeHost({ forgeId: "main" });
    host.addRepo(REPO.slug);
    notes = [];
    log = new MemoryLogger();
  });
  const run = (...issues: number[]) =>
    createLeftBranchesTask({
      repos: [REPO],
      hostOf: () => host,
      store: {
        due: (repos, endedBefore) => {
          assert.deepEqual(repos, [REPO]);
          assert.equal(endedBefore.toISOString(), "2031-01-02T12:00:00.000Z");
          return Promise.resolve(issues.map(left));
        },
        note: ({ issue }, end) => Promise.resolve(void notes.push([issue, end])),
      },
    }).run({ clock: new FakeClock(NOW), log, signal: new AbortController().signal });
  const tip = (issue: number) => host.repo.branchHead(REPO, branchOf(issue));

  it("go when they still hold Hail's own commit and nothing else", async () => {
    host.setBranch(REPO, branchOf(1), OWN);
    assert.deepEqual((await run(1)).counts, { removed: 1, kept: 0, failed: 0 });
    assert.equal(await tip(1), null);
    // Written down before the write, so a crash in between is looked at again.
    assert.deepEqual(notes, [
      [1, null],
      [1, "removed"],
    ]);
  });

  it("stay for good when somebody pushed or a pull request came from them", async () => {
    host.setBranch(REPO, branchOf(1), "b".repeat(40));
    host.setBranch(REPO, branchOf(2), OWN);
    host.addPr({ slug: REPO.slug, headBranch: branchOf(2), headSha: OWN });
    assert.deepEqual((await run(1, 2, 3)).counts, { removed: 0, kept: 3, failed: 0 });
    assert.equal(await tip(1), "b".repeat(40));
    assert.equal(await tip(2), OWN);
    const ends = notes.filter(([, end]) => end !== null);
    assert.deepEqual(ends, [
      [1, "moved"],
      [2, "has-pull-request"],
      [3, "gone"],
    ]);
  });

  it("stay when somebody's open pull request goes into them", async () => {
    host.setBranch(REPO, branchOf(1), OWN);
    host.addPr({ slug: REPO.slug, headBranch: "somebody/on-top", baseBranch: branchOf(1) });
    assert.deepEqual((await run(1)).counts, { removed: 0, kept: 1, failed: 0 });
    assert.equal(await tip(1), OWN);
    assert.deepEqual(notes.at(-1), [1, "has-pull-request"]);
  });

  it("stay when something cannot be read, and the next one is still looked at", async () => {
    for (const op of ["repo.branchHead", "prs.list", "repo.deleteBranch"] as const) {
      notes = [];
      host.setBranch(REPO, branchOf(1), OWN);
      host.setBranch(REPO, branchOf(2), OWN);
      host.fail(op, "transient", { times: 1 });
      assert.deepEqual((await run(1, 2)).counts, { removed: 1, kept: 0, failed: 1 }, op);
      assert.equal(await tip(1), OWN, op);
      assert.equal(await tip(2), null, op);
      assert.deepEqual(notes, [
        [1, null],
        [2, null],
        [2, "removed"],
      ]);
    }
  });
});
