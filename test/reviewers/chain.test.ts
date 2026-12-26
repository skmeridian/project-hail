import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { evaluateChain, isLate, type MemberState } from "../../src/reviewers/chain.js";
import { canSummonAgain, decideSummon, summonsUsed } from "../../src/reviewers/summonBudget.js";
import type { ExternalVerdict, ReviewerChain } from "../../src/reviewers/types.js";
import { HEAD, OLD, policy, receipt } from "./helpers.js";

const approved: ExternalVerdict = {
  kind: "approved",
  at: HEAD,
  evidenceId: "comment:1",
  binding: "commit",
};
const stale: ExternalVerdict = {
  kind: "approved",
  at: OLD,
  evidenceId: "comment:2",
  binding: "commit",
};
const changes: ExternalVerdict = {
  kind: "changes",
  at: HEAD,
  findings: [{ source: "thread", id: "t1", body: "off by one" }],
};
const retry: ExternalVerdict = { kind: "declined", reason: "busy", retryable: true };
const never: ExternalVerdict = { kind: "declined", reason: "not enabled", retryable: false };
const pending: ExternalVerdict = { kind: "pending" };
const unavailable: ExternalVerdict = { kind: "unavailable", reason: "no independent runner" };
const none: ExternalVerdict = { kind: "none" };

function member(
  id: string,
  verdict: ExternalVerdict,
  extra: Partial<MemberState> = {},
): MemberState {
  return { id, verdict, silent: false, canSummonAgain: true, ...extra };
}

const all: ReviewerChain = { mode: "all", reviewers: ["a", "b", "c"] };
const any: ReviewerChain = { mode: "any", reviewers: ["a", "b", "c"] };
const two: ReviewerChain = { mode: "quorum", quorum: 2, reviewers: ["a", "b", "c"] };

describe("isLate", () => {
  const silent = member("a", none, { silent: true });
  const table: [string, ReviewerChain, MemberState[], boolean][] = [
    ["nobody was asked yet", any, [member("a", none)], false],
    ["one says that it is at work", all, ["a", "b", "c"].map((id) => member(id, pending)), false],
    ["past the silence limit, though it can be asked again", any, [silent], true],
    ["no quota now, though it can be asked again", any, [member("a", retry)], true],
    ["another one can still answer in time", any, [silent, member("b", none)], false],
    ["one of all is past its time", all, [silent, member("b", approved), member("c", none)], true],
    [
      "an approval of the commit counts",
      two,
      [silent, member("b", approved), member("c", none)],
      false,
    ],
    ["one of an older commit is no answer yet", any, [member("a", stale, { silent: true })], true],
  ];
  for (const [name, chain, members, late] of table) {
    it(name, () => {
      assert.equal(isLate(chain, members, HEAD), late);
    });
  }
});

describe("evaluateChain", () => {
  it("names each reviewer that is out, with the reason", () => {
    const silent = member("c", none, { silent: true, canSummonAgain: false });
    assert.deepEqual(
      evaluateChain(all, [member("a", never), member("b", unavailable), silent], HEAD),
      {
        kind: "stalled",
        reason:
          "3 approval(s) needed, 0 given, and none can be expected from: a (not enabled), b (no independent runner), c (no answer in time)",
      },
    );
  });

  const table: [string, ReviewerChain, MemberState[], string, (string | undefined)?][] = [
    [
      "all: every approval",
      all,
      [member("a", approved), member("b", approved), member("c", approved)],
      "approved",
    ],
    [
      "all: one still working",
      all,
      [member("a", approved), member("b", pending), member("c", approved)],
      "waiting",
    ],
    [
      "all: one out for good",
      all,
      [member("a", approved), member("b", never), member("c", approved)],
      "stalled",
    ],
    [
      "all: an unavailable reviewer stalls the chain and is never counted as approving",
      all,
      [member("a", approved), member("b", unavailable), member("c", approved)],
      "stalled",
    ],
    [
      "any: an unavailable reviewer alone cannot approve",
      { mode: "any", reviewers: ["a"] },
      [member("a", unavailable)],
      "stalled",
    ],
    [
      "any: one approval is enough",
      any,
      [member("a", none), member("b", approved), member("c", never)],
      "approved",
    ],
    [
      "any: nobody yet",
      any,
      [member("a", none), member("b", pending), member("c", retry)],
      "waiting",
    ],
    [
      "any: everybody out",
      any,
      [member("a", never), member("b", never), member("c", never)],
      "stalled",
    ],
    [
      "quorum: met",
      two,
      [member("a", approved), member("b", none), member("c", approved)],
      "approved",
    ],
    [
      "quorum: still reachable",
      two,
      [member("a", approved), member("b", none), member("c", never)],
      "waiting",
    ],
    [
      "quorum: out of reach",
      two,
      [member("a", approved), member("b", never), member("c", never)],
      "stalled",
    ],
    [
      "changes blocks all",
      all,
      [member("a", approved), member("b", approved), member("c", changes)],
      "changes",
    ],
    [
      "changes blocks any",
      any,
      [member("a", approved), member("b", changes), member("c", none)],
      "changes",
    ],
    [
      "changes blocks a met quorum",
      two,
      [member("a", approved), member("b", approved), member("c", changes)],
      "changes",
    ],
    [
      "an approval of another commit does not count",
      any,
      [member("a", stale), member("b", none), member("c", none)],
      "waiting",
    ],
    [
      "a retryable decline with summons left is waited for",
      all,
      [member("a", approved), member("b", retry), member("c", approved)],
      "waiting",
    ],
    [
      "a retryable decline with no summons left is out",
      all,
      [member("a", approved), member("b", retry, { canSummonAgain: false }), member("c", approved)],
      "stalled",
    ],
    [
      "silence with no summons left is out",
      all,
      [
        member("a", approved),
        member("b", none, { silent: true, canSummonAgain: false }),
        member("c", approved),
      ],
      "stalled",
    ],
    [
      "no answer yet with no summons left is still waited for",
      all,
      [member("a", approved), member("b", none, { canSummonAgain: false }), member("c", approved)],
      "waiting",
    ],
    [
      "a member without state stalls",
      all,
      [member("a", approved), member("b", approved)],
      "stalled",
    ],
    ["an empty chain never approves", { mode: "all", reviewers: [] }, [], "stalled"],
    [
      "a duplicate member stalls",
      { mode: "any", reviewers: ["a", "a"] },
      [member("a", approved)],
      "stalled",
    ],
    [
      "a quorum of zero stalls",
      { mode: "quorum", quorum: 0, reviewers: ["a"] },
      [member("a", approved)],
      "stalled",
    ],
    [
      "a quorum above the size stalls",
      { mode: "quorum", quorum: 2, reviewers: ["a"] },
      [member("a", approved)],
      "stalled",
    ],
    [
      "a fractional quorum stalls",
      { mode: "quorum", quorum: 1.5, reviewers: ["a", "b"] },
      [member("a", approved), member("b", approved)],
      "stalled",
    ],
  ];
  for (const [name, chain, members, expected] of table) {
    it(name, () => {
      const verdict = evaluateChain(chain, members, HEAD);
      assert.equal(verdict.kind, expected, JSON.stringify(verdict));
    });
  }

  it("reports who approved, who is awaited and every finding", () => {
    assert.deepEqual(
      evaluateChain(two, [member("a", approved), member("b", none), member("c", approved)], HEAD),
      {
        kind: "approved",
        at: HEAD,
        by: ["a", "c"],
      },
    );
    assert.deepEqual(
      evaluateChain(all, [member("a", approved), member("b", none), member("c", pending)], HEAD),
      {
        kind: "waiting",
        on: ["b", "c"],
      },
    );
    const both = evaluateChain(
      all,
      [member("a", changes), member("b", changes), member("c", none)],
      HEAD,
    );
    assert.equal(both.kind === "changes" && both.findings.length, 2);
    const stalled = evaluateChain(
      all,
      [member("a", never), member("b", none), member("c", none)],
      HEAD,
    );
    assert.match(stalled.kind === "stalled" ? stalled.reason : "", /from: a \(not enabled\)$/u);
  });
});

describe("decideSummon", () => {
  const p = policy({ maxSummonsPerHead: 2 });
  const state = (
    verdict: ExternalVerdict,
    receipts = [receipt(0)],
    silent = false,
    pol = p,
  ): Parameters<typeof decideSummon>[0] => ({ policy: pol, head: HEAD, receipts, verdict, silent });

  it("asks once when never asked about this head", () => {
    assert.deepEqual(decideSummon(state(none, [])), { action: "summon", attempt: 1 });
    assert.deepEqual(decideSummon(state(none, [receipt(0, 2, OLD)])), {
      action: "summon",
      attempt: 1,
    });
  });

  it("never asks over a standing verdict", () => {
    assert.deepEqual(decideSummon(state(approved, [])), { action: "settled" });
    assert.deepEqual(decideSummon(state(changes)), { action: "settled" });
  });

  it("waits while an answer may still come", () => {
    assert.deepEqual(decideSummon(state(none)), { action: "wait" });
    assert.deepEqual(decideSummon(state(pending)), { action: "wait" });
  });

  it("asks again after a retryable decline or silence, within the budget", () => {
    assert.deepEqual(decideSummon(state(retry)), { action: "summon", attempt: 2 });
    assert.deepEqual(decideSummon(state(none, [receipt(0)], true)), {
      action: "summon",
      attempt: 2,
    });
    assert.deepEqual(decideSummon(state(pending, [receipt(0)], true)), {
      action: "summon",
      attempt: 2,
    });
  });

  it("stops when the budget for this head is spent", () => {
    const spent = [receipt(0, 1), receipt(30, 2)];
    assert.equal(decideSummon(state(retry, spent)).action, "exhausted");
    assert.equal(decideSummon(state(none, spent, true)).action, "exhausted");
    assert.deepEqual(decideSummon(state(none, spent)), { action: "wait" });
  });

  it("stops at once when the review is unavailable, whatever the budget", () => {
    assert.deepEqual(decideSummon(state(unavailable)), {
      action: "exhausted",
      reason: "no independent runner",
    });
  });

  it("stops at once on a permanent decline", () => {
    assert.deepEqual(decideSummon(state(never)), { action: "exhausted", reason: "not enabled" });
  });

  it("never summons a reviewer that reviews every push by itself", () => {
    const auto = policy({ autoReviewsOnPush: true });
    assert.deepEqual(decideSummon(state(none, [], false, auto)), { action: "wait" });
    assert.equal(decideSummon(state(none, [], true, auto)).action, "exhausted");
    assert.equal(decideSummon(state(retry, [], false, auto)).action, "exhausted");
  });

  it("a budget of zero forbids summoning", () => {
    assert.equal(
      decideSummon(state(none, [], false, policy({ maxSummonsPerHead: 0 }))).action,
      "exhausted",
    );
  });

  it("counts attempts per head", () => {
    const receipts = [receipt(0, 1), receipt(5, 2), receipt(9, 4, OLD)];
    assert.equal(summonsUsed(receipts, HEAD), 2);
    assert.equal(canSummonAgain(p, receipts, HEAD), false);
    assert.equal(canSummonAgain(p, [receipt(0)], HEAD), true);
    assert.equal(canSummonAgain(policy({ autoReviewsOnPush: true }), [], HEAD), false);
  });
});
