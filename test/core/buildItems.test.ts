import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { BuildItemState, BuildPartProgress } from "../../src/core/buildItems.js";
import type { OptInEditor, TextEdit, TextHistory } from "../../src/core/buildItems.js";
import {
  countOpenByHail,
  buildPlanDigest,
  hashIssueText,
  mayDeleteBuildItem,
  nextBuildRound,
  normaliseInsert,
  optInStands,
  recordedPullMissing,
} from "../../src/core/buildItems.js";
import { DEFAULT_RETENTION_DAYS, retentionRules } from "../../src/core/retention.js";
import { MemoryBuildItemStore } from "../fakes/memoryBuildItems.js";
import { runBuildItemContract } from "./buildItems.contract.js";

describe("build items", () => {
  it("follows the store contract in memory", async () => {
    let tick = 0;
    const start = Date.parse("2026-12-01T00:00:00.000Z");
    const store = new MemoryBuildItemStore({ now: () => new Date(start + tick++ * 1000) });
    await runBuildItemContract(store);
  });

  it("saves places without changing revisions and clears only its repository", async () => {
    const store = new MemoryBuildItemStore();
    const repo = { forge: "github", repoId: "places-repo", repo: "octo-org/widgets" };
    const other = { ...repo, repoId: "other-places-repo" };
    for (const [target, issue] of [
      [repo, 1],
      [repo, 2],
      [other, 1],
    ] as const)
      await store.insert({ ...target, issue, state: "waiting" });
    const before = await store.get({ ...repo, issue: 1 });
    assert.ok(before);
    await store.savePlaces(
      repo,
      new Map([
        [1, 1],
        [2, 2],
      ]),
    );
    const placed = await store.get({ ...repo, issue: 1 });
    assert.ok(placed);
    assert.equal(placed.place, 1);
    assert.equal(placed.revision, before.revision);
    await store.savePlaces(repo, new Map([[2, 1]]));
    assert.equal((await store.get({ ...repo, issue: 1 }))?.place, null);
    assert.equal((await store.get({ ...repo, issue: 2 }))?.place, 1);
    assert.equal((await store.get({ ...other, issue: 1 }))?.place, null);
  });

  it("hashes the title and body only, and deletes only a finished row that is older", () => {
    assert.match(hashIssueText("Widgets stick", "They should not."), /^[a-f0-9]{64}$/u);
    assert.equal(hashIssueText("Widgets", "stick"), hashIssueText("Widgets", "stick"));
    assert.notEqual(hashIssueText("Widgets", "stick"), hashIssueText("Widgets", "slip"));
    assert.equal(hashIssueText("A\r\nB", "C\rD"), hashIssueText("A\nB", "C\nD"));
    const now = new Date("2026-12-28T00:00:00.000Z");
    const edge = new Date(now.getTime() - 180 * 24 * 60 * 60_000);
    const closed = { issueState: "closed" as const };
    assert.equal(
      mayDeleteBuildItem({ state: "done", updatedAt: edge, ...closed }, now, 180),
      false,
    );
    assert.equal(
      mayDeleteBuildItem(
        { state: "done", updatedAt: new Date(edge.getTime() - 1), ...closed },
        now,
        180,
      ),
      true,
    );
    assert.equal(
      mayDeleteBuildItem({ state: "stopped", updatedAt: new Date(0), ...closed }, now, 180),
      true,
    );
    assert.equal(
      mayDeleteBuildItem(
        { state: "stopped", updatedAt: new Date(0), issueState: "open" },
        now,
        180,
      ),
      false,
    );
    const part = { state: "done", updatedAt: new Date(0), ...closed, parentIssue: 7 };
    const cases: readonly [Parameters<typeof mayDeleteBuildItem>[0], boolean][] = [
      [part, false],
      [{ ...part, parent: null }, true],
      [{ ...part, parent: { state: "done", issueState: "closed" } }, true],
      [{ ...part, parent: { state: "stopped", issueState: "closed" } }, true],
      [{ ...part, parent: { state: "waiting", issueState: "open" } }, false],
      [{ ...part, parent: { state: "stopped", issueState: "open" } }, false],
      [{ ...part, parent: { state: "done", issueState: null } }, false],
      [{ state: "done", updatedAt: new Date(0), ...closed, hasPartRows: true }, false],
    ];
    for (const [row, expected] of cases)
      assert.equal(mayDeleteBuildItem(row, now, 180), expected, JSON.stringify(row));
    for (const state of ["waiting", "planning", "question", "building", "opening", "open"]) {
      assert.equal(
        mayDeleteBuildItem({ state, updatedAt: new Date(0), ...closed }, now, 180),
        false,
        state,
      );
    }
    for (const state of ["ready", "split"]) {
      assert.equal(
        mayDeleteBuildItem({ state, updatedAt: new Date(0), ...closed }, now, 180),
        false,
      );
    }
    const rule = retentionRules(DEFAULT_RETENTION_DAYS).find((item) => item.table === "build_item");
    assert.equal(rule?.timeColumn, "updated_at");
    assert.match(rule?.where ?? "", /issue_state = 'closed'/u);
    assert.equal(rule?.keepDays, 180);
    assert.equal(rule?.pullRequest, undefined);
  });

  it("refuses progress of a split that cannot be", () => {
    const key = { forge: "github", repoId: "1", repo: "octo-org/widgets", issue: 7 };
    const open = { number: 1, round: 1, issue: null, created: false, linked: false, done: false };
    const made = { ...open, issue: 21, created: true };
    const insert = (...parts: BuildPartProgress[]) =>
      normaliseInsert({ ...key, state: "waiting", parts }).parts.length;
    assert.equal(insert(made, { ...open, number: 2, round: 2 }), 2);
    for (const parts of [
      [{ ...open, created: true }],
      [{ ...open, issue: 21 }],
      [{ ...open, linked: true }],
      [{ ...open, done: true }],
      [made, { ...made, number: 2 }],
      [
        { ...open, round: 2 },
        { ...open, number: 2 },
      ],
      [{ ...open, number: 2 }],
    ])
      assert.throws(() => insert(...parts), TypeError);
  });

  it("binds plan digests to base, issue text and round, and bounds unread recorded pulls", () => {
    const seed = {
      answer: { files: ["src/a.ts"], summary: "Change" },
      base: "a".repeat(40),
      issueTextDigest: "b".repeat(64),
      round: 1,
    };
    const digest = buildPlanDigest(seed);
    assert.match(digest, /^[a-f0-9]{64}$/u);
    assert.equal(buildPlanDigest({ ...seed, round: 2 }) === digest, false);
    assert.equal(buildPlanDigest({ ...seed, base: "c".repeat(40) }) === digest, false);
    const startedAt = new Date("2026-12-28T00:00:00Z");
    assert.equal(
      recordedPullMissing({
        startedAt,
        now: new Date(startedAt.getTime() + 999),
        unreadWaitMs: 1000,
      }),
      "wait",
    );
    assert.equal(
      recordedPullMissing({
        startedAt,
        now: new Date(startedAt.getTime() + 1000),
        unreadWaitMs: 1000,
      }),
      "recorded-pull-missing",
    );
  });

  it("renews an opt-in only when every later edit was by a maintainer", () => {
    const labelAt = new Date("2026-12-02T00:00:00.800Z");
    const digest = hashIssueText("Widgets", "stick");
    const other = hashIssueText("Widgets", "slip");
    const edit = (editor: OptInEditor | null, at: string | null): TextEdit => ({
      editor,
      at: at === null ? null : new Date(at),
    });
    const history = (edits: readonly TextEdit[], complete = true): TextHistory => ({
      edits,
      complete,
      lastEditedAt: edits.reduce<Date | null>((latest, edit) => {
        if (edit.at === null || (latest !== null && latest > edit.at)) return latest;
        return edit.at;
      }, null),
    });
    const stands = (patch: Partial<Parameters<typeof optInStands>[0]>) =>
      optInStands({
        body: history([]),
        title: history([]),
        labelAt,
        stored: digest,
        now: digest,
        ...patch,
      });
    const changed = { stored: other, now: digest };
    assert.deepEqual(
      stands({
        body: history([
          edit("other", "2026-12-03T00:00:00.000Z"),
          edit("other", "2026-12-04T00:00:00.000Z"),
        ]),
        stored: digest,
        now: digest,
      }),
      { outcome: "stands", digest },
    );
    assert.deepEqual(
      stands({
        body: history([edit("other", "2026-12-03T00:00:00.000Z")]),
        stored: other,
        now: digest,
      }),
      { outcome: "needs-label" },
    );
    assert.deepEqual(stands({}), { outcome: "stands", digest });
    assert.deepEqual(
      stands({
        body: history([
          edit("other", "2026-12-03T00:00:00.000Z"),
          edit("maintainer", "2026-12-04T00:00:00.000Z"),
        ]),
        now: digest,
      }),
      { outcome: "stands", digest },
    );
    assert.deepEqual(
      stands({
        body: history([edit("other", "2026-12-03T00:00:00.000Z")]),
        now: other,
      }),
      { outcome: "needs-label" },
    );
    assert.deepEqual(
      stands({
        body: history([edit("other", "2026-12-03T00:00:00.000Z")]),
        title: null,
      }),
      { outcome: "stands", digest },
    );
    assert.deepEqual(stands({ stored: null }), { outcome: "stands", digest });
    assert.deepEqual(stands({ ...changed, storedAt: new Date("2026-12-01T00:00:00Z") }), {
      outcome: "stands",
      digest,
    });
    assert.deepEqual(stands({ ...changed, storedAt: new Date("2026-12-04T00:00:00Z") }), {
      outcome: "unknown",
    });
    assert.deepEqual(
      optInStands({
        body: history([edit("other", "2026-12-03T00:00:00Z")]),
        title: history([]),
        stored: digest,
        storedAt: new Date("2026-12-02T00:00:00Z"),
        labelAt: new Date("2026-12-04T00:00:00Z"),
        now: other,
      }),
      { outcome: "stands", digest: other },
    );
    assert.deepEqual(
      stands({
        ...changed,
        body: history([edit("maintainer", "2026-12-03T00:00:00.000Z")]),
      }),
      { outcome: "stands", digest },
    );
    assert.deepEqual(
      stands({
        ...changed,
        body: history([edit("other", "2026-12-03T00:00:00.000Z")]),
        title: history([edit("maintainer", "2026-12-04T00:00:00.000Z")]),
      }),
      { outcome: "needs-label" },
    );
    assert.deepEqual(
      stands({
        ...changed,
        body: history([
          edit("other", "2026-12-03T00:00:00.000Z"),
          edit("maintainer", "2026-12-04T00:00:00.000Z"),
        ]),
      }),
      { outcome: "needs-label" },
    );
    assert.deepEqual(
      stands({
        ...changed,
        body: history([edit("other", "2026-12-02T00:00:00.100Z")]),
      }),
      { outcome: "needs-label" },
    );
    assert.deepEqual(
      stands({
        ...changed,
        title: history([edit("maintainer", "2026-12-02T00:00:00.100Z")]),
      }),
      { outcome: "stands", digest },
    );
    assert.deepEqual(
      stands({
        ...changed,
        body: history([edit("other", "2026-12-01T23:59:59.900Z")]),
      }),
      { outcome: "unknown" },
    );
    assert.deepEqual(
      stands({
        stored: null,
        body: history([edit("other", "2026-12-01T23:59:59.900Z")]),
      }),
      { outcome: "stands", digest },
    );
    assert.deepEqual(
      stands({
        ...changed,
        body: history([edit("maintainer", "2026-12-03T00:00:00.000Z")], false),
      }),
      { outcome: "unknown" },
    );
    assert.deepEqual(
      stands({
        ...changed,
        body: history([edit("other", "2026-12-03T00:00:00.000Z")], false),
      }),
      { outcome: "unknown" },
    );
    assert.deepEqual(
      stands({
        ...changed,
        body: history(
          [
            edit("other", "2026-12-03T00:00:00.000Z"),
            edit("maintainer", "2026-12-01T23:59:59.000Z"),
          ],
          false,
        ),
      }),
      { outcome: "needs-label" },
    );
    assert.deepEqual(
      stands({
        ...changed,
        body: history(
          [
            edit("maintainer", "2026-12-03T00:00:00.000Z"),
            edit("maintainer", "2026-12-01T23:59:59.000Z"),
          ],
          false,
        ),
      }),
      { outcome: "stands", digest },
    );
    assert.deepEqual(
      stands({
        ...changed,
        body: {
          ...history([edit("maintainer", "2026-12-03T00:00:00Z")], false),
          lastEditedAt: new Date("2026-12-04T00:00:00Z"),
        },
      }),
      { outcome: "unknown" },
    );
    assert.deepEqual(
      stands({
        stored: null,
        title: history([edit("maintainer", "2026-12-01T00:00:00.000Z")], false),
      }),
      { outcome: "unknown" },
    );
    assert.deepEqual(
      stands({
        ...changed,
        title: history([edit("maintainer", "2026-12-03T00:00:00.000Z")], false),
      }),
      { outcome: "unknown" },
    );
    assert.deepEqual(stands({ ...changed, body: history([edit("maintainer", null)]) }), {
      outcome: "unknown",
    });
    assert.deepEqual(stands({ stored: null, body: history([edit("maintainer", null)]) }), {
      outcome: "unknown",
    });
    assert.deepEqual(
      stands({
        ...changed,
        body: history([edit("other", "2026-12-03T00:00:00.000Z"), edit(null, null)]),
      }),
      { outcome: "needs-label" },
    );
    assert.deepEqual(stands({ body: null, title: null }), { outcome: "stands", digest });
    assert.deepEqual(stands({ ...changed, body: null, title: null }), { outcome: "unknown" });
    assert.deepEqual(stands({ now: null }), { outcome: "unknown" });
    assert.deepEqual(stands({ now: "nope" }), { outcome: "unknown" });
    assert.deepEqual(stands({ stored: "nope" }), { outcome: "unknown" });
    assert.deepEqual(stands({ labelAt: null }), { outcome: "unknown" });
    assert.deepEqual(stands({ labelAt: new Date(Number.NaN) }), { outcome: "unknown" });
  });

  it("counts an unlisted opening row, and an unreadable list as unknown", () => {
    const row = (state: BuildItemState, pullNumber: number | null) => ({ state, pullNumber });
    assert.deepEqual(countOpenByHail(null, []), { known: false });
    assert.deepEqual(countOpenByHail([], []), { known: true, value: 0 });
    assert.deepEqual(countOpenByHail([1, 1, 2], []), { known: true, value: 2 });
    assert.deepEqual(countOpenByHail([1], [row("opening", 1), row("open", 2)]), {
      known: true,
      value: 2,
    });
    assert.deepEqual(
      countOpenByHail([1], [row("opening", null), row("opening", null), row("waiting", 9)]),
      { known: true, value: 3 },
    );
    assert.deepEqual(countOpenByHail([0], []), { known: false });
    assert.deepEqual(countOpenByHail([1], [row("open", 0)]), { known: false });
  });

  it("starts a new opt-in round with fresh attempts and failure state and keeps the prior pull number", () => {
    assert.deepEqual(nextBuildRound({ round: 1, pullNumber: 19, pullHistory: [12] }), {
      round: 2,
      pullHistory: [12, 19],
      pullNumber: null,
      attempts: 0,
      failure: null,
      plan: null,
      planDigest: null,
      planBase: null,
      ruling: null,
      acceptedCommentId: null,
      acceptedTextDigest: null,
      unreadWaitAt: null,
      result: null,
      resultFacts: null,
      pullState: null,
      reason: null,
      branch: null,
      marker: null,
      completion: null,
      placeWaitAt: null,
      badAnswers: 0,
      turnsBegun: 0,
      runsLost: 0,
      replans: 0,
      buildTurn: null,
      buildBase: null,
      uncheckedSince: null,
      uncheckedTries: 0,
      questionCommentId: null,
      questionAt: null,
      nextTryAt: null,
    });
  });
});
