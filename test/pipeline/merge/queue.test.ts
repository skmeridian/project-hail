import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { QueueObservation, QueueStep } from "../../../src/pipeline/merge/index.js";
import { beforePush, nextQueueStep } from "../../../src/pipeline/merge/index.js";
import { HEAD, NOW, ok, OTHER_HEAD, RATE_LIMITED, UNREADABLE } from "./fixtures.js";

const cfg = { queueStuckAfterMs: 60 * 60_000 };
const tracked = { head: HEAD, enqueuedAt: new Date(NOW.getTime() - 5 * 60_000) };
type Entry = NonNullable<Extract<QueueObservation["entry"], { ok: true }>["value"]>;
const entry = (state: Entry["state"], headSha: string = HEAD): QueueObservation["entry"] =>
  ok({ state, headSha });
const pr = (state: "open" | "closed" | "merged", headSha: string = HEAD): QueueObservation["pr"] =>
  ok({ state, headSha });

describe("nextQueueStep", () => {
  const rows: readonly (readonly [string, QueueObservation, QueueStep])[] = [
    ["queued", { pr: pr("open"), entry: entry("queued") }, { kind: "waiting" }],
    ["awaiting checks", { pr: pr("open"), entry: entry("awaiting_checks") }, { kind: "waiting" }],
    ["mergeable", { pr: pr("open"), entry: entry("mergeable") }, { kind: "waiting" }],
    ["locked", { pr: pr("open"), entry: entry("locked") }, { kind: "waiting" }],
    ["an unknown entry state", { pr: pr("open"), entry: entry("unknown") }, { kind: "waiting" }],
    [
      "merged at the tracked head",
      { pr: pr("merged"), entry: ok(null) },
      { kind: "merged", atTrackedHead: true },
    ],
    [
      "merged at another head",
      { pr: pr("merged", OTHER_HEAD), entry: ok(null) },
      { kind: "merged", atTrackedHead: false },
    ],
    [
      "merged, entry unreadable",
      { pr: pr("merged"), entry: UNREADABLE },
      { kind: "merged", atTrackedHead: true },
    ],
    ["closed", { pr: pr("closed"), entry: ok(null) }, { kind: "closed" }],
    [
      "no entry and no re-read of the pull request: nothing is known",
      { pr: pr("open"), entry: ok(null) },
      { kind: "unknown" },
    ],
    [
      "no entry, re-read unreadable: nothing is known",
      { pr: pr("open"), entry: ok(null), prAfter: UNREADABLE },
      { kind: "unknown" },
    ],
    [
      "no entry, first time: unknown, look again",
      { pr: pr("open"), entry: ok(null), prAfter: pr("open") },
      { kind: "unknown", absentObservations: 1 },
    ],
    [
      "no entry because it merged between the two reads",
      { pr: pr("open"), entry: ok(null), prAfter: pr("merged") },
      { kind: "merged", atTrackedHead: true },
    ],
    [
      "no entry because it was closed between the two reads",
      { pr: pr("open"), entry: ok(null), prAfter: pr("closed") },
      { kind: "closed" },
    ],
    [
      "no entry because the head moved between the two reads",
      { pr: pr("open"), entry: ok(null), prAfter: pr("open", OTHER_HEAD) },
      { kind: "superseded", dequeue: false },
    ],
    [
      "marked unmergeable by the queue",
      { pr: pr("open"), entry: entry("unmergeable") },
      { kind: "evicted", failure: { head: HEAD, reason: "queue-unmergeable" }, dequeue: true },
    ],
    [
      "the entry is for another head",
      { pr: pr("open"), entry: entry("queued", OTHER_HEAD) },
      { kind: "evicted", failure: { head: HEAD, reason: "queue-entry-wrong-head" }, dequeue: true },
    ],
    [
      "head moved, still queued",
      { pr: pr("open", OTHER_HEAD), entry: entry("queued") },
      { kind: "superseded", dequeue: true },
    ],
    [
      "head moved, no longer queued",
      { pr: pr("open", OTHER_HEAD), entry: ok(null) },
      { kind: "superseded", dequeue: false },
    ],
    ["pull request unreadable", { pr: UNREADABLE, entry: entry("queued") }, { kind: "unknown" }],
    ["pull request rate-limited", { pr: RATE_LIMITED, entry: ok(null) }, { kind: "unknown" }],
    [
      "entry unreadable: not an eviction",
      { pr: pr("open"), entry: UNREADABLE },
      { kind: "unknown" },
    ],
  ];
  for (const [title, seen, expected] of rows) {
    it(title, () => {
      assert.deepEqual(nextQueueStep(tracked, seen, NOW, cfg), expected);
    });
  }

  it("records an eviction only on the second missing entry in a row, bound to the tracked head", () => {
    const gone = { pr: pr("open"), entry: ok(null), prAfter: pr("open") };
    const first = nextQueueStep(tracked, gone, NOW, cfg);
    assert.deepEqual(first, { kind: "unknown", absentObservations: 1 });
    const second = nextQueueStep({ ...tracked, absentObservations: 1 }, gone, NOW, cfg);
    assert.deepEqual(second, {
      kind: "evicted",
      failure: { head: HEAD, reason: "queue-evicted" },
      dequeue: false,
    });
    // A stored count that is not a count starts over instead of evicting.
    for (const odd of [Number.NaN, -3, 0.5]) {
      const step = nextQueueStep({ ...tracked, absentObservations: odd }, gone, NOW, cfg);
      assert.deepEqual(step, { kind: "unknown", absentObservations: 1 });
    }
    // Even a second look decides nothing without the re-read.
    const noReread = { pr: pr("open"), entry: ok(null) };
    assert.deepEqual(nextQueueStep({ ...tracked, absentObservations: 1 }, noReread, NOW, cfg), {
      kind: "unknown",
    });
  });

  it("reports an entry that has been queued too long, exactly from the limit", () => {
    const seen = { pr: pr("open"), entry: entry("awaiting_checks") };
    const justUnder = {
      head: HEAD,
      enqueuedAt: new Date(NOW.getTime() - cfg.queueStuckAfterMs + 1),
    };
    const atLimit = { head: HEAD, enqueuedAt: new Date(NOW.getTime() - cfg.queueStuckAfterMs) };
    assert.deepEqual(nextQueueStep(justUnder, seen, NOW, cfg), { kind: "waiting" });
    assert.deepEqual(nextQueueStep(atLimit, seen, NOW, cfg), {
      kind: "stuck",
      reason: "queue-stuck",
    });
  });

  it("an entry of unknown age is reported rather than waited on forever", () => {
    const odd = { head: HEAD, enqueuedAt: new Date(Number.NaN) };
    const step = nextQueueStep(odd, { pr: pr("open"), entry: entry("queued") }, NOW, cfg);
    assert.equal(step.kind, "stuck");
  });
});

describe("beforePush", () => {
  it("pushes only when the pull request is known not to be queued", () => {
    assert.equal(beforePush(ok(null)), "push");
    assert.equal(beforePush(entry("queued")), "dequeue-then-push");
    assert.equal(beforePush(entry("unmergeable", OTHER_HEAD)), "dequeue-then-push");
    assert.equal(beforePush(UNREADABLE), "do-not-push");
    assert.equal(beforePush(RATE_LIMITED), "do-not-push");
  });
});
