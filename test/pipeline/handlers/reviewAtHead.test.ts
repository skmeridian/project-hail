import assert from "node:assert/strict";
import { test } from "node:test";

import type { VerdictRecord } from "../../../src/core/types.js";
import { newestReviewAt, reviewAtHead } from "../../../src/pipeline/handlers/reviewAtHead.js";

const HEAD = "a".repeat(40);

function record(seq: number, seed: Partial<VerdictRecord>): VerdictRecord {
  return {
    threadKey: "octo-org/widgets#7",
    headSha: HEAD,
    source: "internal",
    verdict: "changes",
    cycle: 1,
    recordedAt: new Date(0),
    detail: {},
    seq,
    ...seed,
  };
}

const changes = record(1, {});
const declined = record(2, { source: "decline", verdict: "pass" });

test("the newest internal or decline record at the head answers, whatever the order given", async () => {
  assert.equal(newestReviewAt([], HEAD, false), null);
  assert.equal(newestReviewAt([changes], HEAD, false), changes);
  assert.equal(newestReviewAt([changes, declined], HEAD, false), declined);
  assert.equal(newestReviewAt([declined, changes], HEAD, false), declined);
  const later = record(3, {});
  assert.equal(newestReviewAt([later, declined], HEAD, false), later);
  const store = { atHead: () => Promise.resolve([declined, changes]) };
  assert.equal(await reviewAtHead(store, changes.threadKey, HEAD, false), declined);
});

test("another source or another head never answers", () => {
  const external = record(4, { source: "external-bot", verdict: "pass" });
  const other = record(5, { headSha: "b".repeat(40), verdict: "pass" });
  assert.equal(newestReviewAt([changes, external, other], HEAD, false), changes);
});

test("a decline pass recorded in shadow mode counts only in shadow mode", () => {
  const shadow = record(2, { source: "decline", verdict: "pass", detail: { shadow: true } });
  assert.equal(newestReviewAt([changes, shadow], HEAD, false), changes);
  assert.equal(newestReviewAt([changes, shadow], HEAD, true), shadow);
});
