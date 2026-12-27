import assert from "node:assert/strict";
import { createHash } from "node:crypto";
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
import type { LostInMerge, UnjudgedCause } from "../../../src/workspace/baseMerges.js";
import type { MissingFile } from "../../../src/workspace/stillMissing.js";
import { FakeCodeHost } from "../../fakes/fakeCodeHost.js";

const sha = (n: number): string => n.toString(16).padStart(40, "0");
const names = (count: number): string[] =>
  Array.from({ length: count }, (_, n) => `src/${String(n)}.ts`);
const file = (path: string, over: Partial<MissingFile> = {}): MissingFile => ({
  ...{ path, found: 0, distinctive: 1, missing: [`missing ${path}`] },
  ...over,
});
const evidence = (path: string, missing: readonly string[] = [`missing ${path}`]) => ({
  ...{ path, found: 0, distinctive: 1, missing },
});
const inMerge = (n: number, named: Partial<LostInMerge>): LostInMerge => ({
  ...{ merge: sha(n), lost: [], unsure: [], gone: [], ...named },
});
const judge = (
  found: readonly LostInMerge[],
  unjudged: readonly { merge: string; because: UnjudgedCause }[] = [],
) => {
  const { outcome, findings, remember } = judgeBaseMerges({
    merges: [],
    judged: [],
    found,
    unjudged,
  });
  return { outcome, remember, changes: baseChangesOf(findings) };
};

describe("judgeBaseMerges", () => {
  it("is clean for guesses and files the branch had deleted, and still names them", () => {
    const line = "a guess that is not stored";
    assert.deepEqual(
      judge([inMerge(1, { unsure: [file("a", { missing: [line] })], gone: ["b"] })]),
      {
        outcome: "clean",
        remember: true,
        changes: [
          { what: "unsure", merge: sha(1), ...evidence("a", []) },
          { what: "gone", merge: sha(1), path: "b" },
        ],
      },
    );
    assert.equal(
      JSON.stringify(judge([inMerge(1, { unsure: [file("a", { missing: [line] })] })])).includes(
        line,
      ),
      false,
    );
  });

  it("blocks for a lost change, and stores the lines of the first three only", () => {
    const lost = names(4).map((path) => file(path));
    const { outcome, remember, changes } = judge([inMerge(1, { lost })]);
    assert.equal(outcome, "blocked");
    assert.equal(remember, true);
    assert.deepEqual(
      changes.map((change) => change.what === "lost" && change.missing),
      [["missing src/0.ts"], ["missing src/1.ts"], ["missing src/2.ts"], []],
    );
    const fourth = changes[3];
    assert.deepEqual(
      fourth?.what === "lost" && { found: fourth.found, distinctive: fourth.distinctive },
      { found: 0, distinctive: 1 },
    );
  });

  it("replaces a missing line Postgres cannot store, and keeps the finding", () => {
    const lost = [file("a", { missing: ["ok", "bad\0line", "lone\uD800", "fine \u{1F642}"] })];
    assert.deepEqual(judge([inMerge(1, { lost })]).changes, [
      {
        ...{ what: "lost", merge: sha(1) },
        ...evidence("a", ["ok", "", "", "fine \u{1F642}"]),
      },
    ]);
  });

  it("does not store a run that ran out of time, and asks again unless a change was lost", () => {
    assert.deepEqual(judge([], [{ merge: sha(2), because: "too-long" }]), {
      outcome: "unreadable",
      remember: false,
      changes: [],
    });
    const lost = judge(
      [inMerge(1, { lost: [file("a")] })],
      [{ merge: sha(2), because: "too-long" }],
    );
    assert.equal(lost.outcome, "blocked");
    assert.equal(lost.remember, false);
    assert.deepEqual(lost.changes[0], { what: "lost", merge: sha(1), ...evidence("a") });
    assert.ok(lost.changes.every((change) => change.what !== "not-judged"));
    assert.deepEqual(judge([], [{ merge: sha(2), because: "no-common-commit" }]), {
      outcome: "blocked",
      remember: true,
      changes: [{ what: "not-judged", merge: sha(2), because: "no-common-commit" }],
    });
    assert.equal(judge([], [{ merge: sha(3), because: "too-many-merges" }]).remember, true);
  });

  it("keeps a path it can name and counts one it cannot", () => {
    for (const path of ["x".repeat(MAX_TEXT + 1), "bad\uFFFDname", "bad\uD800name"]) {
      const judged = judge([inMerge(1, { lost: [file("a"), file(path)] })]);
      assert.equal(judged.outcome, "blocked");
      assert.equal(judged.remember, true);
      assert.deepEqual(judged.changes, [
        { what: "lost", merge: sha(1), ...evidence("a") },
        { what: "unnamed", merge: sha(1), left: 1 },
      ]);
    }
    const emoji = "src/\u{1F642}.ts";
    assert.equal(judge([inMerge(1, { lost: [file(emoji)] })]).changes[0]?.what, "lost");
    const only = judge([inMerge(1, { lost: [file("x".repeat(MAX_TEXT + 1))] })]);
    assert.deepEqual(only, {
      outcome: "blocked",
      remember: true,
      changes: [{ what: "unnamed", merge: sha(1), left: 1 }],
    });
    const both = judge(
      [inMerge(1, { lost: [file("a"), file("bad\uFFFDname")] })],
      [{ merge: sha(1), because: "no-common-commit" }],
    );
    assert.deepEqual(both.changes, [
      { what: "lost", merge: sha(1), ...evidence("a") },
      { what: "unnamed", merge: sha(1), left: 1 },
      { what: "not-judged", merge: sha(1), because: "no-common-commit" },
    ]);
  });

  it("never leaves out in silence what stops a merge", () => {
    const full = judge([
      inMerge(1, { lost: names(MAX_FINDINGS).map((path) => file(path)), gone: ["z"] }),
    ]);
    assert.equal(full.changes.length, MAX_FINDINGS);
    assert.ok(full.changes.every(({ what }) => what === "lost"));
    const many = judge([
      inMerge(1, { lost: names(MAX_FINDINGS).map((path) => file(path)) }),
      inMerge(2, { lost: [file("b")] }),
    ]);
    assert.equal(many.outcome, "blocked");
    assert.equal(many.remember, true);
    const kept = names(MAX_FINDINGS - 2);
    assert.equal(many.changes.length, MAX_FINDINGS);
    assert.deepEqual(
      many.changes.slice(0, kept.length).map((change) => change.what === "lost" && change.path),
      kept,
    );
    assert.deepEqual(many.changes.at(-2), { what: "unnamed", merge: sha(1), left: 2 });
    assert.deepEqual(many.changes.at(-1), {
      ...{ what: "lost", merge: sha(2), path: "b", found: 0, distinctive: 1, missing: [] },
    });
    const merges = Array.from({ length: MAX_FINDINGS + 1 }, (_, n) => ({
      ...{ merge: sha(n), because: "too-many-merges" as const },
    }));
    const { outcome, remember, changes } = judge([], merges);
    assert.deepEqual([outcome, remember, changes.length], ["blocked", true, MAX_FINDINGS]);
    assert.deepEqual(changes.at(-1), { what: "more" });
  });
});

describe("baseChangesOf", () => {
  const lost = {
    ...{ merge: sha(1), what: "lost", path: "a", found: 0, distinctive: 1 },
    missing: ["x"],
  };

  it("reads the evidence of a lost change", () => {
    assert.deepEqual(baseChangesOf([lost]), [
      { what: "lost", merge: sha(1), path: "a", found: 0, distinctive: 1, missing: ["x"] },
    ]);
  });

  it("keeps how many lines were compared only when the lookup stopped early", () => {
    const full = {
      what: "lost",
      merge: sha(1),
      path: "a",
      found: 0,
      distinctive: 1,
      missing: ["x"],
      compared: 10,
      lines: 20,
    };
    assert.deepEqual(baseChangesOf([full])[0], { ...full });
    for (const extra of [
      { compared: 20, lines: 20 },
      { compared: 21, lines: 20 },
      { compared: "10", lines: 20 },
    ]) {
      const read = baseChangesOf([{ ...lost, ...extra }])[0];
      assert.equal(read !== undefined && "compared" in read, false);
    }
  });

  it("takes a finding it does not know, or whose evidence does not fit, for more", () => {
    const strange = [
      { merge: sha(1), what: "new" },
      { what: "lost", path: "a" },
      { ...lost, missing: Array.from({ length: 11 }, () => "x") },
      { ...lost, missing: ["y".repeat(201)] },
      { ...lost, missing: ["bad\0"] },
      { ...lost, missing: ["lone\uD800"] },
      { ...lost, found: 1.5 },
      { ...lost, distinctive: -1 },
      { ...lost, found: "0" },
      { ...lost, missing: "x" },
    ];
    assert.deepEqual(
      baseChangesOf(strange),
      strange.map(() => ({ what: "more" })),
    );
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

  it("is not the version that hid a plain loss in one row", () => {
    const versionOne = createHash("sha256")
      .update(JSON.stringify([1, "base-changes", []]))
      .digest("hex");
    assert.notEqual(baseChangesDigest([]), versionOne);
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
