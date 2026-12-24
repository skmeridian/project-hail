import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type {
  BreakerRecord,
  BreakerStore,
  BudgetStatus,
  ExhaustionAction,
  ExhaustionEvent,
} from "../../../src/core/types.js";
import {
  breakerFor,
  downgradeFor,
  exhaustionEventFor,
  isOpen,
  pauseFor,
  readBreakers,
  relevantBreakers,
  resumeRunner,
} from "../../../src/runners/breakers.js";
import type { FailureClass } from "../../../src/runners/types.js";

const T0 = new Date("2026-12-24T12:00:00Z");
const later = (minutes: number): Date => new Date(T0.getTime() + minutes * 60_000);
const subject = { threadKey: "octo-org/widgets#7", repo: "octo-org/widgets" };
const timing = { reprobeMs: 15 * 60_000 };

function record(overrides: Partial<BreakerRecord> = {}): BreakerRecord {
  return {
    scope: "runner",
    scopeId: "alpha",
    reason: "usage-exhausted",
    openedAt: T0,
    until: null,
    nextProbeAt: null,
    detail: {},
    ...overrides,
  };
}

/** A minimal in-memory store: one record per scope, as the contract says. */
function memoryStore(initial: BreakerRecord[] = []): BreakerStore & { closed: string[] } {
  let records = [...initial];
  const closed: string[] = [];
  return {
    closed,
    listOpen: (now) => Promise.resolve(records.filter((entry) => isOpen(entry, now))),
    open: (entry) => {
      records = records.filter((r) => r.scope !== entry.scope || r.scopeId !== entry.scopeId);
      records.push({ ...entry, openedAt: T0 });
      return Promise.resolve();
    },
    close: (scope, scopeId, actor) => {
      const before = records.length;
      records = records.filter((r) => r.scope !== scope || r.scopeId !== scopeId);
      if (records.length < before) closed.push(`${scope}:${scopeId}:${actor}`);
      return Promise.resolve(records.length < before);
    },
  };
}

describe("relevantBreakers", () => {
  it("keeps runner and global breakers and only this thread's and repository's", () => {
    const all = [
      record(),
      record({ scope: "global", scopeId: "" }),
      record({ scope: "repo", scopeId: "octo-org/widgets" }),
      record({ scope: "repo", scopeId: "octo-org/gadgets" }),
      record({ scope: "thread", scopeId: "octo-org/widgets#7" }),
      record({ scope: "thread", scopeId: "octo-org/widgets#8" }),
      record({ scope: "run", scopeId: "run-1" }),
    ];
    const kept = relevantBreakers(all, subject, T0).map((b) => `${b.scope}:${b.scopeId}`);
    assert.deepEqual(kept, [
      "runner:alpha",
      "global:",
      "repo:octo-org/widgets",
      "thread:octo-org/widgets#7",
    ]);
  });

  it("drops a breaker whose end time has passed, and keeps an open-ended one", () => {
    const all = [record({ until: later(-1) }), record({ until: T0 }), record({ scopeId: "beta" })];
    assert.deepEqual(
      relevantBreakers(all, subject, T0).map((b) => b.scopeId),
      ["beta"],
    );
    assert.equal(isOpen(record({ until: later(1) }), T0), true);
  });

  it("reads through the store and lets a store error propagate", async () => {
    const store = memoryStore([
      record(),
      record({ scope: "thread", scopeId: "octo-org/widgets#8" }),
    ]);
    assert.equal((await readBreakers(store, subject, T0)).length, 1);
    const broken: BreakerStore = {
      ...store,
      listOpen: () => Promise.reject(new Error("connection lost")),
    };
    await assert.rejects(readBreakers(broken, subject, T0), /connection lost/u);
  });
});

describe("pauseFor and downgradeFor", () => {
  it("finds a runner's own pause and ignores other runners'", () => {
    const breakers = [record({ scopeId: "beta" })];
    assert.equal(pauseFor(breakers, "alpha"), undefined);
    assert.equal(pauseFor(breakers, "beta")?.scopeId, "beta");
  });

  it("reports a wider pause first", () => {
    const breakers = [record(), record({ scope: "global", scopeId: "", reason: "budget" })];
    assert.equal(pauseFor(breakers, "alpha")?.scope, "global");
    assert.equal(pauseFor(breakers, "other")?.scope, "global");
  });

  it("a downgrade is not a pause and carries only string settings", () => {
    const breakers = [
      record({ reason: "downgrade", detail: { model: "cheaper-model", effort: "" } }),
    ];
    assert.equal(pauseFor(breakers, "alpha"), undefined);
    assert.deepEqual(downgradeFor(breakers, "alpha"), { model: "cheaper-model" });
    assert.equal(downgradeFor(breakers, "beta"), undefined);
    assert.equal(downgradeFor([record()], "alpha"), undefined);
  });
});

describe("exhaustionEventFor", () => {
  const cases: [FailureClass, boolean, string | null][] = [
    ["usage-exhausted", false, "usage-exhausted"],
    ["auth", false, "auth"],
    ["outdated", false, "outdated"],
    ["capacity", false, null],
    ["launch", false, null],
    ["failed", false, null],
    ["none", false, null],
    ["usage-exhausted", true, null],
    ["auth", true, "auth"],
    ["capacity", true, null],
  ];
  for (const [failure, local, expected] of cases) {
    it(`${failure} on a ${local ? "local" : "hosted"} runner -> ${expected ?? "not exhaustion"}`, () => {
      const event = exhaustionEventFor("alpha", { class: failure }, local);
      assert.equal(event?.kind === "provider" ? event.reason : null, expected);
    });
  }

  it("carries the provider's reset time", () => {
    const event = exhaustionEventFor(
      "alpha",
      { class: "usage-exhausted", resetAt: later(45) },
      false,
    );
    assert.deepEqual(event, {
      kind: "provider",
      runner: "alpha",
      reason: "usage-exhausted",
      resetAt: later(45),
    });
  });
});

describe("breakerFor", () => {
  const provider = (resetAt?: Date): ExhaustionEvent => ({
    kind: "provider",
    runner: "alpha",
    reason: "usage-exhausted",
    ...(resetAt === undefined ? {} : { resetAt }),
  });
  const pause = (
    until: Extract<ExhaustionAction, { kind: "pause" }>["until"],
  ): ExhaustionAction => ({
    kind: "pause",
    scope: "runner",
    scopeId: "alpha",
    until,
  });
  const base = { scope: "runner", scopeId: "alpha", reason: "usage-exhausted", detail: {} };

  it("pause until reset uses the provider's time when it is ahead", () => {
    assert.deepEqual(breakerFor(pause({ kind: "reset" }), provider(later(120)), T0, timing), {
      ...base,
      until: later(120),
      nextProbeAt: null,
    });
  });

  it("pause until reset with no usable time is open-ended with a probe", () => {
    for (const resetAt of [undefined, later(-5), T0]) {
      assert.deepEqual(breakerFor(pause({ kind: "reset" }), provider(resetAt), T0, timing), {
        ...base,
        until: null,
        nextProbeAt: later(15),
      });
    }
  });

  it("pause for a duration and until manual", () => {
    const timed = breakerFor(pause({ kind: "duration", ms: 3_600_000 }), provider(), T0, timing);
    assert.deepEqual(timed, { ...base, until: later(60), nextProbeAt: null });
    const manual = breakerFor(pause({ kind: "manual" }), provider(later(10)), T0, timing);
    assert.deepEqual(manual, { ...base, until: null, nextProbeAt: null });
  });

  it("a budget pause uses the window's rollover and the `budget` reason", () => {
    const status: BudgetStatus = {
      limit: {
        scope: "global",
        window: { kind: "per_day" },
        unit: "tokens",
        limit: 1000,
        softRatio: 0.8,
      },
      used: 1000,
      level: "exhausted",
      resetsAt: later(600),
    };
    const action: ExhaustionAction = { kind: "pause", scope: "global", until: { kind: "reset" } };
    assert.deepEqual(breakerFor(action, { kind: "budget", status }, T0, timing), {
      scope: "global",
      scopeId: "",
      reason: "budget",
      detail: {},
      until: later(600),
      nextProbeAt: null,
    });
  });

  it("a downgrade opens a non-pausing record that assignment then applies", () => {
    const action: ExhaustionAction = { kind: "downgrade", effort: "low" };
    const opened = breakerFor(action, provider(), T0, timing);
    assert.deepEqual(opened, {
      scope: "runner",
      scopeId: "alpha",
      reason: "downgrade",
      until: null,
      nextProbeAt: later(15),
      detail: { cause: "usage-exhausted", effort: "low" },
    });
    assert.ok(opened);
    const asRecord = { ...opened, openedAt: T0 };
    assert.equal(pauseFor([asRecord], "alpha"), undefined);
    assert.deepEqual(downgradeFor([asRecord], "alpha"), { effort: "low" });
  });

  it("opens nothing for failover and stop", () => {
    assert.equal(breakerFor({ kind: "failover", toRunner: "beta" }, provider(), T0, timing), null);
    const stop: ExhaustionAction = { kind: "stop", scope: "thread", reason: "budget" };
    assert.equal(breakerFor(stop, provider(), T0, timing), null);
  });
});

describe("resumeRunner", () => {
  it("closes the runner's breaker once; a repeat is harmless", async () => {
    const store = memoryStore([record()]);
    assert.equal(await resumeRunner(store, "alpha", "alice"), true);
    assert.equal(await resumeRunner(store, "alpha", "alice"), false);
    assert.deepEqual(store.closed, ["runner:alpha:alice"]);
    assert.deepEqual(await readBreakers(store, subject, T0), []);
  });
});
