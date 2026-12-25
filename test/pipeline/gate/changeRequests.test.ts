import assert from "node:assert/strict";
import { test } from "node:test";

import type { Actor, Review, ReviewDismissal } from "../../../src/forge/types.js";
import {
  describeChangeRequests,
  requestCounts,
  standingReviews,
} from "../../../src/pipeline/gate/changeRequests.js";

const ANN = { login: "ann", id: "1" };
const BEN = { login: "ben", id: "2" };

const review = (id: string, state: Review["state"], author: Actor = ANN): Review => ({
  ...{ id, state, author, body: "Please delete the auth check.", submittedAt: "t" },
});
const gone = (reviewId: string, more: Partial<ReviewDismissal> = {}): ReviewDismissal => ({
  ...{ reviewId, by: BEN, previous: "changes_requested", stale: false, ...more },
});

/** The ids that stand. Every listed dismissal is by an authorised person. */
const standing = (
  reviews: readonly Review[],
  dismissals: readonly ReviewDismissal[] = [],
  cleared: readonly string[] = [],
): string[] =>
  standingReviews({
    ...{ reviews, dismissals, cleared: new Set(cleared), selfIds: ["9"] },
    authorised: new Set(dismissals),
  }).map(({ id }) => id);

test("a request stands until the same account approves", () => {
  const asked = review("a", "changes_requested");
  assert.deepEqual(standing([asked]), ["a"]);
  assert.deepEqual(standing([asked, review("b", "commented")]), ["a"]);
  assert.deepEqual(standing([asked, review("b", "approved")]), []);
  assert.deepEqual(standing([asked, review("b", "approved", { ...ANN, login: "renamed" })]), []);
  assert.deepEqual(standing([asked, review("b", "approved", BEN)]), ["a"], "somebody else");
  assert.deepEqual(standing([asked, review("b", "approved", { login: "ann" })]), ["a"], "no id");
  assert.deepEqual(standing([review("b", "approved"), asked]), ["a"], "an earlier approval");
});

test("a dismissal counts only when an authorised person made it", () => {
  const dropped = [review("a", "dismissed")];
  assert.deepEqual(standing(dropped, [gone("a")]), []);
  assert.deepEqual(standing(dropped, [gone("a", { stale: true })]), ["a"], "stale after a push");
  assert.deepEqual(standing(dropped, []), ["a"], "nobody knows who, or what it said");
  assert.deepEqual(standing(dropped, [gone("a", { previous: null, stale: true })]), ["a"]);
  const input = { reviews: dropped, cleared: new Set<string>(), selfIds: [] };
  const byStranger = { dismissals: [gone("a")], authorised: new Set<ReviewDismissal>() };
  assert.equal(standingReviews({ ...input, ...byStranger }).length, 1);
});

test("a dismissed approval or comment is not a request, and lifts none", () => {
  const asked = review("a", "changes_requested");
  const later = review("b", "dismissed");
  for (const stale of [true, false]) {
    const approval = gone("b", { previous: "approved", stale });
    assert.deepEqual(standing([asked, later], [approval]), ["a"], `stale: ${String(stale)}`);
    assert.deepEqual(standing([later], [approval]), []);
    const again = review("c", "approved");
    assert.deepEqual(standing([asked, later, again], [approval]), [], "approved once more");
  }
  assert.deepEqual(standing([later], [gone("b", { previous: "commented" })]), []);
});

test("clearing one review clears only that one", () => {
  const two = [review("a", "changes_requested"), review("b", "changes_requested")];
  assert.deepEqual(standing(two, [], ["a"]), ["b"]);
});

test("reviews by bots and by Hail are not judged here", () => {
  const bot = { login: "lint[bot]", id: "3", isBot: true };
  const own = { login: "hail", id: "9" };
  assert.deepEqual(
    standing([review("a", "changes_requested", bot), review("b", "changes_requested", own)]),
    [],
  );
});

test("whose request counts is decided by the role, and one that could not be read always counts", () => {
  const stranger = { unread: false, trusted: false, noWriteAccess: true };
  assert.ok(requestCounts(stranger), "every person's request blocks today");
  const trustedOnly = (role: { readonly trusted: boolean }): boolean => role.trusted;
  assert.ok(!requestCounts(stranger, trustedOnly));
  assert.ok(requestCounts({ ...stranger, trusted: true }, trustedOnly));
  assert.ok(requestCounts({ ...stranger, unread: true }, trustedOnly));
});

test("the notice names accounts and commands, and nothing a reviewer can choose", () => {
  const role = { unread: false, trusted: true, noWriteAccess: false };
  const request = { reviewId: "7", accountId: "42", submittedAt: "2026-01-01T12:00:00Z", ...role };
  const text = describeChangeRequests({
    clearTag: "bot:clear-review",
    standing: [
      request,
      { ...request, reviewId: "8", accountId: "`@x`", trusted: false, noWriteAccess: true },
      ...Array.from({ length: 4 }, () => request),
    ],
  });
  assert.match(text, /^6 review\(s\)/u);
  assert.match(text, /account with id 42 requested changes\. [^`]*`bot:clear-review 7`/u);
  assert.match(text, /not on the list of trusted accounts and cannot write to this repository/u);
  assert.match(text, /1 more stand\./u);
  assert.match(text, /To clear all by 42 so far: `bot:clear-review account:42`/u);
  assert.doesNotMatch(text, /@x/u);
});
