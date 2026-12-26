import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  LONGEST_PAUSE_MS,
  RateBudgetTracker,
  UNSTATED_LIMIT_WAIT_MS,
  headerRatePolicy,
} from "../../src/forge/rateBudget.js";

const now = new Date("2026-01-01T00:00:00Z");
const later = (ms: number): Date => new Date(now.getTime() + ms);
const epoch = (date: Date): string => String(Math.floor(date.getTime() / 1000));

describe("headerRatePolicy", () => {
  const policy = headerRatePolicy();

  it("reads the budget a response states, and nothing from an incomplete set of headers", () => {
    assert.deepEqual(
      policy.budgetOf(
        {
          "x-ratelimit-limit": "5000",
          "x-ratelimit-remaining": "4999",
          "x-ratelimit-reset": epoch(later(60_000)),
          "x-ratelimit-resource": "search",
        },
        now,
      ),
      { bucket: "search", limit: 5000, remaining: 4999, resetAt: later(60_000) },
    );
    assert.equal(policy.budgetOf({ "x-ratelimit-remaining": "4999" }, now), null);
    assert.equal(
      policy.budgetOf(
        {
          "x-ratelimit-limit": "many",
          "x-ratelimit-remaining": "1",
          "x-ratelimit-reset": "1",
        },
        now,
      ),
      null,
    );
  });

  it("never treats a success or an unrelated error as a rate limit", () => {
    const spent = { "x-ratelimit-remaining": "0", "x-ratelimit-reset": epoch(later(1_000)) };
    assert.equal(policy.limitOf(200, spent, "", now), null);
    assert.equal(policy.limitOf(404, spent, "rate limit", now), null);
    assert.equal(policy.limitOf(403, { "x-ratelimit-remaining": "12" }, "no access", now), null);
  });

  it("prefers the stated wait, then the reset time, then a fixed minute", () => {
    const spent = { "x-ratelimit-remaining": "0", "x-ratelimit-reset": epoch(later(900_000)) };
    assert.deepEqual(policy.limitOf(403, { ...spent, "retry-after": "7" }, "", now), {
      scope: "primary",
      resetAt: later(7_000),
      bucket: "core",
    });
    assert.deepEqual(policy.limitOf(429, spent, "", now), {
      scope: "primary",
      resetAt: later(900_000),
      bucket: "core",
    });
    assert.deepEqual(policy.limitOf(429, {}, "", now), {
      scope: "secondary",
      resetAt: later(UNSTATED_LIMIT_WAIT_MS),
      bucket: "core",
    });
    assert.equal(policy.limitOf(403, {}, "secondary rate limit", now)?.scope, "secondary");
  });

  it("believes no wait of more than two hours, nor a number too large for a date", () => {
    const longest = later(LONGEST_PAUSE_MS);
    const spent = { "x-ratelimit-limit": "10", "x-ratelimit-remaining": "0" };
    for (const number of [epoch(later(30 * 86_400_000)), "9".repeat(17), "9".repeat(400)]) {
      const reset = { ...spent, "x-ratelimit-reset": number };
      assert.deepEqual(policy.limitOf(403, reset, "", now)?.resetAt, longest, number);
      assert.deepEqual(policy.budgetOf(reset, now)?.resetAt, longest, number);
      const wait = { "retry-after": number };
      assert.deepEqual(policy.limitOf(429, wait, "", now)?.resetAt, longest, number);
    }
  });

  it("measures a reset on the forge's clock when the response states its time", () => {
    const wrong = later(-5 * 3_600_000);
    const reset = { "x-ratelimit-remaining": "0", "x-ratelimit-reset": epoch(later(900_000)) };
    const limit = policy.limitOf(403, { ...reset, date: now.toUTCString() }, "", wrong);
    assert.equal((limit?.resetAt.getTime() ?? 0) - wrong.getTime(), 900_000);
  });

  it("works with another forge's header names", () => {
    const other = headerRatePolicy({
      limit: "ratelimit-limit",
      remaining: "ratelimit-remaining",
      reset: "ratelimit-reset",
      retryAfter: "retry-after",
    });
    const headers = {
      "ratelimit-limit": "600",
      "ratelimit-remaining": "0",
      "ratelimit-reset": epoch(later(30_000)),
    };
    assert.equal(other.budgetOf(headers, now)?.remaining, 0);
    assert.deepEqual(other.limitOf(429, headers, "", now)?.resetAt, later(30_000));
  });
});

describe("RateBudgetTracker", () => {
  it("blocks a bucket whose budget is spent, only until its reset, and leaves other buckets alone", () => {
    const tracker = new RateBudgetTracker();
    tracker.observe({ bucket: "core", limit: 10, remaining: 0, resetAt: later(60_000) });
    tracker.observe({ bucket: "search", limit: 10, remaining: 3, resetAt: later(60_000) });
    tracker.observe(null);
    assert.deepEqual(tracker.blocked("core", now, "read"), {
      scope: "primary",
      resetAt: later(60_000),
      bucket: "core",
    });
    assert.equal(tracker.blocked("search", now, "read"), null);
    assert.deepEqual(
      tracker.snapshot(now).map((budget) => budget.bucket),
      ["core", "search"],
    );
    assert.equal(tracker.blocked("core", later(60_000), "read"), null);
    assert.deepEqual(tracker.snapshot(later(60_001)), []);
  });

  it("applies a secondary limit to every bucket and keeps the later of two resets", () => {
    const tracker = new RateBudgetTracker();
    tracker.block({ scope: "secondary", resetAt: later(120_000) }, "read", now);
    tracker.block({ scope: "secondary", resetAt: later(30_000) }, "read", now);
    assert.equal(tracker.blocked("core", later(60_000), "read")?.scope, "secondary");
    assert.equal(tracker.blocked("anything", later(60_000), "read")?.scope, "secondary");
    assert.equal(tracker.blocked("core", later(120_000), "read"), null);
  });

  it("lets reads go on after a write was refused for its pace", () => {
    const tracker = new RateBudgetTracker();
    tracker.block({ scope: "secondary", resetAt: later(60_000), bucket: "core" }, "write", now);
    assert.equal(tracker.blocked("graphql", now, "write")?.scope, "secondary");
    assert.equal(tracker.blocked("core", now, "read"), null);
    // The hour is spent for everybody, whatever ran into it.
    tracker.block({ scope: "primary", resetAt: later(60_000), bucket: "core" }, "write", now);
    assert.equal(tracker.blocked("core", now, "read")?.scope, "primary");
  });

  it("ends every block after two hours at most, whatever the policy of the forge said", () => {
    for (const resetAt of [later(30 * 86_400_000), new Date(NaN)]) {
      const tracker = new RateBudgetTracker();
      tracker.block({ scope: "primary", resetAt }, "read", now);
      tracker.block({ scope: "secondary", resetAt }, "write", now);
      assert.notEqual(tracker.blocked("core", later(LONGEST_PAUSE_MS - 1), "read"), null);
      assert.equal(tracker.blocked("core", later(LONGEST_PAUSE_MS), "write"), null);
    }
  });

  it("limits a primary block to its own bucket and its reset time", () => {
    const tracker = new RateBudgetTracker();
    tracker.block({ scope: "primary", resetAt: later(10_000), bucket: "core" }, "read", now);
    assert.notEqual(tracker.blocked("core", now, "read"), null);
    assert.equal(tracker.blocked("search", now, "read"), null);
    assert.equal(tracker.blocked("core", later(10_000), "read"), null);
  });
});
