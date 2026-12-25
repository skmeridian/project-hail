import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { isSelfCaused } from "../../../src/core/selfEvents.js";
import { commandEffectKey, deliveryOf, jobOf } from "../../../src/forge/types.js";
import type { Actor, Comment, NormalisedEvent } from "../../../src/forge/types.js";
import type { PullRequest, Review, ReviewThread } from "../../../src/forge/types.js";
import { diffRepo, needsActivity, parseRepoCursor } from "../../../src/pipeline/poll/index.js";
import type { RepoCursor, RepoObservation } from "../../../src/pipeline/poll/index.js";
import { DEFAULT_FORGE, SHA_A, SHA_B, at, comment, observe, pull, review } from "./support.js";
import { seen, stored, unread } from "./support.js";

const diff = (cursor: RepoCursor | null, observation: RepoObservation) =>
  diffRepo(cursor, observation, DEFAULT_FORGE);
const keys = (cursor: RepoCursor | null, observation: RepoObservation) =>
  diff(cursor, observation).events.map((event) => event.dedupeKey);

/** The cursor after a first pass that saw pull request 7 at minute 0. */
const base = (): RepoCursor => stored(diff(null, observe([seen(pull(7))], 20)).cursor);

describe("diffRepo: first pass", () => {
  it("announces open pull requests once and replays no existing activity", () => {
    const first = diff(
      null,
      observe([
        seen(pull(7), { comments: [comment("c1", at(0))] }),
        seen(pull(8, { state: "closed" })),
      ]),
    );
    assert.deepEqual(
      first.events.map((event) => [event.kind, event.dedupeKey, event.deliveryId]),
      [
        [
          "pr.opened",
          "octo-org/widgets#7:pr.opened",
          `poll:octo-org/widgets#7:pr.opened:${encodeURIComponent(at(0))}`,
        ],
      ],
    );
    // Seen up to the clock margin before the pass (minute 30).
    assert.deepEqual(first.cursor.prs["7"]?.comments, {
      at: "2026-03-01T10:25:00.000Z",
      recent: {},
    });
    assert.equal(first.cursor.prs["8"]?.state, "closed");
  });

  it("can stay silent, and starts listing from before the pass began", () => {
    const observation = observe([seen(pull(7, { updatedAt: at(29) }))], 30);
    const quiet = diffRepo(null, observation, DEFAULT_FORGE, { emitOnFirstSight: false });
    assert.deepEqual(quiet.events, []);
    // Five minutes of clock margin before the observation, not the newest update.
    assert.equal(quiet.cursor.since, "2026-03-01T10:25:00.000Z");
    assert.equal(quiet.cursor.baselineAt, null);
    assert.equal(diff(null, observe([], 30)).cursor.since, "2026-03-01T10:25:00.000Z");
  });
});

describe("diffRepo: changes to a pull request", () => {
  it("emits nothing when nothing changed, and is repeatable", () => {
    const cursor = base();
    const again = diff(cursor, observe([unread(pull(7))]));
    assert.deepEqual(again.events, []);
    assert.deepEqual(stored(again.cursor), cursor);
  });

  it("turns a moved head into a state-shaped pr.synchronize pinned to the commit", () => {
    const moved = observe([seen(pull(7, { headSha: SHA_B, updatedAt: at(21) }))]);
    const [event, ...rest] = diff(base(), moved).events;
    assert.deepEqual(rest, []);
    assert.equal(event?.kind, "pr.synchronize");
    assert.equal(event?.dedupeKey, "octo-org/widgets#7:pr.synchronize");
    assert.equal(
      event?.deliveryId,
      `poll:octo-org/widgets#7:pr.synchronize:${encodeURIComponent(`${SHA_B}:${at(21)}`)}`,
    );
    assert.equal(event?.threadKey, "octo-org/widgets#7");
    assert.equal(event?.concurrencyKey, "octo-org/widgets#7");
    assert.deepEqual(event?.payload, {
      pr: 7,
      headSha: SHA_B,
      headBranch: "feature/widget",
      baseBranch: "main",
    });
    // The same observation made again (another host, a retry) has the same delivery id.
    assert.equal(diff(base(), moved).events[0]?.deliveryId, event?.deliveryId);
  });

  it("reports changes although the update time stands still, each under its own delivery id", () => {
    // A forge without an "updated" time reports the creation time for ever.
    const poll = (cursor: RepoCursor, patch: Partial<PullRequest>) =>
      diff(cursor, observe([unread(pull(7, patch))]));
    const ids: string[] = [];
    let cursor = base();
    for (const headSha of [SHA_B, SHA_A, SHA_B]) {
      const moved = poll(cursor, { headSha });
      assert.deepEqual(
        moved.events.map((event) => [event.kind, event.payload.headSha]),
        [["pr.synchronize", headSha]],
      );
      // A replay from the same cursor is the same delivery; the same observation again is nothing new.
      assert.equal(poll(cursor, { headSha }).events[0]?.deliveryId, moved.events[0]?.deliveryId);
      ids.push(moved.events[0]?.deliveryId ?? "");
      cursor = stored(moved.cursor);
      assert.deepEqual(poll(cursor, { headSha }).events, []);
    }
    assert.equal(new Set(ids).size, 3);
    assert.deepEqual(parseRepoCursor(cursor), cursor);
  });

  it("counts the activity of a pull request an earlier poll missed", () => {
    const quiet = stored(diff(base(), observe([seen(pull(8, { updatedAt: at(40) }))], 41)).cursor);
    // Pull request 9 was opened and commented on before minute 40, but the listing skipped it.
    const late = seen(pull(9, { updatedAt: at(39) }), { comments: [comment("c9", at(39))] });
    assert.deepEqual(keys(quiet, observe([late], 42)), [
      "octo-org/widgets#9:pr.opened",
      "octo-org/widgets#9:comment:c9",
    ]);
  });

  it("names who added a label only when the forge says, and gives that change its own job", () => {
    const labels = ["bot", "size/small"];
    const observed = {
      ...seen(pull(7, { labels, updatedAt: at(21) })),
      labelActors: { "size/small": { login: "hail-bot", id: "4100" } },
    };
    const { events } = diff(base(), observe([observed], 21));
    assert.deepEqual(
      events.map(({ kind, payload }) => [kind, payload.label, payload.author, payload.authorId]),
      [
        ["pr.labeled", "bot", undefined, undefined],
        ["pr.labeled", "size/small", "hail-bot", "4100"],
      ],
    );
    // The bot's own label is dropped later, so it must not replace the other job in the queue.
    assert.notEqual(events[0]?.dedupeKey, events[1]?.dedupeKey);
  });

  it("reports label, text and draft changes", () => {
    const cursor = stored(
      diff(base(), observe([seen(pull(7, { labels: ["bot", "old"], updatedAt: at(21) }))])).cursor,
    );
    const labelled = diff(base(), observe([seen(pull(7, { labels: ["bot"], updatedAt: at(21) }))]));
    assert.deepEqual(
      labelled.events.map((event) => [event.kind, event.payload.label]),
      [["pr.labeled", "bot"]],
    );
    const next = pull(7, { labels: ["bot", "new"], title: "Add two widgets", updatedAt: at(22) });
    assert.deepEqual(keys(cursor, observe([seen(next)])), [
      "octo-org/widgets#7:pr.edited",
      "octo-org/widgets#7:pr.labeled",
      "octo-org/widgets#7:pr.unlabeled",
    ]);
    assert.deepEqual(keys(base(), observe([seen(pull(7, { draft: true, updatedAt: at(21) }))])), [
      "octo-org/widgets#7:pr.edited",
    ]);
  });

  it("reports closing, merging and reopening", () => {
    const merged = diff(base(), observe([seen(pull(7, { state: "merged", updatedAt: at(21) }))]));
    assert.deepEqual(
      merged.events.map((event) => [event.kind, event.payload.merged]),
      [["pr.closed", true]],
    );
    const reopened = pull(7, { headSha: SHA_B, updatedAt: at(22) });
    assert.deepEqual(keys(stored(merged.cursor), observe([seen(reopened)])), [
      "octo-org/widgets#7:pr.reopened",
      "octo-org/widgets#7:pr.synchronize",
    ]);
  });

  it("announces a pull request opened after the first pass, with its new activity", () => {
    const opened = pull(9, { updatedAt: at(40) });
    assert.equal(needsActivity(base(), opened), true);
    assert.deepEqual(
      keys(base(), observe([seen(opened, { comments: [comment("c5", at(40))] })], 41)),
      ["octo-org/widgets#9:pr.opened", "octo-org/widgets#9:comment:c5"],
    );
  });
});

describe("diffRepo: comments and reviews", () => {
  it("emits each comment once, keyed by its id, including same-second neighbours", () => {
    const one = diff(
      base(),
      observe([seen(pull(7, { updatedAt: at(21) }), { comments: [comment("c1", at(21))] })]),
    );
    assert.deepEqual(
      one.events.map((event) => [event.kind, event.action, event.dedupeKey, event.payload]),
      [
        [
          "comment",
          "created",
          "octo-org/widgets#7:comment:c1",
          { pr: 7, commentId: "c1", editVersion: at(21), author: "bob", body: "bot:review" },
        ],
      ],
    );
    const both = [comment("c1", at(21)), comment("c2", at(21))];
    const two = diff(
      stored(one.cursor),
      observe([seen(pull(7, { updatedAt: at(22) }), { comments: both })]),
    );
    assert.deepEqual(
      two.events.map((event) => event.dedupeKey),
      ["octo-org/widgets#7:comment:c2"],
    );
    assert.deepEqual(two.cursor.prs["7"]?.comments, {
      at: "2026-03-01T10:16:00.000Z",
      recent: { c1: at(21), c2: at(21) },
    });
  });

  it("reports a comment that becomes visible late, with an earlier time, once", () => {
    const poll = (cursor: RepoCursor, minute: number, comments: Comment[]) =>
      diff(cursor, observe([seen(pull(7, { updatedAt: at(minute) }), { comments })], minute));
    const later = comment("c2", at(25));
    const first = poll(base(), 25, [later]);
    // Written at minute 22, listed only after the newer one was read.
    const second = poll(stored(first.cursor), 26, [comment("c1", at(22)), later]);
    const third = poll(stored(second.cursor), 27, [comment("c1", at(22)), later]);
    assert.deepEqual(
      [first, second, third].map((result) => result.events.map((event) => event.payload.commentId)),
      [["c2"], ["c1"], []],
    );
  });

  it("does not drop a comment stamped exactly at the time a mark starts", () => {
    const start = base().prs["7"]?.comments.at ?? "";
    assert.equal(start, "2026-03-01T10:15:00.000Z");
    const comments = [comment("c0", at(14, 59)), comment("c1", start)];
    assert.deepEqual(
      keys(base(), observe([seen(pull(7, { updatedAt: at(21) }), { comments })], 21)),
      ["octo-org/widgets#7:comment:c1"],
    );
  });

  it("keeps the mark behind the host clock when an item claims a future time", () => {
    const comments = [comment("c1", "2031-01-01T00:00:00Z")];
    const result = diff(base(), observe([seen(pull(7, { updatedAt: at(21) }), { comments })], 21));
    assert.equal(result.cursor.prs["7"]?.comments.at, "2026-03-01T10:16:00.000Z");
  });

  it("reports new inline thread entries once, and their account only when it is certain", () => {
    const bot = { login: "hail-bot", id: "4100" };
    const eve = { login: "eve", id: "55" };
    const reply = (author: Actor | null, body: string, published = true) => ({
      author,
      body,
      published,
    });
    const thread = (...replies: ReviewThread["replies"]): ReviewThread => ({
      id: "t1",
      resolved: false,
      path: "src/widget.ts",
      line: 3,
      author: bot,
      body: "This leaks.",
      createdAt: at(10),
      replies,
    });
    let cursor = base();
    let minute = 21;
    const poll = (...threads: ReviewThread[]) => {
      minute += 1;
      const result = diff(
        cursor,
        observe([seen(pull(7, { updatedAt: at(minute) }), { threads })], minute),
      );
      cursor = stored(result.cursor);
      assert.deepEqual(parseRepoCursor(cursor), cursor);
      return result.events.map((event) => [event.kind, event.action, event.payload.authorId]);
    };
    assert.deepEqual(poll(thread()), [["review", "thread", "4100"]]);
    assert.deepEqual(poll({ ...thread(), resolved: true }), []);
    assert.deepEqual(poll(thread(reply(eve, "draft", false))), []);
    assert.deepEqual(poll(thread(reply(eve, "It does not."))), [["review", "thread", "55"]]);
    const both = [reply(eve, "It does not."), reply(eve, "See line 9."), reply(bot, "Fixed.")];
    assert.deepEqual(poll(thread(...both)), [["review", "thread", undefined]], "two accounts");
    const edited = [reply(eve, "It does."), ...both.slice(1)];
    assert.deepEqual(
      poll(thread(...edited)),
      [["review", "thread", undefined]],
      "who edited is unknown",
    );
    assert.deepEqual(poll(thread(...edited)), []);
  });

  it("carries the version of a comment and of a review, as the webhook does", () => {
    const opened = pull(9, { updatedAt: at(45) });
    const result = diff(
      base(),
      observe(
        [
          seen(opened, {
            comments: [comment("c5", at(40)), comment("c6", at(41), { updatedAt: at(45) })],
            reviews: [review("r5", at(42))],
          }),
        ],
        46,
      ),
    );
    const versions = result.events
      .filter((event) => event.kind === "comment" || event.kind === "review")
      .map((event) => [
        event.kind,
        event.action,
        event.payload.editVersion?.replace(/:[0-9a-f]{16}$/u, ":<digest>"),
      ]);
    assert.deepEqual(versions, [
      ["comment", "created", at(40)],
      ["comment", "edited", at(45)],
      // State, time and text: a later dismissal or edit of the same review is another version.
      ["review", "submitted", "changes_requested:2026-03-01T10:42:00.000Z:<digest>"],
    ]);
  });

  it("carries the author's stable account id on comments, reviews and the opening", () => {
    const bot = { login: "hail-bot", id: "4100" };
    const opened = pull(9, { updatedAt: at(40), author: { login: "alice", id: "77" } });
    const result = diff(
      base(),
      observe(
        [
          seen(opened, {
            comments: [comment("c5", at(40), { author: bot })],
            reviews: [review("r5", at(40), { author: bot })],
          }),
        ],
        41,
      ),
    );
    assert.deepEqual(
      result.events.map((event) => [event.kind, event.payload.author, event.payload.authorId]),
      [
        ["pr.opened", "alice", "77"],
        ["comment", "hail-bot", "4100"],
        ["review", "hail-bot", "4100"],
      ],
    );
    // So the bot's own polled comment is dropped by account id, however its login is spelt.
    const own = result.events.filter((event) =>
      isSelfCaused(jobOf(event), { accountIds: ["4100"] }),
    );
    assert.deepEqual(
      own.map((event) => event.kind),
      ["comment", "review"],
    );
  });

  it("gives a polled comment the command key a webhook for the same comment gets", () => {
    const polled = diff(
      base(),
      observe([seen(pull(7, { updatedAt: at(21) }), { comments: [comment("c1", at(21))] })]),
    ).events[0];
    assert.ok(polled !== undefined);
    // The same comment as a webhook adapter reports it: another delivery id, another event name.
    const hooked: NormalisedEvent = {
      ...polled,
      deliveryId: "0f3c-delivery",
      event: "issue_comment",
    };
    assert.notEqual(deliveryOf(polled).deliveryId, deliveryOf(hooked).deliveryId);
    const key = jobOf(polled).payload["commandKey"];
    assert.equal(key, commandEffectKey("c1"));
    assert.equal(jobOf(hooked).payload["commandKey"], key);
    assert.equal(jobOf(polled).threadKey, jobOf(hooked).threadKey);
    // An edit is the same command: the key does not move with the delivery or the time.
    const edited = diff(
      base(),
      observe([
        seen(pull(7, { updatedAt: at(23) }), {
          comments: [comment("c1", at(21), { updatedAt: at(23) })],
        }),
      ]),
    ).events[0];
    assert.ok(edited !== undefined);
    assert.equal(jobOf(edited).payload["commandKey"], key);
    // Only comments carry one.
    const opened = diff(base(), observe([seen(pull(9, { updatedAt: at(40) }))], 41)).events[0];
    assert.ok(opened !== undefined);
    assert.equal(opened.kind, "pr.opened");
    assert.equal("commandKey" in jobOf(opened).payload, false);
  });

  it("reports an edited comment under the same key with a new delivery id", () => {
    const created = diff(
      base(),
      observe([seen(pull(7, { updatedAt: at(21) }), { comments: [comment("c1", at(21))] })]),
    );
    const edited = diff(
      stored(created.cursor),
      observe([
        seen(pull(7, { updatedAt: at(23) }), {
          comments: [comment("c1", at(21), { updatedAt: at(23), body: "x".repeat(16_001) })],
        }),
      ]),
    );
    const [event] = edited.events;
    assert.equal(event?.action, "edited");
    assert.equal(event?.dedupeKey, created.events[0]?.dedupeKey);
    assert.notEqual(event?.deliveryId, created.events[0]?.deliveryId);
    // An over-long body is left out; the handler reads the comment itself.
    assert.equal("body" in (event?.payload ?? {}), false);
  });

  it("emits submitted reviews keyed by id and ignores pending ones", () => {
    const reviews = [review("r1", at(21)), review("r2", at(21, 30), { state: "pending" })];
    const result = diff(base(), observe([seen(pull(7, { updatedAt: at(22) }), { reviews })]));
    assert.deepEqual(
      result.events.map((event) => [event.kind, event.dedupeKey, event.payload.reviewState]),
      [["review", "octo-org/widgets#7:review:r1", "changes_requested"]],
    );
    assert.equal(result.events[0]?.payload.headSha, SHA_A);
  });

  it("reports a review dismissed or edited between polls once, though its time did not move", () => {
    const poll = (cursor: RepoCursor, minute: number, patch: Partial<Review>) =>
      diff(
        cursor,
        observe([
          seen(pull(7, { updatedAt: at(minute) }), {
            // A later review moves the time mark past r1.
            reviews: [review("r1", at(21), patch), review("r2", at(22))],
          }),
        ]),
      );
    const reviewsOf = (result: ReturnType<typeof poll>) =>
      result.events.map((event) => [event.dedupeKey, event.action, event.payload.reviewState]);
    const r1 = "octo-org/widgets#7:review:r1";

    const submitted = poll(base(), 23, { state: "approved" });
    assert.equal(submitted.events.length, 2);
    const edited = poll(stored(submitted.cursor), 24, { state: "approved", body: "Changed." });
    assert.deepEqual(reviewsOf(edited), [[r1, "edited", "approved"]]);
    const dismissed = poll(stored(edited.cursor), 25, { state: "dismissed", body: "Changed." });
    assert.deepEqual(reviewsOf(dismissed), [[r1, "dismissed", "dismissed"]]);
    const ids = [submitted, edited, dismissed].map((result) => result.events[0]?.deliveryId);
    assert.equal(new Set(ids).size, 3);
    const again = poll(stored(dismissed.cursor), 26, { state: "dismissed", body: "Changed." });
    assert.deepEqual(again.events, []);
  });

  it("reports a dismissed review older than the first read once, and no other old review", () => {
    // A cursor written before versions were kept, or a review from before the first pass.
    const reviews = [review("r1", at(0), { state: "dismissed" }), review("r2", at(0))];
    const old = base();
    assert.equal(old.prs["7"]?.reviewVersions, undefined);
    const first = diff(old, observe([seen(pull(7, { updatedAt: at(21) }), { reviews })]));
    assert.deepEqual(
      first.events.map((event) => [event.dedupeKey, event.action]),
      [["octo-org/widgets#7:review:r1", "dismissed"]],
    );
    const next = observe([seen(pull(7, { updatedAt: at(22) }), { reviews })]);
    assert.deepEqual(diff(stored(first.cursor), next).events, []);
  });

  it("skips an id that cannot be part of a key, and counts it", () => {
    const result = diff(
      base(),
      observe([seen(pull(7, { updatedAt: at(21) }), { comments: [comment("c 1", at(21))] })]),
    );
    assert.deepEqual(result.events, []);
    assert.equal(result.skipped, 1);
  });
});

describe("diffRepo: unreadable activity", () => {
  it("marks nothing as seen, holds `since`, and catches up on the next poll", () => {
    const cursor = base();
    const changed = pull(7, { headSha: SHA_B, updatedAt: at(40) });
    assert.equal(needsActivity(cursor, changed), true);
    const blocked = diff(cursor, observe([unread(changed), seen(pull(8, { updatedAt: at(41) }))]));
    assert.equal(blocked.deferred, 1);
    assert.deepEqual(
      blocked.events.map((event) => event.dedupeKey),
      ["octo-org/widgets#8:pr.opened"],
    );
    assert.equal(blocked.cursor.since, cursor.since);
    assert.deepEqual(blocked.cursor.prs["7"], cursor.prs["7"]);

    const later = diff(
      stored(blocked.cursor),
      observe([
        seen(changed, { comments: [comment("c1", at(40))] }),
        seen(pull(8, { updatedAt: at(41) })),
      ]),
    );
    assert.deepEqual(
      later.events.map((event) => event.dedupeKey),
      ["octo-org/widgets#7:pr.synchronize", "octo-org/widgets#7:comment:c1"],
    );
    assert.equal(later.cursor.since, at(41));
  });

  it("does not need activity for closed, unchanged or first-pass pull requests", () => {
    assert.equal(needsActivity(null, pull(7)), false);
    assert.equal(needsActivity(base(), pull(7)), false);
    assert.equal(needsActivity(base(), pull(7, { state: "closed", updatedAt: at(50) })), false);
    const closed = diff(base(), observe([unread(pull(7, { state: "closed", updatedAt: at(50) }))]));
    assert.equal(closed.events[0]?.kind, "pr.closed");
  });
});

describe("diffRepo: keys and cursor upkeep", () => {
  it("suffixes the thread key and prefixes the delivery id on a non-default forge", () => {
    const repo = { forgeId: "gl", slug: "octo-group/tools/widgets" };
    const [event] = diff(null, observe([seen(pull(3, {}, repo))], 30, repo)).events;
    assert.equal(event?.threadKey, "octo-group/tools/widgets#3@gl");
    assert.equal(event?.dedupeKey, "octo-group/tools/widgets#3@gl:pr.opened");
    assert.match(event?.deliveryId ?? "", /^gl:poll:octo-group\/tools\/widgets#3@gl:pr\.opened:/u);
  });

  it("forgets closed pull requests after the retention period, never open ones", () => {
    const cursor = stored(
      diff(null, observe([seen(pull(7)), seen(pull(8, { state: "closed" }))], 20)).cursor,
    );
    const muchLater: RepoObservation = {
      ...observe([]),
      observedAt: new Date("2026-05-01T00:00:00Z"),
    };
    assert.deepEqual(Object.keys(diff(cursor, muchLater).cursor.prs), ["7"]);
  });
});

describe("parseRepoCursor", () => {
  it("accepts a stored cursor and rejects anything else", () => {
    const cursor = base();
    assert.deepEqual(parseRepoCursor(cursor), cursor);
    assert.equal(parseRepoCursor(null), null);
    assert.equal(parseRepoCursor({ ...cursor, version: 2 }), null);
    assert.equal(parseRepoCursor({ ...cursor, prs: { "07": cursor.prs["7"] } }), null);
    assert.equal(parseRepoCursor({ ...cursor, extra: true }), null);
  });
});
