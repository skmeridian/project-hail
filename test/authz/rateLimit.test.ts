import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  DEFAULT_COMMAND_RATE_LIMITS,
  checkCommandRate,
  decideSpend,
  windowStart,
} from "../../src/authz/rateLimit.js";
import type { CommandRateLimits, RateSubject } from "../../src/authz/rateLimit.js";
import { MemoryCommandSpendStore } from "../fakes/authzStores.js";
import { FakeClock } from "../fakes/clock.js";

const MINUTE = 60_000;
const LIMITS: CommandRateLimits = {
  perActor: { max: 2, windowMs: MINUTE },
  perPr: { max: 3, windowMs: MINUTE },
};

let nextComment = 0;
/** A fresh command: a new comment by `accountId` on a pull request. */
function by(accountId: string, threadKey = "octo-org/widgets#7"): RateSubject {
  nextComment += 1;
  return {
    forgeId: "main",
    accountId,
    threadKey,
    commentId: `c-${String(nextComment)}`,
    action: "command.fix",
  };
}
const ALLOWED = { allowed: true, replay: false };

describe("windowStart", () => {
  it("rejects unusable limits", () => {
    const now = new Date("2026-01-01T00:01:30.000Z");
    assert.deepEqual(
      windowStart(now, { max: 1, windowMs: MINUTE }),
      new Date("2026-01-01T00:00:30.000Z"),
    );
    for (const bad of [
      { max: 1, windowMs: 0 },
      { max: 1, windowMs: -5 },
      { max: -1, windowMs: MINUTE },
      { max: Number.NaN, windowMs: MINUTE },
      { max: 1.5, windowMs: MINUTE },
      { max: 1, windowMs: Number.POSITIVE_INFINITY },
    ]) {
      assert.equal(windowStart(now, bad), null, JSON.stringify(bad));
    }
    assert.equal(windowStart(new Date(Number.NaN), { max: 1, windowMs: 1 }), null);
  });
});

describe("checkCommandRate", () => {
  it("allows up to the per-actor limit, then refuses until a slot frees up", async () => {
    const store = new MemoryCommandSpendStore();
    const clock = new FakeClock();
    assert.deepEqual(await checkCommandRate(store, clock.now(), by("u-101"), LIMITS), ALLOWED);
    clock.advance(10_000);
    assert.deepEqual(await checkCommandRate(store, clock.now(), by("u-101"), LIMITS), ALLOWED);
    clock.advance(10_000);
    assert.deepEqual(await checkCommandRate(store, clock.now(), by("u-101"), LIMITS), {
      allowed: false,
      reason: "rate-limited",
      scope: "actor",
      // The first command (at 00:00:00) leaves the window one minute after it was made.
      retryAt: new Date("2026-01-01T00:01:00.000Z"),
    });
    clock.advance(40_000);
    assert.deepEqual(await checkCommandRate(store, clock.now(), by("u-101"), LIMITS), ALLOWED);
  });

  it("slides the window: a burst across a clock boundary is still limited", async () => {
    const store = new MemoryCommandSpendStore();
    // Two commands just before a minute boundary, then more just after it.
    const clock = new FakeClock(new Date("2026-01-01T00:00:59.000Z"));
    await checkCommandRate(store, clock.now(), by("u-101"), LIMITS);
    await checkCommandRate(store, clock.now(), by("u-101"), LIMITS);
    clock.advance(2_000);
    const afterBoundary = await checkCommandRate(store, clock.now(), by("u-101"), LIMITS);
    assert.equal(afterBoundary.allowed, false);
    assert.deepEqual(
      !afterBoundary.allowed && afterBoundary.retryAt,
      new Date("2026-01-01T00:01:59.000Z"),
    );
    // Exactly one window later the oldest two have left.
    clock.advance(58_000);
    assert.deepEqual(await checkCommandRate(store, clock.now(), by("u-101"), LIMITS), ALLOWED);
  });

  it("does not spend again for a redelivered command", async () => {
    const store = new MemoryCommandSpendStore();
    const now = new FakeClock().now();
    const first = by("u-101");
    assert.deepEqual(await checkCommandRate(store, now, first, LIMITS), ALLOWED);
    for (let i = 0; i < 5; i += 1) {
      assert.deepEqual(await checkCommandRate(store, now, first, LIMITS), {
        allowed: true,
        replay: true,
      });
    }
    assert.equal(store.size, 1);
    // One slot is still free for a different comment.
    assert.deepEqual(await checkCommandRate(store, now, by("u-101"), LIMITS), ALLOWED);
    // A second action in the same comment is its own spend.
    const other = { ...first, action: "command.review" };
    assert.equal((await checkCommandRate(store, now, other, LIMITS)).allowed, false);
  });

  it("counts an account across pull requests and a pull request across accounts", async () => {
    const store = new MemoryCommandSpendStore();
    const now = new FakeClock().now();
    await checkCommandRate(store, now, by("u-101", "octo-org/widgets#1"), LIMITS);
    await checkCommandRate(store, now, by("u-101", "octo-org/widgets#2"), LIMITS);
    const third = await checkCommandRate(store, now, by("u-101", "octo-org/widgets#3"), LIMITS);
    assert.equal(!third.allowed && third.scope, "actor");

    await checkCommandRate(store, now, by("u-102"), LIMITS);
    await checkCommandRate(store, now, by("u-103"), LIMITS);
    await checkCommandRate(store, now, by("u-104"), LIMITS);
    const fourth = await checkCommandRate(store, now, by("u-105"), LIMITS);
    assert.equal(!fourth.allowed && fourth.scope, "pr");
  });

  it("charges neither limit for a refused command", async () => {
    const store = new MemoryCommandSpendStore();
    const now = new FakeClock().now();
    // Fill pull request #7 with three other accounts.
    for (const id of ["u-102", "u-103", "u-104"]) {
      await checkCommandRate(store, now, by(id), LIMITS);
    }
    // u-101 is refused by the pull request limit, many times over.
    for (let i = 0; i < 10; i += 1) {
      const refused = await checkCommandRate(store, now, by("u-101"), LIMITS);
      assert.equal(!refused.allowed && refused.scope, "pr");
    }
    assert.equal(store.size, 3);
    // Those refusals cost u-101 nothing: both of its slots are free elsewhere.
    assert.deepEqual(
      await checkCommandRate(store, now, by("u-101", "octo-org/widgets#8"), LIMITS),
      ALLOWED,
    );
    assert.deepEqual(
      await checkCommandRate(store, now, by("u-101", "octo-org/widgets#8"), LIMITS),
      ALLOWED,
    );
    // And a command the actor limit refuses does not use up the pull request.
    for (let i = 0; i < 10; i += 1) {
      await checkCommandRate(store, now, by("u-101", "octo-org/widgets#8"), LIMITS);
    }
    assert.deepEqual(
      await checkCommandRate(store, now, by("u-102", "octo-org/widgets#8"), LIMITS),
      ALLOWED,
    );
  });

  it("keeps the same account id on different forges apart", async () => {
    const store = new MemoryCommandSpendStore();
    const now = new FakeClock().now();
    await checkCommandRate(store, now, by("u-101"), LIMITS);
    await checkCommandRate(store, now, by("u-101"), LIMITS);
    const other = { ...by("u-101"), forgeId: "second" };
    assert.deepEqual(await checkCommandRate(store, now, other, LIMITS), ALLOWED);
  });

  it("fails closed when the store cannot be read, an id is missing or a limit is unusable", async () => {
    const store = new MemoryCommandSpendStore();
    const now = new FakeClock().now();
    const unreadable = { allowed: false, reason: "rate-unreadable", scope: "actor", retryAt: null };
    store.failWith = new Error("database unreachable");
    assert.deepEqual(await checkCommandRate(store, now, by("u-101"), LIMITS), unreadable);
    store.failWith = null;
    assert.deepEqual(await checkCommandRate(store, now, by(""), LIMITS), unreadable);
    assert.deepEqual(
      await checkCommandRate(store, now, { ...by("u-101"), commentId: "" }, LIMITS),
      unreadable,
    );
    const broken = { ...LIMITS, perPr: { max: 3, windowMs: 0 } };
    assert.deepEqual(await checkCommandRate(store, now, by("u-101"), broken), {
      allowed: false,
      reason: "rate-unreadable",
      scope: "pr",
      retryAt: null,
    });
    const zero = { ...LIMITS, perActor: { max: 0, windowMs: MINUTE } };
    const none = await checkCommandRate(store, now, by("u-102"), zero);
    assert.equal(!none.allowed && none.reason, "rate-limited");
    assert.equal(store.size, 0);
  });

  it("has usable defaults and prunes old records", async () => {
    const store = new MemoryCommandSpendStore();
    const clock = new FakeClock();
    const first = await checkCommandRate(
      store,
      clock.now(),
      by("u-101"),
      DEFAULT_COMMAND_RATE_LIMITS,
    );
    assert.deepEqual(first, ALLOWED);
    assert.equal(await store.prune(clock.now(), 10), 0);
    clock.advance(2 * 3_600_000);
    assert.equal(await store.prune(new Date(clock.now().getTime() - 3_600_000), 10), 1);
    assert.equal(store.size, 0);
  });
});

describe("decideSpend", () => {
  it("ignores records at or before the window start", () => {
    const at = new Date("2026-01-01T00:01:00.000Z");
    const request = { spendId: "s", actorKey: "a", prKey: "p", at, limits: LIMITS };
    const edge = new Date("2026-01-01T00:00:00.000Z");
    const inside = new Date("2026-01-01T00:00:00.001Z");
    assert.deepEqual(
      decideSpend(request, { alreadySpent: false, actorTimes: [edge, edge, inside], prTimes: [] }),
      ALLOWED,
    );
    assert.equal(
      decideSpend(request, { alreadySpent: false, actorTimes: [inside, inside], prTimes: [] })
        .allowed,
      false,
    );
  });
});
