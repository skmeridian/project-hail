import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { BreakerRecord, BreakerStore } from "../../../src/core/types.js";
import {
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

  it("keeps a breaker whose probe is due: only the probe may run", () => {
    const due = record({ nextProbeAt: later(-10) });
    assert.equal(isOpen(due, T0), true);
    assert.equal(relevantBreakers([due], subject, T0).length, 1);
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

describe("pauseFor", () => {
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

describe("resumeRunner", () => {
  it("closes the runner's breaker once; a repeat is harmless", async () => {
    const store = memoryStore([record()]);
    assert.equal(await resumeRunner(store, "alpha", "alice"), true);
    assert.equal(await resumeRunner(store, "alpha", "alice"), false);
    assert.deepEqual(store.closed, ["runner:alpha:alice"]);
    assert.deepEqual(await readBreakers(store, subject, T0), []);
  });
});
