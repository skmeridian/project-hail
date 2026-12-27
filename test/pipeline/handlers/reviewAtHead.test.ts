import assert from "node:assert/strict";
import { test } from "node:test";

import type { VerdictRecord } from "../../../src/core/types.js";
import { FakeCodeHost } from "../../fakes/fakeCodeHost.js";
import { newestReviewAt, reviewAtHead } from "../../../src/pipeline/handlers/reviewAtHead.js";

const HEAD = "a".repeat(40);
const MAIN = { branch: "main", diff: null };

function record(seq: number, seed: Partial<VerdictRecord>): VerdictRecord {
  return {
    threadKey: "octo-org/widgets#7",
    headSha: HEAD,
    source: "internal",
    verdict: "changes",
    cycle: 1,
    recordedAt: new Date(0),
    seq,
    ...seed,
    detail: { base: { branch: "main", diff: "d1", tip: null }, ...seed.detail },
  };
}

const changes = record(1, {});
/** What an older version recorded when the fixer had declined every finding. */
const declined = record(2, { source: "decline", verdict: "pass" });

test("the newest internal record at the head answers and a decline never does, whatever the order given", () => {
  assert.equal(newestReviewAt([], HEAD, MAIN), null);
  assert.equal(newestReviewAt([changes], HEAD, MAIN), changes);
  assert.equal(newestReviewAt([changes, declined], HEAD, MAIN), changes);
  assert.equal(newestReviewAt([declined, changes], HEAD, MAIN), changes);
  const later = record(3, {});
  assert.equal(newestReviewAt([later, declined], HEAD, MAIN), later);
});

test("another source or another head never answers", () => {
  const external = record(4, { source: "external-bot", verdict: "pass" });
  const other = record(5, { headSha: "b".repeat(40), verdict: "pass" });
  assert.equal(newestReviewAt([changes, external, other], HEAD, MAIN), changes);
});

test("a newer review on another base neither counts nor hides the one that does", async () => {
  const other = record(3, { detail: { base: { branch: "topic", diff: "d2", tip: null } } });
  const noBase = { ...record(4, {}), detail: {} };
  const records = [changes, declined, other, noBase];
  assert.equal(newestReviewAt(records, HEAD, MAIN), changes);
  assert.equal(newestReviewAt([noBase], HEAD, MAIN), null);
  assert.equal(newestReviewAt(records, HEAD, { branch: "topic", diff: null }), other);

  const host = new FakeCodeHost();
  const { ref, headSha } = host.addPr({ headSha: HEAD, baseBranch: "topic" });
  const pull = { headSha, baseBranch: "topic" };
  const verdicts = { history: () => Promise.resolve(records) };
  const at = () => reviewAtHead(verdicts, { host, pr: ref }, pull, changes.threadKey);
  assert.equal(await at(), other);
});
