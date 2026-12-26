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
const declined = record(2, { source: "decline", verdict: "pass" });

test("the newest internal or decline record at the head answers, whatever the order given", () => {
  assert.equal(newestReviewAt([], HEAD, false, MAIN), null);
  assert.equal(newestReviewAt([changes], HEAD, false, MAIN), changes);
  assert.equal(newestReviewAt([changes, declined], HEAD, false, MAIN), declined);
  assert.equal(newestReviewAt([declined, changes], HEAD, false, MAIN), declined);
  const later = record(3, {});
  assert.equal(newestReviewAt([later, declined], HEAD, false, MAIN), later);
});

test("another source or another head never answers", () => {
  const external = record(4, { source: "external-bot", verdict: "pass" });
  const other = record(5, { headSha: "b".repeat(40), verdict: "pass" });
  assert.equal(newestReviewAt([changes, external, other], HEAD, false, MAIN), changes);
});

test("a decline pass recorded in shadow mode counts only in shadow mode", () => {
  const shadow = record(2, { source: "decline", verdict: "pass", detail: { shadow: true } });
  assert.equal(newestReviewAt([changes, shadow], HEAD, false, MAIN), changes);
  assert.equal(newestReviewAt([changes, shadow], HEAD, true, MAIN), shadow);
});

test("a newer review on another base neither counts nor hides the one that does", async () => {
  const other = record(3, { detail: { base: { branch: "topic", diff: "d2", tip: null } } });
  const noBase = { ...record(4, {}), detail: {} };
  const records = [changes, declined, other, noBase];
  assert.equal(newestReviewAt(records, HEAD, false, MAIN), declined);
  assert.equal(newestReviewAt([noBase], HEAD, false, MAIN), null);
  assert.equal(newestReviewAt(records, HEAD, false, { branch: "topic", diff: null }), other);

  const host = new FakeCodeHost();
  const { ref, headSha } = host.addPr({ headSha: HEAD, baseBranch: "topic" });
  const pull = { headSha, baseBranch: "topic" };
  const verdicts = { history: () => Promise.resolve(records) };
  const at = () => reviewAtHead(verdicts, { host, pr: ref }, pull, changes.threadKey, false);
  assert.equal(await at(), other);
});
