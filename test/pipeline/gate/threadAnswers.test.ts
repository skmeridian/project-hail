import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { Actor, ReviewThread, ThreadReply } from "../../../src/forge/types.js";
import type { GateInputs } from "../../../src/pipeline/gate/index.js";
import {
  commentAfterAnswer,
  replyName,
  standOf,
} from "../../../src/pipeline/gate/threadAnswers.js";
import { openRemarksOf } from "../../../src/pipeline/handlers/threadRecord.js";
import { readable, unreadable } from "../../../src/pipeline/types.js";
import { createCommentSummonedReviewer } from "../../../src/reviewers/commentSummoned.js";
import type { PrActivity } from "../../../src/reviewers/types.js";
import * as reviewers from "../../reviewers/helpers.js";

const HAIL: Actor = { login: "hail-bot[bot]", id: "9000", isBot: true };
const MONA: Actor = { login: "mona", id: "1" };
const CARL: Actor = { login: "carl", id: "2" };
const EVE: Actor = { login: "eve", id: "3" };
const HELPER = "review-helper[bot]";

const says = (id: string, author: Actor, body = "Hm.", more: Partial<ThreadReply> = {}) =>
  ({ id, author, body, published: true, ...more }) satisfies ThreadReply;
const thread = (
  replies: readonly ThreadReply[],
  resolvedBy?: Actor | null,
  more: Partial<ReviewThread> = {},
): ReviewThread => ({
  ...{ id: "T", resolved: true, path: "src/widget.ts", line: 3, author: HAIL, body: "Rename." },
  ...{ createdAt: null, replies, ...(resolvedBy === undefined ? {} : { resolvedBy }) },
  ...more,
});

type ReplyAuthors = GateInputs["replyAuthors"];
const by = (over: Partial<ReplyAuthors> = {}): ReplyAuthors => ({
  ...{ botId: "9000", trustedIds: ["1", "2"] },
  settledReplies: [{ thread: "T", reply: "a1", at: "measured" }],
  ...over,
});
const answer = says("a1", HAIL, "Declined. Spec: keep it");
const stand = (of: ReviewThread, over: Partial<ReplyAuthors> = {}, reviewed = false): string =>
  standOf(of, by(over), reviewed);

describe("Hail's own answer in a thread", () => {
  it("is the very reply on record, whatever another one of Hail's says", () => {
    assert.equal(stand(thread([answer])), "answered");
    assert.equal(stand(thread([says("a1", HAIL, "Changed by somebody.")])), "answered");
    assert.equal(stand(thread([says("a2", HAIL, answer.body)])), "unanswered");
    assert.equal(stand(thread([says("a1", EVE, answer.body)])), "unanswered", "not Hail's");
    assert.equal(stand(thread([answer], undefined, { id: "U" })), "unanswered", "another thread");
  });

  it("counts at a later head only when that head contains it and is reviewed", () => {
    const later = { settledReplies: [{ thread: "T", reply: "a1", at: "contained" as const }] };
    assert.equal(stand(thread([answer]), later, true), "answered");
    assert.equal(stand(thread([answer]), later, false), "unanswered");
  });
});

describe("a trusted person's comment after Hail's answer", () => {
  for (const words of ["No, this is wrong.", "Thanks!"]) {
    it(`waits for a trusted person to resolve the thread, whatever it says: ${words}`, () => {
      const replies = [answer, says("c1", MONA, words)];
      assert.equal(stand(thread(replies, HAIL)), "objected");
      assert.equal(stand(thread(replies, null)), "objected", "the code host names nobody");
      assert.equal(stand(thread(replies, EVE)), "objected", "an untrusted person resolved it");
      assert.equal(stand(thread(replies, undefined, { resolved: false })), "objected");
      assert.equal(stand(thread(replies, MONA)), "answered");
      assert.equal(stand(thread(replies, CARL)), "answered", "another trusted person");
      assert.equal(commentAfterAnswer(thread(replies, HAIL), by(), false)?.id, "c1");
    });
  }

  it("is the decision where the code host does not say who resolved the thread", () => {
    assert.equal(stand(thread([answer, says("c1", MONA)])), "answered");
    const changed = says("c1", MONA, "Fine.", { edited: true, lastEditor: EVE });
    assert.equal(stand(thread([answer, changed])), "answered", "Hail's answer was there before");
  });

  it("stops also when somebody else changed or hid it", () => {
    const changed = says("c1", MONA, "Fine.", { edited: true, lastEditor: EVE, minimized: true });
    assert.equal(stand(thread([answer, changed], HAIL)), "objected");
  });

  it("is over when Hail answers again, and never began before Hail's answer", () => {
    const second = { settledReplies: [{ thread: "T", reply: "a2", at: "measured" as const }] };
    const again = says("a2", HAIL, "Declined. Spec: keep it");
    assert.equal(stand(thread([answer, says("c1", MONA), again], HAIL), second), "answered");
    assert.equal(stand(thread([says("c1", MONA), answer], HAIL)), "answered");
    // Without an answer of Hail's, a trusted person's reply is that person's answer.
    assert.equal(stand(thread([says("c1", MONA)], HAIL), { settledReplies: [] }), "answered");
  });
});

describe("a comment after Hail's answer by another person whose word counts", () => {
  const counts = { objections: ["c1"] };
  const replies = [answer, says("c1", EVE, "No, this is wrong.")];

  it("waits for a trusted person to resolve the thread", () => {
    assert.equal(stand(thread(replies, HAIL), counts), "objected");
    assert.equal(stand(thread(replies, undefined, { resolved: false }), counts), "objected");
    assert.equal(stand(thread(replies, EVE), counts), "objected", "it settles nothing by itself");
    assert.equal(stand(thread(replies, MONA), counts), "answered");
  });

  it("waits for a trusted person's word where the code host does not say who resolved it", () => {
    assert.equal(stand(thread(replies), counts), "objected");
    assert.equal(stand(thread([...replies, says("c2", MONA)]), counts), "answered");
  });

  it("holds the thread also when the code host gave the comment no id", () => {
    const nameless = { author: EVE, body: "No, this is wrong.", published: true };
    const of = thread([answer, nameless], HAIL);
    assert.equal(stand(of, { objections: [replyName(of, nameless)] }), "objected");
    assert.equal(stand(of, { objections: ["", "c1"] }), "answered");
  });

  it("answers no thread", () => {
    const none = { ...counts, settledReplies: [] };
    assert.equal(stand(thread([says("c1", EVE)], HAIL), none), "unanswered");
  });
});

describe("a comment of anybody else after Hail's answer", () => {
  it("changes nothing when it is a stranger's", () => {
    const more = [says("c1", EVE), says("c2", { login: "mona" }), says("c3", HAIL, "Done.")];
    assert.equal(stand(thread([answer, ...more], HAIL)), "answered");
  });

  it("ends the answer when it is a reviewer's without a passing verdict, until a person replies", () => {
    const remark = says("c1", reviewers.actor(HELPER));
    const open = { openRemarks: ["c1"] };
    assert.equal(stand(thread([answer, remark], HAIL), open), "unanswered");
    assert.equal(stand(thread([answer, remark], HAIL)), "answered", "its verdict passed");
    assert.equal(stand(thread([remark, answer], HAIL), open), "answered", "Hail answered it");
    assert.equal(stand(thread([answer, remark, says("c2", MONA)], MONA), open), "answered");
  });
});

describe("the remarks of a reviewer that no passing verdict followed", () => {
  const helper = createCommentSummonedReviewer({
    ...{ kind: "comment-summoned", id: "helper", actors: [reviewers.account(HELPER)] },
    summon: { comment: "/review-helper review" },
    approved: { in: ["comment", "review"], match: "all clear", commit: "commit ([0-9a-f]{7,40})" },
    changes: { unresolvedThreads: true, changesRequestedReviews: true },
    ...{ declined: [], policy: reviewers.policy() },
  });
  const setup = {
    chain: { mode: "all" as const, reviewers: ["helper"] },
    reviewers: { get: (id: string) => (id === "helper" ? helper : undefined), ids: () => [] },
    waitMs: 0,
  };
  const remark = says("c1", reviewers.actor(HELPER), "Thanks.", { createdAt: reviewers.at(10) });
  const open = (activity: Partial<PrActivity>, of: ThreadReply = remark): readonly string[] =>
    openRemarksOf([thread([of])], setup, readable(reviewers.activity(activity)));
  const clear = (minute: number, commit = reviewers.HEAD) =>
    reviewers.comment(HELPER, `All clear at commit ${commit}`, minute);

  it("counts the verdict in the form of a plain comment as in that of a review", () => {
    assert.deepEqual(open({}), ["c1"]);
    assert.deepEqual(open({ comments: [clear(11)] }), []);
    const commit = reviewers.HEAD;
    const review = reviewers.review(HELPER, "commented", 11, { body: clear(11).body, commit });
    assert.deepEqual(open({ reviews: [review] }), []);
  });

  it("takes no verdict from before the remark, for another commit or of another account", () => {
    assert.deepEqual(open({ comments: [clear(9)] }), ["c1"]);
    assert.deepEqual(open({ comments: [clear(11, reviewers.OLD)] }), ["c1"]);
    const other = reviewers.comment("bob", clear(11).body, 11);
    assert.deepEqual(open({ comments: [other] }), ["c1"]);
  });

  it("fails closed without a time or without activity, and leaves other people's replies out", () => {
    const timeless = says("c1", reviewers.actor(HELPER), "Thanks.");
    assert.deepEqual(open({ comments: [clear(11)] }, timeless), ["c1"]);
    assert.deepEqual(openRemarksOf([thread([remark])], setup, unreadable()), ["c1"]);
    assert.deepEqual(open({}, says("c9", EVE)), []);
    assert.deepEqual(openRemarksOf([thread([remark])], null, unreadable()), []);
  });
});
