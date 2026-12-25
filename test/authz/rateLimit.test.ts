import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  DEFAULT_COMMAND_RATE_LIMITS,
  checkCommandRate,
  rateWindow,
} from "../../src/authz/rateLimit.js";
import type { CommandRateLimits, RateSubject } from "../../src/authz/rateLimit.js";
import { MemoryCounterStore } from "../fakes/authzStores.js";
import { FakeClock } from "../fakes/clock.js";

const LIMITS: CommandRateLimits = {
  perActor: { max: 2, windowMs: 60_000 },
  perPr: { max: 3, windowMs: 60_000 },
};
const by = (actorKey: string, threadKey = "octo-org/widgets#7"): RateSubject => ({
  forgeId: "main",
  actorKey,
  threadKey,
});

describe("rateWindow", () => {
  it("aligns fixed windows and rejects unusable limits", () => {
    const now = new Date("2026-01-01T00:01:30.000Z");
    assert.deepEqual(rateWindow(now, { max: 1, windowMs: 60_000 }), {
      start: new Date("2026-01-01T00:01:00.000Z"),
      end: new Date("2026-01-01T00:02:00.000Z"),
    });
    for (const bad of [
      { max: 1, windowMs: 0 },
      { max: 1, windowMs: -5 },
      { max: -1, windowMs: 60_000 },
      { max: Number.NaN, windowMs: 60_000 },
      { max: 1.5, windowMs: 60_000 },
      { max: 1, windowMs: Number.POSITIVE_INFINITY },
    ]) {
      assert.equal(rateWindow(now, bad), null, JSON.stringify(bad));
    }
    assert.equal(rateWindow(new Date(Number.NaN), { max: 1, windowMs: 1 }), null);
  });
});

describe("checkCommandRate", () => {
  it("allows up to the per-actor limit, then refuses until the window ends", async () => {
    const store = new MemoryCounterStore();
    const clock = new FakeClock();
    assert.deepEqual(await checkCommandRate(store, clock.now(), by("alice"), LIMITS), {
      allowed: true,
    });
    assert.equal((await checkCommandRate(store, clock.now(), by("alice"), LIMITS)).allowed, true);
    assert.deepEqual(await checkCommandRate(store, clock.now(), by("alice"), LIMITS), {
      allowed: false,
      reason: "rate-limited",
      scope: "actor",
      retryAt: new Date("2026-01-01T00:01:00.000Z"),
    });
    clock.advance(60_000);
    assert.equal((await checkCommandRate(store, clock.now(), by("alice"), LIMITS)).allowed, true);
  });

  it("counts an actor across pull requests and a pull request across actors", async () => {
    const store = new MemoryCounterStore();
    const now = new FakeClock().now();
    await checkCommandRate(store, now, by("alice", "octo-org/widgets#1"), LIMITS);
    await checkCommandRate(store, now, by("alice", "octo-org/widgets#2"), LIMITS);
    const third = await checkCommandRate(store, now, by("alice", "octo-org/widgets#3"), LIMITS);
    assert.equal(!third.allowed && third.scope, "actor");

    await checkCommandRate(store, now, by("bob"), LIMITS);
    await checkCommandRate(store, now, by("carol"), LIMITS);
    await checkCommandRate(store, now, by("dana"), LIMITS);
    const fourth = await checkCommandRate(store, now, by("erin"), LIMITS);
    assert.deepEqual(fourth, {
      allowed: false,
      reason: "rate-limited",
      scope: "pr",
      retryAt: new Date("2026-01-01T00:01:00.000Z"),
    });
  });

  it("does not charge the pull request for a command the actor limit refused", async () => {
    const store = new MemoryCounterStore();
    const now = new FakeClock().now();
    for (let i = 0; i < 10; i += 1) await checkCommandRate(store, now, by("alice"), LIMITS);
    // alice used 2 of the pull request's 3; one is left for someone else.
    assert.equal((await checkCommandRate(store, now, by("bob"), LIMITS)).allowed, true);
    assert.equal((await checkCommandRate(store, now, by("carol"), LIMITS)).allowed, false);
  });

  it("keeps the same login on different forges apart", async () => {
    const store = new MemoryCounterStore();
    const now = new FakeClock().now();
    const wide = { ...LIMITS, perPr: { max: 100, windowMs: 60_000 } };
    await checkCommandRate(store, now, by("alice"), wide);
    await checkCommandRate(store, now, by("alice"), wide);
    const other = { ...by("alice"), forgeId: "second" };
    assert.equal((await checkCommandRate(store, now, other, wide)).allowed, true);
  });

  it("fails closed when the counter cannot be read or the limit is unusable", async () => {
    const store = new MemoryCounterStore();
    const now = new FakeClock().now();
    store.failWith = new Error("database unreachable");
    assert.deepEqual(await checkCommandRate(store, now, by("alice"), LIMITS), {
      allowed: false,
      reason: "rate-unreadable",
      scope: "actor",
      retryAt: null,
    });
    store.failWith = null;
    const broken = { ...LIMITS, perPr: { max: 3, windowMs: 0 } };
    const decision = await checkCommandRate(store, now, by("alice"), broken);
    assert.deepEqual(decision, {
      allowed: false,
      reason: "rate-unreadable",
      scope: "pr",
      retryAt: null,
    });
    const zero = { ...LIMITS, perActor: { max: 0, windowMs: 60_000 } };
    const none = await checkCommandRate(store, now, by("bob"), zero);
    assert.equal(!none.allowed && none.reason, "rate-limited");
  });

  it("has usable defaults and prunes expired counters", async () => {
    const store = new MemoryCounterStore();
    const clock = new FakeClock();
    const first = await checkCommandRate(
      store,
      clock.now(),
      by("alice"),
      DEFAULT_COMMAND_RATE_LIMITS,
    );
    assert.equal(first.allowed, true);
    assert.equal(store.size, 2);
    assert.equal(await store.prune(clock.now(), 10), 0);
    clock.advance(2 * 3_600_000);
    assert.equal(await store.prune(clock.now(), 10), 2);
    assert.equal(store.size, 0);
  });
});
