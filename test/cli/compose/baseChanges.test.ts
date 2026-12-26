import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  baseChangesDigest,
  baseChangesOf,
  hasNoMerge,
  judgeBaseMerges,
  keptMerges,
  knownMerges,
} from "../../../src/cli/compose/baseChanges.js";
import { MAX_FINDINGS, MAX_TEXT } from "../../../src/core/scanResultsPg.js";
import type { LostInMerge } from "../../../src/workspace/baseMerges.js";
import { FakeCodeHost } from "../../fakes/fakeCodeHost.js";

const sha = (n: number): string => n.toString(16).padStart(40, "0");
const names = (count: number): string[] =>
  Array.from({ length: count }, (_, n) => `src/${String(n)}.ts`);
const inMerge = (n: number, named: Partial<LostInMerge>): LostInMerge => ({
  ...{ merge: sha(n), lost: [], unsure: [], gone: [], ...named },
});
const judge = (
  found: readonly LostInMerge[],
  unjudged: readonly { merge: string; because: "too-long" }[] = [],
) => {
  const { outcome, findings } = judgeBaseMerges({ merges: [], judged: [], found, unjudged });
  return { outcome, changes: baseChangesOf(findings) };
};

describe("judgeBaseMerges", () => {
  it("is clean for guesses and files the branch had deleted, and still names them", () => {
    assert.deepEqual(judge([inMerge(1, { unsure: ["a"], gone: ["b"] })]), {
      outcome: "clean",
      changes: [
        { what: "unsure", merge: sha(1), path: "a" },
        { what: "gone", merge: sha(1), path: "b" },
      ],
    });
  });

  it("blocks for a lost change and, with a reason of its own, for a merge nobody could judge", () => {
    assert.equal(judge([inMerge(1, { lost: ["a"] })]).outcome, "blocked");
    assert.deepEqual(judge([], [{ merge: sha(2), because: "too-long" }]), {
      outcome: "blocked",
      changes: [{ what: "not-judged", merge: sha(2), because: "too-long" }],
    });
  });

  it("names the whole merge when a path cannot be stored exactly", () => {
    for (const path of ["x".repeat(MAX_TEXT + 1), "bad\uFFFDname"]) {
      assert.deepEqual(judge([inMerge(1, { lost: ["a", path] })]).changes, [
        { what: "not-judged", merge: sha(1), because: "path-not-readable" },
      ]);
    }
  });

  it("never leaves out in silence what stops a merge", () => {
    const full = judge([inMerge(1, { lost: names(MAX_FINDINGS), gone: ["z"] })]);
    assert.equal(full.changes.length, MAX_FINDINGS);
    assert.ok(full.changes.every(({ what }) => what === "lost"));
    const many = judge([inMerge(1, { lost: names(MAX_FINDINGS) }), inMerge(2, { lost: ["b"] })]);
    assert.deepEqual(many.changes, [
      { what: "not-judged", merge: sha(1), because: "too-many-files" },
      { what: "lost", merge: sha(2), path: "b" },
    ]);
    const merges = Array.from({ length: MAX_FINDINGS + 1 }, (_, n) => ({
      ...{ merge: sha(n), because: "too-long" as const },
    }));
    const { outcome, changes } = judge([], merges);
    assert.deepEqual([outcome, changes.length], ["blocked", MAX_FINDINGS]);
    assert.deepEqual(changes.at(-1), { what: "more" });
  });
});

describe("baseChangesOf", () => {
  it("takes a finding it does not know for more than can be named", () => {
    const strange = [
      { merge: sha(1), what: "new" },
      { what: "lost", path: "a" },
    ];
    assert.deepEqual(baseChangesOf(strange), [{ what: "more" }, { what: "more" }]);
  });
});

describe("what is kept about each merge", () => {
  const one = { merge: sha(1), fromBase: [sha(2)], lost: ["a"], settled: ["b"], gone: ["c"] };
  it("comes back as it was", () => {
    const judged = [one, { ...one, merge: sha(3), lost: null }];
    assert.deepEqual(knownMerges(JSON.parse(JSON.stringify(keptMerges(judged)))), judged);
  });
  it("leaves out a merge that cannot be stored whole, and reads nothing from another shape", () => {
    const odd = { ...one, lost: ["bad\uFFFDname"] };
    const long = { ...one, lost: names(2001) };
    assert.deepEqual(keptMerges([odd, long, one]), [one]);
    for (const stored of [null, "x", [{ merge: 1 }]]) assert.deepEqual(knownMerges(stored), []);
  });
});

describe("baseChangesDigest", () => {
  it("is another one for other lockfiles", () => {
    assert.notEqual(baseChangesDigest(["a.lock"]), baseChangesDigest([]));
  });
});

describe("hasNoMerge", () => {
  it("is true only for a whole list without a merge", async () => {
    const host = new FakeCodeHost();
    host.addRepo("octo-org/widgets");
    const pull = host.addPr({ slug: "octo-org/widgets" });
    const commit = (...parents: string[]) => ({
      ...{ sha: sha(1), message: "x", parents, accountIds: [], emails: [] },
    });
    host.prs.commits = () => Promise.resolve([commit(sha(2))]);
    assert.equal(await hasNoMerge(host, pull), true);
    host.prs.commits = () => Promise.resolve([commit(sha(2)), commit(sha(2), sha(3))]);
    assert.equal(await hasNoMerge(host, pull), false);
    delete host.prs.commits;
    assert.equal(await hasNoMerge(host, pull), false);
  });
});
