import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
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
      policy.budgetOf({
        "x-ratelimit-limit": "5000",
        "x-ratelimit-remaining": "4999",
        "x-ratelimit-reset": epoch(later(60_000)),
        "x-ratelimit-resource": "search",
      }),
      { bucket: "search", limit: 5000, remaining: 4999, resetAt: later(60_000) },
    );
    assert.equal(policy.budgetOf({ "x-ratelimit-remaining": "4999" }), null);
    assert.equal(
      policy.budgetOf({
        "x-ratelimit-limit": "many",
        "x-ratelimit-remaining": "1",
        "x-ratelimit-reset": "1",
      }),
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
    assert.equal(other.budgetOf(headers)?.remaining, 0);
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

  it("limits a primary block to its own bucket and its reset time", () => {
    const tracker = new RateBudgetTracker();
    tracker.block({ scope: "primary", resetAt: later(10_000), bucket: "core" }, "read", now);
    assert.notEqual(tracker.blocked("core", now, "read"), null);
    assert.equal(tracker.blocked("search", now, "read"), null);
    assert.equal(tracker.blocked("core", later(10_000), "read"), null);
  });
});
