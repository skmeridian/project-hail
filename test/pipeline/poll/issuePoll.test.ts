import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { HostError, known, RateLimited, unread } from "../../../src/forge/types.js";
import type { IssuePage, IssueSource, RepoRef } from "../../../src/forge/types.js";
import {
  createIssuePollTask,
  decideIssuePoll,
  readIssueList,
} from "../../../src/pipeline/poll/issuePoll.js";
import type { IssuePollInput, IssuePollRow } from "../../../src/pipeline/poll/issuePoll.js";
import { FakeClock } from "../../fakes/clock.js";
import { MemoryLogger } from "../../fakes/logger.js";

const NOON = Date.parse("2026-03-01T12:00:00Z");
const at = (minutes: number): Date => new Date(NOON + minutes * 60_000);

const listed = (number: number, updated = 0) => ({
  ...{ repoId: "4711", number, title: "Invented issue", updatedAt: at(updated).toISOString() },
  ...{ body: known(""), state: "open" as const, labels: known(["bot:build"]) },
});
const row = (issue: number, over: Partial<IssuePollRow> = {}): IssuePollRow => ({
  ...{ issue, state: "waiting", parentIssue: null, lastLook: at(0), active: false },
  ...{ nextTryAt: null, lastFailed: null },
  ...over,
});
const decide = (over: Partial<IssuePollInput>): readonly number[] =>
  decideIssuePoll({ listed: [], complete: true, rows: [], now: at(60), limit: 50, ...over });

describe("which issues a poll asks for", () => {
  it("asks for a new issue and for one that changed since its last look began", () => {
    const issues = [listed(1), listed(2, 10), listed(3, -10), listed(4), listed(5, 10)];
    const rows = [
      row(1, { state: null, lastLook: null }),
      row(2),
      row(3),
      row(4, { active: true, lastLook: null }),
      // The look began before the comment and ended after it.
      row(5, { state: "question", lastLook: at(8) }),
    ];
    assert.deepEqual(decide({ listed: issues, rows }), [1, 2, 5]);
  });

  it("settles after the look that Hail's own comment caused", () => {
    // The look began at 0 and wrote its comment at 5. The next one began at 15.
    const listing = [listed(1, 5)];
    assert.deepEqual(decide({ listed: listing, rows: [row(1)], now: at(15) }), [1]);
    assert.deepEqual(decide({ listed: listing, rows: [row(1, { lastLook: at(15) })] }), []);
  });

  it("comes back at the slow pace to a labelled issue without a row, as after shadow mode", () => {
    const input = { listed: [listed(1, -10)], rows: [row(1, { state: null })] };
    assert.deepEqual(decide({ ...input, now: at(29) }), []);
    assert.deepEqual(decide({ ...input, now: at(30) }), [1]);
  });

  it("leaves an issue alone for a while after a look that failed for good", () => {
    const failed = { lastFailed: at(50) };
    const rows = [row(1, failed), row(2, { ...failed, lastLook: null }), row(3, failed)];
    const input = { listed: [listed(1, 40), listed(2, 40)], rows };
    assert.deepEqual(decide(input), []);
    assert.deepEqual(decide({ ...input, now: at(80) }), [2, 1, 3]);
    const healed = [row(1, { ...failed, lastLook: at(52) })];
    assert.deepEqual(decide({ listed: [listed(1, 55)], rows: healed }), [1]);
  });

  it("keeps the time that a missing issue waits for, but not for ever", () => {
    const rows = [row(1, { lastLook: at(55), nextTryAt: at(65) })];
    assert.deepEqual(decide({ rows }), []);
    assert.deepEqual(decide({ rows, now: at(66) }), [1]);
    assert.deepEqual(decide({ rows: [row(1, { nextTryAt: at(600) })] }), [1]);
  });

  it("asks for an unfinished issue that lost its label, but only by a complete list", () => {
    const rows = [row(1), row(2, { state: "split" }), row(3, { state: "done" })];
    assert.deepEqual(decide({ rows }), [1, 2]);
    assert.deepEqual(decide({ rows, complete: false }), []);
  });

  it("looks at a part every half hour, because no list names it", () => {
    const part = { parentIssue: 9, state: "question" };
    const rows = [row(1, part), row(2, { ...part, lastLook: at(45) })];
    assert.deepEqual(decide({ rows, complete: false }), [1]);
  });

  it("leaves an issue alone whose pull request is being made", () => {
    const rows = ["building", "opening", "open"].map((state, index) => row(index + 1, { state }));
    assert.deepEqual(decide({ rows }), []);
    assert.deepEqual(decide({ rows, listed: [listed(1, 30), listed(3, 30)] }), []);
  });

  it("takes those that waited longest when there are too many", () => {
    const rows = [row(1, { lastLook: at(30) }), row(2, { lastLook: at(20) }), row(3)];
    assert.deepEqual(decide({ rows, limit: 2 }), [3, 2]);
  });
});

const sourceOf = (listOpen: IssueSource["listOpen"]): IssueSource => ({
  listOpen,
  read: () => Promise.resolve({ kind: "absent" }),
});
const WIDGETS: RepoRef = { forgeId: "main", slug: "octo-org/widgets" };
const GADGETS: RepoRef = { forgeId: "main", slug: "octo-org/gadgets" };

describe("polling for issues", () => {
  it("reads every page, and says when the list was cut short", async () => {
    const pages: IssuePage[] = [
      { issues: [listed(1)], next: known("2"), unreadable: 0 },
      { issues: [listed(2)], next: known(null), unreadable: 0 },
    ];
    let page = 0;
    const source = sourceOf(() =>
      Promise.resolve(pages[page++] ?? { issues: [], next: unread(), unreadable: 0 }),
    );
    const all = await readIssueList(source, WIDGETS, "bot:build");
    assert.deepEqual([all.issues.length, all.complete], [2, true]);
    const cut = await readIssueList(source, WIDGETS, "bot:build");
    assert.deepEqual([cut.issues.length, cut.complete], [0, false]);
    const gap = sourceOf(() =>
      Promise.resolve({ issues: [listed(1)], next: known(null), unreadable: 1 }),
    );
    const { issues, complete } = await readIssueList(gap, WIDGETS, "bot:build");
    assert.deepEqual([issues.length, complete], [1, false], "nothing is taken as gone");
  });

  it("asks for the readable issues of a list with a strange entry, and says so in the log", async () => {
    const { queued, counts, events } = await poll(() =>
      Promise.resolve({ issues: [listed(7)], next: known(null), unreadable: 1 }),
    );
    assert.equal(queued.length, 2);
    assert.equal(counts?.["failed"], 0);
    assert.deepEqual(events, ["poll.issues.unreadable", "poll.issues.unreadable"]);
  });

  const poll = async (listOpen: IssueSource["listOpen"], ids: (string | null)[] = []) => {
    const queued: string[] = [];
    const log = new MemoryLogger();
    const task = createIssuePollTask({
      ...{ forgeId: "main", defaultForgeId: "main", source: sourceOf(listOpen) },
      repos: [WIDGETS, GADGETS].map((ref) => ({ ref, label: "bot:build" })),
      stableId: ({ slug }) =>
        Promise.resolve(ids.length === 0 ? `id-${slug}` : (ids.pop() ?? null)),
      rows: () => Promise.resolve([]),
      jobs: {
        ingest: ({ deliveryId }, jobs) => {
          queued.push(...jobs.map(({ threadKey }) => threadKey));
          return Promise.resolve({ duplicate: false, deliveryId, jobs: [] });
        },
      },
    });
    const { counts } = await task.run({
      ...{ clock: new FakeClock(), signal: new AbortController().signal, log },
    });
    return { queued: queued.sort(), counts, events: log.events.map(({ name }) => name) };
  };

  it("queues a look under the immutable id of the repository", async () => {
    const { queued, counts } = await poll(() =>
      Promise.resolve({ issues: [listed(7)], next: known(null), unreadable: 0 }),
    );
    assert.deepEqual(queued, [
      "issue:main@id-octo-org/gadgets#7",
      "issue:main@id-octo-org/widgets#7",
    ]);
    assert.deepEqual(counts, { queued: 2, failed: 0 });
  });

  it("goes on after a repository that fails or has no id, and counts it", async () => {
    let calls = 0;
    const failing = await poll(() => {
      calls += 1;
      return calls === 1
        ? Promise.reject(new HostError("forbidden", "no"))
        : Promise.resolve({ issues: [listed(7)], next: known(null), unreadable: 0 });
    });
    assert.deepEqual([failing.queued.length, failing.counts], [1, { queued: 1, failed: 1 }]);
    assert.deepEqual(failing.events, ["poll.repo.failed"]);
    const nameless = await poll(
      () => Promise.resolve({ issues: [listed(7)], next: known(null), unreadable: 0 }),
      ["4711", null],
    );
    assert.deepEqual(nameless.counts, { queued: 1, failed: 1 });
  });

  it("leaves the rest of the code host for later after a rate limit", async () => {
    let calls = 0;
    const { counts, events } = await poll(() => {
      calls += 1;
      return Promise.reject(new RateLimited("later", "primary", at(5)));
    });
    assert.deepEqual([calls, counts, events], [1, { queued: 0, failed: 0 }, ["poll.rate-limited"]]);
  });
});
