import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { Comment, EditState } from "../../src/forge/types.js";
import {
  createCommentSummonedReviewer,
  type CommentSummonedSpec,
} from "../../src/reviewers/commentSummoned.js";
import { CHANGED_ANSWER, HIDDEN_ANSWER, UNKNOWN_EDITOR } from "../../src/reviewers/shared.js";
import type { ExternalVerdict, PrActivity } from "../../src/reviewers/types.js";
import { account, activity, actor, at, comment, HEAD, policy, review } from "./helpers.js";

const BOT = "review-helper[bot]";
const SPEC: CommentSummonedSpec = {
  kind: "comment-summoned",
  id: "helper",
  actors: [account(BOT)],
  summon: { comment: "/review-helper review" },
  approved: {
    in: ["comment", "review"],
    match: "^No issues found",
    commit: "^Reviewed commit ([0-9a-f]{7,40})",
    commitFromReview: true,
  },
  changes: { unresolvedThreads: true, changesRequestedReviews: true, match: "^Found \\d+ issue" },
  declined: [{ match: "^Usage limit", reason: "the limit is reached", retryable: true }],
  pending: { match: "^Working on it" },
  policy: policy(),
};
const APPROVAL = `No issues found.\nReviewed commit ${HEAD}`;

const judge = (parts: Partial<PrActivity>): ExternalVerdict =>
  createCommentSummonedReviewer(SPEC).verdictAt(activity(parts), HEAD, null);

/** A comment about whose changes the code host says exactly `state`. */
function said(body: string, minute: number, state: Partial<Comment>): Comment {
  const { id, author, createdAt } = comment(BOT, body, minute);
  return { id, author, body, createdAt, ...state };
}

const MALLORY = actor("mallory");
const states: readonly [string, EditState & { updatedAt?: string }, string | null][] = [
  ["was never changed", { edited: false, lastEditor: null }, null],
  ["was never changed, by its times", { updatedAt: at(5) }, null],
  ["was changed by the reviewer itself", { edited: true, lastEditor: actor(BOT) }, null],
  ["was changed by somebody else", { edited: true, lastEditor: MALLORY }, CHANGED_ANSWER],
  [
    "was changed by an account with the reviewer's login and another id",
    { edited: true, lastEditor: { login: BOT, id: "666", isBot: true } },
    CHANGED_ANSWER,
  ],
  [
    "was changed by an account without an id",
    { edited: true, lastEditor: { login: BOT } },
    CHANGED_ANSWER,
  ],
  ["was changed by an account that is gone", { edited: true, lastEditor: null }, CHANGED_ANSWER],
  ["was changed, and nobody says by whom", { edited: true }, UNKNOWN_EDITOR],
  ["has a later time, and nobody says why", { updatedAt: at(6) }, UNKNOWN_EDITOR],
  ["may have been changed", {}, UNKNOWN_EDITOR],
  ["is hidden", { edited: false, minimized: true }, HIDDEN_ANSWER],
  [
    "is hidden and was changed by the reviewer",
    { edited: true, lastEditor: actor(BOT), minimized: true },
    HIDDEN_ANSWER,
  ],
];

describe("whose words approve", () => {
  for (const [name, state, reason] of states) {
    it(`an approval that ${name} ${reason === null ? "counts" : "does not count"}`, () => {
      const { updatedAt, ...edit } = state;
      const { id, author, body, submittedAt } = review(BOT, "commented", 5, { body: APPROVAL });
      const plain = { id, author, body, submittedAt, state: "commented" as const };
      const answers: Partial<PrActivity>[] = [
        { comments: [said(APPROVAL, 5, state)] },
        // A review has no time of change to go by.
        ...(updatedAt === undefined ? [{ reviews: [{ ...plain, ...edit }] }] : []),
      ];
      for (const parts of answers) {
        const verdict = judge(parts);
        if (reason === null) assert.equal(verdict.kind, "approved");
        else assert.deepEqual(verdict, { kind: "declined", reason, retryable: true });
      }
    });
  }

  it("an own approval counts beside one that was changed", () => {
    const changed = said(APPROVAL, 3, { edited: true, lastEditor: MALLORY, updatedAt: at(9) });
    assert.equal(judge({ comments: [changed, comment(BOT, APPROVAL, 5)] }).kind, "approved");
  });

  it("what stops is read from a changed and from a hidden text too", () => {
    const stops: readonly (readonly [string, ExternalVerdict["kind"]])[] = [
      ["Found 2 issues", "changes"],
      ["Usage limit reached", "declined"],
      ["Working on it", "pending"],
    ];
    const touched: readonly Partial<Comment>[] = [
      { edited: true, lastEditor: MALLORY },
      { edited: false, minimized: true },
      { edited: true },
    ];
    for (const [body, kind] of stops) {
      for (const state of touched) {
        assert.equal(judge({ comments: [said(body, 5, state)] }).kind, kind, body);
        const both = said(`${APPROVAL}\n${body}`, 5, state);
        assert.equal(judge({ comments: [both] }).kind, kind, `${body} in an approval`);
      }
    }
    const later = said("Found 2 issues", 7, { edited: true, lastEditor: MALLORY });
    assert.equal(judge({ comments: [comment(BOT, APPROVAL, 5), later] }).kind, "changes");
  });

  it("an approval does not stand when a later answer was changed by somebody else", () => {
    const lost = (minute: number, state: Partial<Comment>): boolean =>
      judge({ comments: [comment(BOT, APPROVAL, 5), said("All good.", minute, state)] }).kind !==
      "approved";
    const byMallory = { edited: true, lastEditor: MALLORY, updatedAt: at(9) };
    assert.equal(lost(7, byMallory), true, "it may have been a finding");
    assert.equal(lost(3, byMallory), false, "what it had said came before the approval");
    assert.equal(lost(7, { edited: true, lastEditor: actor(BOT) }), false);
    assert.equal(lost(7, { edited: true }), false, "a code host that names nobody");
  });
});
