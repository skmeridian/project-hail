import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  createCommentSummonedReviewer,
  type CommentSummonedSpec,
} from "../../src/reviewers/commentSummoned.js";
import { ReviewerSpecError } from "../../src/reviewers/shared.js";
import { SummonUnsettledError } from "../../src/reviewers/summonReadback.js";
import type { ExternalVerdict, PrActivity, SummonReceipt } from "../../src/reviewers/types.js";
import { provesAbsent, READ_BACK_GAP_SECONDS } from "../../src/util/readBack.js";
import {
  account,
  activity,
  actor,
  at,
  comment,
  HEAD,
  OLD,
  policy,
  receipt,
  recordingContext,
  review,
  thread,
} from "./helpers.js";

const BOT = "review-helper[bot]";

function spec(overrides: Partial<CommentSummonedSpec> = {}): CommentSummonedSpec {
  return {
    kind: "comment-summoned",
    id: "helper",
    actors: [account(BOT)],
    summon: { comment: "/review-helper review" },
    approved: {
      in: ["comment", "review"],
      match: "no blocking issues",
      commit: "reviewed commit:\\s*`?([0-9a-f]{7,40})`?",
    },
    changes: { unresolvedThreads: true, changesRequestedReviews: true },
    declined: [
      { match: "could not finish", reason: "the reviewer could not finish", retryable: true },
      { match: "not enabled for this repository", reason: "not enabled", retryable: false },
    ],
    pending: { match: "review in progress" },
    policy: policy(),
    ...overrides,
  };
}

const ok = (sha: string): string =>
  `No blocking issues.\r\nReviewed commit: \`${sha.slice(0, 10)}\``;

interface Case {
  readonly name: string;
  readonly spec?: Partial<CommentSummonedSpec>;
  readonly activity: Partial<PrActivity>;
  readonly since?: SummonReceipt | null;
  readonly expect: ExternalVerdict["kind"];
  readonly detail?: (verdict: ExternalVerdict) => void;
}

const cases: Case[] = [
  { name: "no activity is no verdict", activity: {}, expect: "none" },
  {
    name: "an approval naming the head (abbreviated, CRLF) approves with commit binding",
    activity: { comments: [comment(BOT, ok(HEAD), 5)] },
    expect: "approved",
    detail: (v) => {
      assert.equal(v.kind === "approved" && v.binding, "commit");
      assert.equal(v.kind === "approved" && v.at, HEAD);
      assert.match(v.kind === "approved" ? v.evidenceId : "", /^comment:\d+$/u);
    },
  },
  {
    name: "the same words from another account are ignored",
    activity: { comments: [comment("mallory", ok(HEAD), 5)] },
    expect: "none",
  },
  {
    name: "an approval naming another commit is not an approval",
    activity: { comments: [comment(BOT, ok(OLD), 5)] },
    expect: "declined",
    detail: (v) => assert.equal(v.kind === "declined" && v.retryable, true),
  },
  {
    name: "an approval naming no commit is not an approval by default",
    activity: { comments: [comment(BOT, "No blocking issues.", 5)], headPushedAt: at(0) },
    expect: "declined",
  },
  {
    name: "time binding, when configured, accepts an approval after the push",
    spec: { policy: policy({ allowTimeBoundApproval: true }) },
    activity: { comments: [comment(BOT, "No blocking issues.", 5)], headPushedAt: at(0) },
    expect: "approved",
    detail: (v) => assert.equal(v.kind === "approved" && v.binding, "time"),
  },
  {
    name: "time binding refuses an approval at or before the push",
    spec: { policy: policy({ allowTimeBoundApproval: true }) },
    activity: { comments: [comment(BOT, "No blocking issues.", 5)], headPushedAt: at(5) },
    expect: "declined",
  },
  {
    name: "time binding refuses when the push time is unknown",
    spec: { policy: policy({ allowTimeBoundApproval: true }) },
    activity: { comments: [comment(BOT, "No blocking issues.", 5)] },
    expect: "declined",
  },
  {
    name: "time binding never overrides a named, different commit",
    spec: { policy: policy({ allowTimeBoundApproval: true }) },
    activity: { comments: [comment(BOT, ok(OLD), 5)], headPushedAt: at(0) },
    expect: "declined",
  },
  {
    name: "time binding never overrides a different commit that is named after a code block",
    spec: { policy: policy({ allowTimeBoundApproval: true }) },
    activity: {
      comments: [comment(BOT, `No blocking issues.\n\`\`\`\n\`\`\`\n${ok(OLD)}`, 5)],
      headPushedAt: at(0),
    },
    expect: "declined",
  },
  {
    name: "a review's recorded commit binds only when configured",
    activity: {
      reviews: [review(BOT, "approved", 5, { body: "No blocking issues", commit: HEAD })],
    },
    expect: "declined",
  },
  {
    name: "a review's recorded commit binds when configured",
    spec: { approved: { in: ["review"], match: "no blocking issues", commitFromReview: true } },
    activity: {
      reviews: [review(BOT, "approved", 5, { body: "No blocking issues", commit: HEAD })],
    },
    expect: "approved",
  },
  {
    name: "an approval in a source that is not listed does not count",
    spec: {
      approved: { in: ["review"], match: "no blocking issues", commit: "commit: ([0-9a-f]+)" },
    },
    activity: { comments: [comment(BOT, `no blocking issues, commit: ${HEAD}`, 5)] },
    expect: "declined",
  },
  {
    name: "an open thread by the reviewer is changes, even beside an approval",
    activity: {
      comments: [comment(BOT, ok(HEAD), 5)],
      threads: [thread(BOT, "This loop never ends."), thread("alice", "nit")],
    },
    expect: "changes",
    detail: (v) => {
      assert.equal(v.kind === "changes" && v.findings.length, 1);
      assert.deepEqual(v.kind === "changes" && { ...v.findings[0], id: "" }, {
        source: "thread",
        id: "",
        body: "This loop never ends.",
        path: "src/widget.ts",
        line: 12,
      });
    },
  },
  {
    name: "resolved and outdated threads are not findings",
    activity: {
      comments: [comment(BOT, ok(HEAD), 5)],
      threads: [thread(BOT, "fixed", { resolved: true }), thread(BOT, "moved", { outdated: true })],
    },
    expect: "approved",
  },
  {
    name: "a changes-requested review is changes",
    activity: {
      reviews: [review(BOT, "changes_requested", 5, { body: "See comments.", commit: HEAD })],
    },
    expect: "changes",
  },
  {
    name: "a later approval at head supersedes earlier stated findings",
    activity: {
      reviews: [review(BOT, "changes_requested", 5, { body: "See comments." })],
      comments: [comment(BOT, ok(HEAD), 9)],
    },
    expect: "approved",
  },
  {
    name: "findings stated after an approval win",
    activity: {
      comments: [comment(BOT, ok(HEAD), 5)],
      reviews: [review(BOT, "changes_requested", 9, { body: "One more thing." })],
    },
    expect: "changes",
  },
  {
    name: "an approval that says the review still runs is pending",
    activity: { comments: [comment(BOT, `Review in progress.\n${ok(HEAD)}`, 5)] },
    expect: "pending",
  },
  {
    name: "a decline phrase is declined with the host's reason, not the reviewer's text",
    activity: { comments: [comment(BOT, "Sorry, I could not finish. token=abc", 5)] },
    expect: "declined",
    detail: (v) =>
      assert.deepEqual(v, {
        kind: "declined",
        reason: "the reviewer could not finish",
        retryable: true,
      }),
  },
  {
    name: "a permanent decline is not retryable",
    activity: { comments: [comment(BOT, "Not enabled for this repository.", 5)] },
    expect: "declined",
    detail: (v) => assert.equal(v.kind === "declined" && v.retryable, false),
  },
  {
    name: "an approval at head stands despite a later decline",
    activity: { comments: [comment(BOT, ok(HEAD), 5), comment(BOT, "could not finish", 9)] },
    expect: "approved",
  },
  {
    name: "a progress note is pending",
    activity: { comments: [comment(BOT, "Review in progress...", 5)] },
    expect: "pending",
  },
  {
    name: "an edited comment is judged by its edit time",
    activity: { comments: [comment(BOT, ok(HEAD), 1, 8)] },
    since: receipt(4),
    expect: "approved",
  },
  {
    name: "activity at or before the summon is not considered",
    activity: { comments: [comment(BOT, ok(HEAD), 4)] },
    since: receipt(4),
    expect: "none",
  },
  {
    name: "without a receipt, earlier activity is considered",
    activity: { comments: [comment(BOT, ok(HEAD), 4)] },
    since: null,
    expect: "approved",
  },
  {
    name: "an unrecognised answer is a retryable decline by default",
    activity: { comments: [comment(BOT, "Hello there.", 5)] },
    expect: "declined",
    detail: (v) => assert.equal(v.kind === "declined" && v.retryable, true),
  },
  {
    name: "an unrecognised answer can be configured to wait",
    spec: { unrecognised: "pending" },
    activity: { comments: [comment(BOT, "Hello there.", 5)] },
    expect: "pending",
  },
  {
    name: "pending and dismissed reviews are not answers",
    activity: {
      reviews: [
        review(BOT, "pending", 5, { body: ok(HEAD) }),
        review(BOT, "dismissed", 6, { body: ok(HEAD) }),
      ],
    },
    expect: "none",
  },
  {
    name: "activity for another head yields nothing",
    activity: { head: OLD, comments: [comment(BOT, ok(HEAD), 5)] },
    expect: "none",
  },
];

describe("comment-summoned reviewer without an approval wording", () => {
  const { kind, id, actors, summon, changes, declined, pending, policy: rules } = spec();
  const reviewer = createCommentSummonedReviewer({
    ...{ kind, id, actors, summon, changes, declined, policy: rules },
    ...(pending === undefined ? {} : { pending }),
  });
  const verdictOf = (body: string) =>
    reviewer.verdictAt(activity({ comments: [comment(BOT, body, 5)] }), HEAD, null);

  it("never approves, and is not asked again after an answer without findings", () => {
    const verdict = verdictOf(ok(HEAD));
    assert.equal(verdict.kind, "declined");
    assert.equal(verdict.kind === "declined" && verdict.retryable, false);
  });

  it("still raises findings, declines and reports progress", () => {
    const open = activity({ threads: [thread(BOT, "Please check this.")] });
    assert.equal(reviewer.verdictAt(open, HEAD, null).kind, "changes");
    const declined = verdictOf("could not finish");
    assert.equal(declined.kind === "declined" && declined.retryable, true);
    assert.equal(verdictOf("review in progress").kind, "pending");
  });
});

describe("comment-summoned reviewer: verdictAt", () => {
  for (const c of cases) {
    it(c.name, () => {
      const reviewer = createCommentSummonedReviewer(spec(c.spec));
      const verdict = reviewer.verdictAt(activity(c.activity), HEAD, c.since ?? null);
      assert.equal(verdict.kind, c.expect, JSON.stringify(verdict));
      c.detail?.(verdict);
    });
  }
});

describe("comment-summoned reviewer: isSilent", () => {
  const reviewer = createCommentSummonedReviewer(spec());
  const asked = receipt(0);
  const table: [string, Partial<PrActivity>, number, boolean][] = [
    ["nothing yet, inside the window", {}, 19, false],
    ["nothing after the window", {}, 20, true],
    ["a verdict is an answer", { comments: [comment(BOT, ok(HEAD), 5)] }, 500, false],
    ["a decline is an answer", { comments: [comment(BOT, "could not finish", 5)] }, 500, false],
    [
      "a fresh progress note is an answer",
      { comments: [comment(BOT, "review in progress", 15)] },
      30,
      false,
    ],
    [
      "a stale progress note is silence",
      { comments: [comment(BOT, "review in progress", 15)] },
      35,
      true,
    ],
    [
      "other accounts do not break the silence",
      { comments: [comment("alice", "ping", 5)] },
      25,
      true,
    ],
    [
      "an answer from before the summon does not count",
      { comments: [comment(BOT, ok(HEAD), -5)] },
      25,
      true,
    ],
  ];
  for (const [name, parts, minute, expected] of table) {
    it(name, () => {
      assert.equal(reviewer.isSilent(activity(parts), asked, new Date(at(minute))), expected);
    });
  }

  it("a silence window of zero never reports silence", () => {
    const patient = createCommentSummonedReviewer(spec({ policy: policy({ silenceMinutes: 0 }) }));
    assert.equal(patient.isSilent(activity(), asked, new Date(at(100_000))), false);
  });
});

describe("comment-summoned reviewer: summon", () => {
  it("posts the configured text and the summon marker as the configured identity and returns a receipt", async () => {
    const reviewer = createCommentSummonedReviewer(
      spec({ policy: policy({ summonIdentity: "operator" }) }),
    );
    const { context, calls } = recordingContext(2);
    const got = await reviewer.summon(context);
    assert.deepEqual(calls, [
      {
        kind: "comment",
        value: `/review-helper review\n\n<!-- hail: summon reviewer=helper head=${HEAD} attempt=2 -->`,
        as: "operator",
      },
    ]);
    assert.deepEqual(got, { head: HEAD, attempt: 2, at: at(0) });
  });

  it("can request a review instead of, or as well as, commenting", async () => {
    const reviewer = createCommentSummonedReviewer(
      spec({ summon: { requestReview: ["review-helper"] } }),
    );
    const { context, calls } = recordingContext();
    await reviewer.summon(context);
    assert.deepEqual(calls, [{ kind: "request", value: "review-helper" }]);
  });

  it("does nothing for a reviewer that reviews every push by itself", async () => {
    const reviewer = createCommentSummonedReviewer(
      spec({ summon: {}, policy: policy({ autoReviewsOnPush: true }) }),
    );
    const { context, calls } = recordingContext();
    const got = await reviewer.summon(context);
    assert.deepEqual(calls, []);
    assert.equal(got.head, HEAD);
  });
});

describe("comment-summoned reviewer: definition checks", () => {
  const bad: [string, Partial<CommentSummonedSpec>][] = [
    ["no accounts", { actors: [] }],
    ["no way to summon", { summon: {} }],
    ["a blank summon comment", { summon: { comment: "  " } }],
    ["an invalid pattern", { pending: { match: "(" } }],
    [
      "a commit pattern without a capture group",
      { approved: { in: ["comment"], match: "ok", commit: "sha" } },
    ],
    ["no approval source", { approved: { in: [], match: "ok", commit: "(x)" } }],
    [
      "an approval that could never bind to a commit",
      { approved: { in: ["comment"], match: "ok" } },
    ],
    ["a negative summon budget", { policy: policy({ maxSummonsPerHead: -1 }) }],
    ["a blank id", { id: " " }],
  ];
  for (const [name, overrides] of bad) {
    it(`refuses ${name}`, () => {
      assert.throws(() => createCommentSummonedReviewer(spec(overrides)), ReviewerSpecError);
    });
  }

  it("isMine follows the configured accounts", () => {
    const reviewer = createCommentSummonedReviewer(spec());
    assert.equal(reviewer.isMine(actor(BOT)), true);
    assert.equal(reviewer.isMine({ login: "renamed-helper[bot]", id: "9001", isBot: true }), true);
    assert.equal(reviewer.isMine(actor("alice")), false);
  });

  it("a person who takes the bot's name is not the bot reviewer", () => {
    const reviewer = createCommentSummonedReviewer(spec());
    // Same login without the suffix, the suffixed login itself, and no id at all.
    const impostors = [
      { login: "review-helper", id: "777", isBot: false },
      { login: BOT, id: "777", isBot: false },
      { login: BOT },
      // The bot's id, but the forge says it is a person: not the configured kind of account.
      { login: BOT, id: "9001", isBot: false },
      { login: BOT, id: "9001" },
    ];
    for (const impostor of impostors) {
      assert.equal(reviewer.isMine(impostor), false, JSON.stringify(impostor));
      const forged = { ...comment("mallory", ok(HEAD), 5), author: impostor };
      assert.equal(
        reviewer.verdictAt(activity({ comments: [forged] }), HEAD, null).kind,
        "none",
        JSON.stringify(impostor),
      );
    }
  });

  it("does not post a summon again when its marker is already on the pull request", async () => {
    const reviewer = createCommentSummonedReviewer(spec());
    const first = recordingContext(1);
    await reviewer.summon(first.context);
    const posted = first.calls[0]?.value ?? "";
    assert.match(posted, /<!-- hail: summon /u);

    // The post's outcome was never learned; the retry finds the comment on the forge.
    const own = [comment("hail-bot[bot]", posted.replace(/\n/gu, "\r\n"), 1)];
    const retry = recordingContext(1, own);
    assert.deepEqual(await reviewer.summon(retry.context), { head: HEAD, attempt: 1, at: at(0) });
    assert.deepEqual(retry.calls, []);

    // A later attempt, another head and another reviewer are different summons.
    const next = recordingContext(2, own);
    await reviewer.summon(next.context);
    assert.equal(next.calls.length, 1);
    const moved = recordingContext(1, own, { head: OLD });
    await reviewer.summon(moved.context);
    assert.equal(moved.calls.length, 1);
    const other = createCommentSummonedReviewer(spec({ id: "other" }));
    const third = recordingContext(1, own);
    await other.summon(third.context);
    assert.equal(third.calls.length, 1);
  });

  describe("marker-free summon", () => {
    const TEXT = "/review-helper review";
    const free = () =>
      createCommentSummonedReviewer(spec({ summon: { comment: TEXT, marker: "none" } }));

    it("posts exactly the configured text and stores the comment id", async () => {
      const { context, calls, record } = recordingContext(1);
      await free().summon(context);
      assert.deepEqual(calls, [{ kind: "comment", value: TEXT, as: "bot" }]);
      assert.deepEqual(record.state, { state: "posted", commentId: "posted-1" });
      // The start of the post is recorded before it is sent, the id after.
      assert.deepEqual(record.calls, ["read", "begin", "confirm"]);
    });

    it("does not post again once the comment id is stored", async () => {
      const { context, calls, record } = recordingContext(1);
      await free().summon(context);
      await free().summon(context);
      await free().summon(context);
      assert.equal(calls.length, 1);
      assert.deepEqual(record.state, { state: "posted", commentId: "posted-1" });
    });

    it("adopts the comment of a post whose outcome was never learned", async () => {
      // The post reached the forge at minute 0, then storing its id failed.
      const landed = { ...comment("hail-bot[bot]", `${TEXT}\r\n`, 0), id: "c-77" };
      const { context, calls, record } = recordingContext(1, [landed]);
      record.failOn = "confirm";
      await assert.rejects(free().summon(context), /confirm failed/u);
      assert.equal(calls.length, 1);
      assert.equal(record.state?.state, "attempted");

      await free().summon(context);
      assert.equal(calls.length, 1, "the retry must not post a second summon");
      assert.deepEqual(record.state, { state: "posted", commentId: "c-77" });
    });

    it("posts when the interrupted post evidently never arrived", async () => {
      const others = [
        // Same text, but from before this summon started: an earlier attempt's comment.
        { ...comment("hail-bot[bot]", TEXT, -30), id: "old" },
        // Recent, but not the summon text.
        { ...comment("hail-bot[bot]", `${TEXT} now`, 0), id: "other-text" },
      ];
      const { context, calls, record } = recordingContext(2, others);
      record.state = { state: "attempted", since: at(0), taken: [] };
      const later = (seconds: number) =>
        recordingContext(2, others, {
          record,
          now: new Date(context.now.getTime() + seconds * 1000),
        });
      // One read-back that finds nothing proves nothing: the forge's list may lag.
      await assert.rejects(free().summon(context), SummonUnsettledError);
      assert.deepEqual(calls, []);
      assert.deepEqual(record.state, {
        state: "attempted",
        since: at(0),
        taken: [],
        absentSince: at(0),
      });
      // A second read-back too soon after the first is still the same lagging answer.
      const tooSoon = later(READ_BACK_GAP_SECONDS - 1);
      await assert.rejects(free().summon(tooSoon.context), SummonUnsettledError);
      assert.deepEqual(tooSoon.calls, []);
      // In shadow the repost is held back, and the two read-backs still stand afterwards.
      const now = later(READ_BACK_GAP_SECONDS).context.now;
      const shadow = recordingContext(2, others, { record, now, mode: "shadow" });
      await free().summon(shadow.context);
      assert.deepEqual(shadow.calls, []);
      assert.equal(record.state?.state === "attempted" && record.state.absentSince, at(0));
      // Two absent read-backs, spaced by the clock: the post was lost, so post.
      const spaced = later(READ_BACK_GAP_SECONDS);
      await free().summon(spaced.context);
      assert.equal(spaced.calls.length, 1);
      assert.deepEqual(record.state, { state: "posted", commentId: "posted-1" });
    });

    it("adopts a summon that a lagging read-back missed instead of posting a second", async () => {
      const landed = { ...comment("hail-bot[bot]", TEXT, 0), id: "c-88" };
      const visible: (typeof landed)[] = [];
      const listOwnComments = () => Promise.resolve(visible);
      const { context, calls, record } = recordingContext(1, [], { listOwnComments });
      record.state = { state: "attempted", since: at(0), taken: [] };
      await assert.rejects(free().summon(context), SummonUnsettledError);
      // The forge's list catches up before the second read-back.
      visible.push(landed);
      const now = new Date(context.now.getTime() + READ_BACK_GAP_SECONDS * 1000);
      const second = recordingContext(1, [], { listOwnComments, record, now });
      await free().summon(second.context);
      assert.deepEqual(
        [...calls, ...second.calls],
        [],
        "the comment was there all along; nothing is posted again",
      );
      assert.deepEqual(record.state, { state: "posted", commentId: "c-88" });
    });

    it("gives a re-posted summon its own two read-backs, and tells the worker to retry", async () => {
      const { context, calls, record } = recordingContext(1);
      record.state = { state: "attempted", since: at(0), taken: [], absentSince: at(-5) };
      record.failOn = "confirm";
      await assert.rejects(free().summon(context), /confirm failed/u);
      assert.equal(calls.length, 1);
      // The re-post's id was lost too. The old absence must not license a third post at once.
      assert.deepEqual(record.state, { state: "attempted", since: at(0), taken: [] });
      await assert.rejects(free().summon(context), SummonUnsettledError);
      assert.equal(calls.length, 1);
      assert.equal(new SummonUnsettledError().retryClass, "transient");
      assert.equal(provesAbsent("not a time", context.now), false);
    });

    it("never counts a comment recorded for another summon as this one", async () => {
      const first = { ...comment("hail-bot[bot]", TEXT, 0), id: "c-first" };
      const { context, calls, record } = recordingContext(2, [first]);
      record.state = {
        state: "attempted",
        since: at(0),
        taken: ["c-first"],
        absentSince: at(-1),
      };
      await free().summon(context);
      assert.equal(calls.length, 1);
    });

    it("posts nothing when the record or the read-back cannot be read", async () => {
      const unreadable = recordingContext(1);
      unreadable.record.failOn = "read";
      await assert.rejects(free().summon(unreadable.context), /read failed/u);
      assert.deepEqual(unreadable.calls, []);

      const unstarted = recordingContext(1);
      unstarted.record.failOn = "begin";
      await assert.rejects(free().summon(unstarted.context), /begin failed/u);
      assert.deepEqual(unstarted.calls, []);

      const blind = recordingContext(1, [], {
        listOwnComments: () => Promise.reject(new Error("list failed")),
      });
      blind.record.state = { state: "attempted", since: at(0), taken: [] };
      await assert.rejects(free().summon(blind.context), /list failed/u);
      assert.deepEqual(blind.calls, []);
    });

    it("refuses to go on when the host returns no comment id", async () => {
      const { context, record } = recordingContext(1, [], { postedId: () => "" });
      await assert.rejects(free().summon(context), ReviewerSpecError);
      assert.equal(record.state?.state, "attempted");
    });

    it("the default mode still appends the marker and does not touch the record", async () => {
      const { context, calls, record } = recordingContext(1);
      await createCommentSummonedReviewer(spec()).summon(context);
      assert.match(calls[0]?.value ?? "", /<!-- hail: summon /u);
      assert.deepEqual(record.calls, []);
    });
  });

  it("posts nothing when the read-back fails", async () => {
    const reviewer = createCommentSummonedReviewer(spec());
    const { context, calls } = recordingContext(1, [], {
      listOwnComments: () => Promise.reject(new Error("read failed")),
    });
    await assert.rejects(reviewer.summon(context), /read failed/u);
    assert.deepEqual(calls, []);
  });
});
