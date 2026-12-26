import assert from "node:assert/strict";
import { test } from "node:test";

import type { Actor, Review, ReviewDismissal } from "../../../src/forge/types.js";
import {
  describeChangeRequests,
  describeUncounted,
  requestCounts,
  standingReviews,
} from "../../../src/pipeline/gate/changeRequests.js";
import type { ChangeRequest } from "../../../src/pipeline/gate/changeRequests.js";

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

test("a request counts unless its author is known to have no write access and no role", () => {
  const stranger = { unread: false, trusted: false, listed: false, writes: "no" } as const;
  assert.ok(!requestCounts(stranger, "writers"));
  assert.ok(requestCounts(stranger, "everyone"));
  for (const more of [
    { writes: "yes" },
    { writes: "unread" },
    { listed: true },
    { unread: true },
  ] as const) {
    assert.ok(requestCounts({ ...stranger, ...more }, "writers"), JSON.stringify(more));
  }
});

test("the notice names accounts and commands, and nothing a reviewer can choose", () => {
  const role = { unread: false, trusted: true, listed: true, writes: "yes" } as const;
  const request = { reviewId: "7", accountId: "42", submittedAt: "2026-01-01T12:00:00Z", ...role };
  const other = { ...request, trusted: false, writes: "no" } as const;
  const text = describeChangeRequests({
    clearTag: "bot:clear-review",
    fixTag: "bot:fix",
    startsFixer: false,
    standing: [
      request,
      { ...other, reviewId: "8", accountId: "`@x`" },
      ...["10", "11", "12", "13"].map((id) => ({ ...other, reviewId: id, accountId: id })),
    ],
  });
  assert.match(text, /^6 account\(s\)/u);
  assert.match(text, /account with id 42 requested changes\. [^`]*`bot:clear-review 7`/u);
  assert.match(text, /not on the list of trusted accounts and cannot write to this repository/u);
  assert.match(text, /1 more do\./u);
  assert.doesNotMatch(text, /@x/u);
  assert.match(text, /`bot:fix` hands the requests of trusted accounts/u);
  const strangers = {
    ...{ clearTag: "bot:clear-review", fixTag: "bot:fix", startsFixer: false },
    standing: [{ ...request, trusted: false }],
  };
  assert.doesNotMatch(describeChangeRequests(strangers), /bot:fix/u);
});

test("the notice counts an account once, by its id and its latest request", () => {
  const first = {
    ...{ reviewId: "7", accountId: "42", submittedAt: "2026-01-01T12:00:00Z" },
    ...{ unread: false, trusted: false, listed: false, writes: "no" as const },
  };
  const later = { ...first, reviewId: "8", trusted: true, submittedAt: "2026-01-02T12:00:00Z" };
  const say = (standing: ChangeRequest[]): string =>
    describeChangeRequests({
      ...{ clearTag: "bot:clear-review", fixTag: "bot:fix", startsFixer: false, standing },
    });
  const text = say([first, later]);
  assert.match(text, /^1 account\(s\)/u);
  assert.match(
    text,
    /id 42 requested changes in 2 reviews\. [^`]*`bot:clear-review account:42`\./u,
  );
  // Two accounts whose id the code host does not give may be two people.
  assert.match(say([first, later].map((one) => ({ ...one, accountId: null }))), /^2 account/u);
  // An id that cannot be shown is still one account, and its reviews are named.
  const odd = say([first, later].map((one) => ({ ...one, accountId: "`@x`" })));
  assert.match(odd, /^1 account.*`bot:clear-review 7`, `bot:clear-review 8`/u);
});

test("the notice says when a request blocks only because an access could not be read", () => {
  const request = {
    ...{ reviewId: "7", accountId: "42", submittedAt: "2026-01-01T12:00:00Z" },
    ...{ unread: false, trusted: false, listed: false, writes: "unread" as const },
  };
  const text = describeChangeRequests({
    ...{ clearTag: "bot:clear-review", fixTag: "bot:fix", startsFixer: false, standing: [request] },
  });
  assert.match(text, /id 42, whose role or access Hail could not read, so its request counts,/u);
  assert.doesNotMatch(text, /cannot write/u);
});

test("what people are told about a request that does not block holds ids and commands only", () => {
  const text = describeUncounted({
    ...{ accountId: "42", reviewIds: ["7", "`@x`"], holdTag: "bot:hold" },
  });
  assert.match(text, /that request does NOT block the merge/u);
  assert.match(text, /starts no merge while one is open/u);
  assert.match(text, /account with id 42 .*Review: 7, /u);
  assert.match(text, /comment `bot:hold`/u);
  assert.match(text, /`approval\.change_requests` to `everyone`/u);
  assert.doesNotMatch(text, /@x/u);
});
