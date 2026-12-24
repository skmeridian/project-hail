import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  blockingBreaker,
  breakerResume,
  breakerScopesFor,
  breakerStatus,
  nextProbeAt,
  probeAttempts,
} from "../../src/core/breakers.js";
import type { BreakerRecord } from "../../src/core/types.js";

const at = (iso: string): Date => new Date(iso);
const NOW = at("2026-03-01T12:00:00Z");
const LATER = at("2026-03-01T12:00:01Z");

function breaker(over: Partial<BreakerRecord>): BreakerRecord {
  return {
    scope: "runner",
    scopeId: "hosted",
    reason: "usage-exhausted",
    openedAt: at("2026-03-01T11:00:00Z"),
    until: null,
    nextProbeAt: null,
    detail: {},
    ...over,
  };
}

describe("breakerResume and breakerStatus", () => {
  const cases: [string, Partial<BreakerRecord>, string, string][] = [
    ["no end and no probe: manual, blocks for ever", {}, "manual", "blocking"],
    ["timed, before the end", { until: LATER }, "time", "blocking"],
    ["timed, at the end", { until: NOW }, "time", "expired"],
    ["timed wins over a probe time", { until: NOW, nextProbeAt: LATER }, "time", "expired"],
    ["probe not yet due", { nextProbeAt: LATER }, "probe", "blocking"],
    ["probe due", { nextProbeAt: NOW }, "probe", "probe-due"],
  ];
  for (const [name, over, resume, status] of cases) {
    it(name, () => {
      assert.equal(breakerResume(breaker(over)), resume);
      assert.equal(breakerStatus(breaker(over), NOW), status);
    });
  }
});

describe("blockingBreaker", () => {
  const subject = { threadKey: "octo-org/widgets#7", repo: "octo-org/widgets", runner: "hosted" };

  it("lists scopes widest first", () => {
    assert.deepEqual(breakerScopesFor(subject), [
      { scope: "global", scopeId: "" },
      { scope: "repo", scopeId: "octo-org/widgets" },
      { scope: "runner", scopeId: "hosted" },
      { scope: "thread", scopeId: "octo-org/widgets#7" },
    ]);
    assert.deepEqual(breakerScopesFor({}), [{ scope: "global", scopeId: "" }]);
  });

  it("finds a breaker on any of the subject's scopes and ignores others", () => {
    assert.equal(blockingBreaker([], subject, NOW), null);
    assert.equal(blockingBreaker([breaker({ scopeId: "other" })], subject, NOW), null);
    assert.equal(
      blockingBreaker([breaker({ scope: "repo", scopeId: "hosted" })], subject, NOW),
      null,
    );
    for (const scope of breakerScopesFor(subject)) {
      assert.deepEqual(blockingBreaker([breaker(scope)], subject, NOW), breaker(scope));
    }
  });

  it("prefers the widest breaker", () => {
    const all = breakerScopesFor(subject)
      .map((scope) => breaker(scope))
      .reverse();
    assert.equal(blockingBreaker(all, subject, NOW)?.scope, "global");
  });

  it("still blocks while a probe is due, and stops blocking once a timed pause is over", () => {
    assert.notEqual(blockingBreaker([breaker({ nextProbeAt: NOW })], subject, NOW), null);
    const expired = breaker({ scope: "global", scopeId: "", until: NOW });
    assert.equal(blockingBreaker([expired], subject, NOW), null);
  });
});

describe("probeAttempts", () => {
  it("reads the counter and tolerates anything else", () => {
    assert.equal(probeAttempts(breaker({ detail: { probeAttempts: 3 } })), 3);
    for (const value of [undefined, "3", -1, Number.NaN, null]) {
      const detail = value === undefined ? {} : { probeAttempts: value };
      assert.equal(probeAttempts(breaker({ detail })), 0);
    }
  });
});

describe("nextProbeAt", () => {
  it("backs off exponentially up to the cap", () => {
    const seconds = (attempts: number): number =>
      (nextProbeAt(NOW, attempts, { baseSeconds: 60, maxSeconds: 600 }).getTime() - NOW.getTime()) /
      1000;
    assert.deepEqual([0, 1, 2, 3, 4, 50, -3].map(seconds), [60, 120, 240, 480, 600, 600, 60]);
  });

  it("defaults to 15 minutes", () => {
    assert.equal(nextProbeAt(NOW, 0).toISOString(), "2026-03-01T12:15:00.000Z");
  });
});
