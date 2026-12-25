import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { UsageTotals } from "../../src/core/usage.js";
import { ZERO_USAGE } from "../../src/core/usage.js";
import type { BudgetScope, BudgetWindow } from "../../src/core/types.js";
import type { BudgetRule } from "../../src/pipeline/budget.js";
import {
  appliesTo,
  budgetLevel,
  createBudgetPolicy,
  decideBudget,
  estimateInUnit,
  evaluateRule,
  NO_ESTIMATE,
  rulesFromShorthand,
  runLimits,
  scopeKey,
  subjectScopeId,
  usageFilterFor,
  validateBudgetRule,
  windowBounds,
} from "../../src/pipeline/budget.js";
import { FakeUsageLedger } from "../fakes/usageLedger.js";

const at = (iso: string): Date => new Date(iso);
const NOW = at("2026-03-15T13:45:00Z");
const SUBJECT = {
  runId: "run-1",
  threadKey: "octo-org/widgets#7",
  repo: "octo-org/widgets",
  runner: "hosted",
};

function rule(over: Partial<BudgetRule> = {}): BudgetRule {
  return {
    id: "pr-tokens",
    scope: "thread",
    window: { kind: "per_pr" },
    unit: "tokens",
    limit: 1000,
    softRatio: 0.8,
    ...over,
  };
}

const used = (over: Partial<UsageTotals>): UsageTotals => ({ ...ZERO_USAGE, ...over });

describe("windowBounds", () => {
  const cases: [BudgetWindow, string | null, string | null, string][] = [
    [{ kind: "per_run" }, null, null, "run"],
    [{ kind: "per_pr" }, null, null, "pr"],
    [{ kind: "per_day" }, "2026-03-15T00:00:00.000Z", "2026-03-16T00:00:00.000Z", "2026-03-15"],
    [{ kind: "per_month" }, "2026-03-01T00:00:00.000Z", "2026-04-01T00:00:00.000Z", "2026-03"],
    [{ kind: "rolling", hours: 5 }, "2026-03-15T08:45:00.000Z", null, "rolling-5h-98532"],
  ];
  for (const [window, start, end, id] of cases) {
    it(window.kind, () => {
      const bounds = windowBounds(window, NOW);
      assert.equal(bounds.start?.toISOString() ?? null, start);
      assert.equal(bounds.end?.toISOString() ?? null, end);
      assert.equal(bounds.id, id);
    });
  }

  it("rolls the month over a year end in UTC", () => {
    const bounds = windowBounds({ kind: "per_month" }, at("2026-12-31T23:59:59Z"));
    assert.equal(bounds.end?.toISOString(), "2027-01-01T00:00:00.000Z");
    assert.equal(bounds.id, "2026-12");
  });
});

describe("validateBudgetRule", () => {
  it("accepts every sensible scope and window combination", () => {
    const ok: [BudgetScope, BudgetWindow][] = [
      ["run", { kind: "per_run" }],
      ["thread", { kind: "per_pr" }],
      ["thread", { kind: "per_day" }],
      ["repo", { kind: "per_month" }],
      ["runner", { kind: "rolling", hours: 5 }],
      ["global", { kind: "per_day" }],
    ];
    for (const [scope, window] of ok) {
      assert.deepEqual(validateBudgetRule(rule({ scope, window })), [], `${scope}/${window.kind}`);
    }
  });

  const bad: [string, Partial<BudgetRule>][] = [
    ["empty id", { id: " " }],
    ["id with a colon", { id: "a:b" }],
    ["zero limit", { limit: 0 }],
    ["infinite limit", { limit: Number.POSITIVE_INFINITY }],
    ["soft ratio of zero", { softRatio: 0 }],
    ["soft ratio above one", { softRatio: 1.5 }],
    ["run scope with a calendar window", { scope: "run", window: { kind: "per_day" } }],
    ["per_run window on a thread", { scope: "thread", window: { kind: "per_run" } }],
    ["per_pr window on a repo", { scope: "repo", window: { kind: "per_pr" } }],
    ["rolling window of zero hours", { scope: "global", window: { kind: "rolling", hours: 0 } }],
    ["rounds outside a thread", { scope: "global", window: { kind: "per_day" }, unit: "rounds" }],
    ["agent_runs per run", { scope: "run", window: { kind: "per_run" }, unit: "agent_runs" }],
    ["a scope id on a global rule", { scope: "global", window: { kind: "per_day" }, scopeId: "x" }],
    ["a scope id on a run rule", { scope: "run", window: { kind: "per_run" }, scopeId: "x" }],
  ];
  for (const [name, over] of bad) {
    it(`rejects ${name}`, () => {
      assert.notDeepEqual(validateBudgetRule(rule(over)), []);
    });
  }
});

describe("scopeKey and usageFilterFor", () => {
  it("names each scope and returns null when the subject lacks the field", () => {
    assert.equal(subjectScopeId("global", {}), "");
    assert.equal(subjectScopeId("run", SUBJECT), "run-1");
    assert.equal(subjectScopeId("thread", SUBJECT), "octo-org/widgets#7");
    assert.equal(subjectScopeId("repo", SUBJECT), "octo-org/widgets");
    assert.equal(subjectScopeId("runner", SUBJECT), "hosted");
    assert.equal(scopeKey("global", ""), "global");
    assert.equal(scopeKey("thread", "octo-org/widgets#7"), "thread:octo-org/widgets#7");
    for (const scope of ["run", "thread", "repo", "runner"] as const) {
      assert.equal(subjectScopeId(scope, {}), null);
      assert.equal(usageFilterFor(rule({ scope }), {}, NOW), null);
    }
  });

  it("applies a rule with a scope id only to that id", () => {
    const perRunner = rule({ scope: "runner", window: { kind: "per_day" } });
    assert.equal(appliesTo(perRunner, SUBJECT), "hosted");
    assert.equal(appliesTo({ ...perRunner, scopeId: "hosted" }, SUBJECT), "hosted");
    assert.equal(appliesTo({ ...perRunner, scopeId: "local" }, SUBJECT), null);
    assert.equal(usageFilterFor({ ...perRunner, scopeId: "local" }, SUBJECT, NOW), null);
    const none = evaluateRule(
      { ...perRunner, scopeId: "local" },
      SUBJECT,
      used({ tokens: 5000 }),
      NO_ESTIMATE,
      NOW,
    );
    assert.equal(none, null);
  });

  it("selects exactly the rows of the scope and window", () => {
    assert.deepEqual(usageFilterFor(rule(), SUBJECT, NOW), { threadKey: "octo-org/widgets#7" });
    assert.deepEqual(
      usageFilterFor(rule({ scope: "global", window: { kind: "per_day" } }), SUBJECT, NOW),
      { since: at("2026-03-15T00:00:00Z") },
    );
    assert.deepEqual(
      usageFilterFor(rule({ scope: "runner", window: { kind: "per_month" } }), SUBJECT, NOW),
      { since: at("2026-03-01T00:00:00Z"), runner: "hosted" },
    );
    assert.deepEqual(
      usageFilterFor(rule({ scope: "repo", window: { kind: "rolling", hours: 1 } }), SUBJECT, NOW),
      { since: at("2026-03-15T12:45:00Z"), repo: "octo-org/widgets" },
    );
    assert.deepEqual(
      usageFilterFor(rule({ scope: "run", window: { kind: "per_run" } }), SUBJECT, NOW),
      { runId: "run-1" },
    );
  });
});

describe("budgetLevel", () => {
  // limit 1000, soft at 80%
  const cases: [number, number, string][] = [
    [0, 0, "ok"],
    [0, 799, "ok"],
    [700, 99, "ok"],
    [0, 800, "soft"],
    [800, 0, "soft"],
    [999, 0, "soft"],
    [500, 500, "soft"], // lands exactly on the limit: allowed, but warned
    [500, 501, "exhausted"], // the next run would cross the limit
    [1000, 0, "exhausted"], // already used up
    [1200, 0, "exhausted"],
  ];
  for (const [spent, add, expected] of cases) {
    it(`used ${String(spent)} + ${String(add)} of 1000 is ${expected}`, () => {
      assert.equal(budgetLevel(rule(), spent, add), expected);
    });
  }

  it("honours a rule's own soft ratio", () => {
    assert.equal(budgetLevel(rule({ softRatio: 0.5 }), 500, 0), "soft");
    assert.equal(budgetLevel(rule({ softRatio: 1 }), 999, 0), "ok");
  });
});

describe("estimateInUnit", () => {
  it("maps an estimate onto each unit", () => {
    const estimate = { tokens: 300, costUsd: 0.4, wallClockSeconds: 60, startsRound: true };
    assert.equal(estimateInUnit(estimate, "tokens"), 300);
    assert.equal(estimateInUnit(estimate, "cost_usd"), 0.4);
    assert.equal(estimateInUnit(estimate, "wall_clock"), 60);
    assert.equal(estimateInUnit(estimate, "agent_runs"), 1);
    assert.equal(estimateInUnit(estimate, "rounds"), 1);
    assert.equal(estimateInUnit({ tokens: 300 }, "rounds"), 0);
    for (const unit of ["tokens", "cost_usd", "wall_clock", "agent_runs", "rounds"] as const) {
      assert.equal(estimateInUnit(NO_ESTIMATE, unit), 0, unit);
    }
  });
});

describe("evaluateRule and decideBudget", () => {
  it("produces a notice key unique per rule, scope, window and level", () => {
    const line = evaluateRule(rule(), SUBJECT, used({ tokens: 900 }), NO_ESTIMATE, NOW);
    assert.equal(line?.level, "soft");
    assert.equal(line?.noticeKey, "budget:pr-tokens:thread:octo-org/widgets#7:pr:soft");
    const daily = rule({ id: "day", scope: "global", window: { kind: "per_day" } });
    const hard = evaluateRule(
      daily,
      SUBJECT,
      used({ tokens: 1000, estimated: true }),
      NO_ESTIMATE,
      NOW,
    );
    assert.equal(hard?.noticeKey, "budget:day:global:2026-03-15:exhausted");
    assert.equal(hard?.resetsAt?.toISOString(), "2026-03-16T00:00:00.000Z");
    assert.equal(hard?.windowId, "2026-03-15");
    assert.equal(hard?.limit.scopeId, "");
    assert.equal(line?.limit.scopeId, "octo-org/widgets#7");
    assert.equal(line?.resetsAt, null);
    assert.equal(hard?.estimated, true);
    const nextDay = evaluateRule(
      daily,
      SUBJECT,
      used({ tokens: 1000 }),
      NO_ESTIMATE,
      at("2026-03-16T00:00:00Z"),
    );
    assert.notEqual(nextDay?.noticeKey, hard?.noticeKey);
  });

  it("does not apply a rule whose scope the subject lacks", () => {
    assert.equal(
      evaluateRule(rule(), { repo: "octo-org/widgets" }, used({ tokens: 5000 }), NO_ESTIMATE, NOW),
      null,
    );
  });

  it("continues with no lines, warns on soft, stops on any hard line", () => {
    assert.deepEqual(decideBudget([]), { kind: "continue", warnings: [], clear: [] });
    const soft = evaluateRule(rule(), SUBJECT, used({ tokens: 850 }), NO_ESTIMATE, NOW);
    const hardGlobal = evaluateRule(
      rule({ id: "day", scope: "global", window: { kind: "per_day" } }),
      SUBJECT,
      used({ tokens: 1000 }),
      NO_ESTIMATE,
      NOW,
    );
    const hardThread = evaluateRule(
      rule({ id: "rounds", unit: "rounds", limit: 3 }),
      SUBJECT,
      used({ rounds: 3 }),
      NO_ESTIMATE,
      NOW,
    );
    assert.ok(soft && hardGlobal && hardThread);
    const warn = decideBudget([soft]);
    assert.equal(warn.kind, "continue");
    assert.deepEqual(warn.warnings, [soft]);
    const stop = decideBudget([hardGlobal, soft, hardThread]);
    assert.equal(stop.kind, "stop");
    assert.deepEqual(stop.kind === "stop" && stop.exhausted.map((l) => l.limit.id), [
      "rounds",
      "day",
    ]);
    assert.deepEqual(stop.warnings, [soft]);
  });
});

describe("runLimits and rulesFromShorthand", () => {
  it("hands the tightest per-run caps to the runner and ignores other scopes", () => {
    const perRun = { scope: "run", window: { kind: "per_run" } } as const;
    const limits = runLimits([
      rule({ ...perRun, id: "a", limit: 50_000 }),
      rule({ ...perRun, id: "b", limit: 20_000 }),
      rule({ ...perRun, id: "c", unit: "wall_clock", limit: 900 }),
      rule({ id: "d", limit: 5 }),
    ]);
    assert.deepEqual(limits, { maxTokens: 20_000, maxWallClockSeconds: 900 });
    assert.deepEqual(runLimits([]), {});
  });

  it("expands the short-hand settings into valid rules", () => {
    assert.deepEqual(rulesFromShorthand({}), []);
    const rules = rulesFromShorthand({
      perPrTokens: 400_000,
      perDayTokens: 5_000_000,
      maxRounds: 6,
    });
    assert.deepEqual(
      rules.map((r) => [r.id, r.scope, r.window.kind, r.unit, r.limit]),
      [
        ["per-pr-tokens", "thread", "per_pr", "tokens", 400_000],
        ["per-day-tokens", "global", "per_day", "tokens", 5_000_000],
        ["max-rounds", "thread", "per_pr", "rounds", 6],
      ],
    );
    for (const r of rules) assert.deepEqual(validateBudgetRule(r), []);
    assert.deepEqual(
      rules.map((r) => r.softRatio),
      [0.8, 0.8, 0.8],
    );
    assert.equal(rulesFromShorthand({ maxRounds: 3 }, 0.5)[0]?.softRatio, 0.5);
  });
});

describe("createBudgetPolicy", () => {
  const rules = rulesFromShorthand({ perPrTokens: 1000, perDayTokens: 3000, maxRounds: 2 });
  const reserve = (ledger: FakeUsageLedger, runId: string, tokens: number, over: object = {}) =>
    ledger.reserve({
      runId,
      threadKey: SUBJECT.threadKey,
      repo: SUBJECT.repo,
      role: "reviewer",
      runner: "hosted",
      model: null,
      round: 1,
      headSha: "aaa111",
      estimatedTokens: tokens,
      at: NOW,
      expiresAt: new Date("2027-01-01T00:00:00Z"),
      ...over,
    });

  it("refuses invalid and duplicate rules at construction", () => {
    const ledger = new FakeUsageLedger();
    assert.throws(() => createBudgetPolicy([rule({ limit: -1 })], ledger), TypeError);
    assert.throws(() => createBudgetPolicy([rule(), rule()], ledger), /duplicate id/u);
  });

  it("continues, then warns, then stops as a thread spends its budget", async () => {
    const ledger = new FakeUsageLedger();
    const policy = createBudgetPolicy(rules, ledger);
    const estimate = { tokens: 300, startsRound: true };
    const first = await policy.check(SUBJECT, estimate, NOW);
    assert.deepEqual([first.kind, first.warnings, first.clear.length], ["continue", [], 3]);
    await reserve(ledger, "r1", 600);
    const second = await policy.check(SUBJECT, { tokens: 300 }, NOW);
    assert.equal(second.kind, "continue");
    assert.deepEqual(
      second.warnings.map((l) => l.limit.id),
      ["per-pr-tokens"],
    );
    await reserve(ledger, "r2", 300);
    const third = await policy.check(SUBJECT, { tokens: 300 }, NOW);
    assert.equal(third.kind, "stop");
    assert.deepEqual(third.kind === "stop" && third.exhausted.map((l) => l.limit.id), [
      "per-pr-tokens",
    ]);
  });

  it("stops a thread at max rounds even with tokens to spare", async () => {
    const ledger = new FakeUsageLedger();
    const policy = createBudgetPolicy(rules, ledger);
    await reserve(ledger, "r1", 10, { round: 1 });
    await reserve(ledger, "r2", 10, { round: 2 });
    const same = await policy.check(SUBJECT, { tokens: 10 }, NOW);
    assert.equal(same.kind, "stop"); // 2 of 2 rounds are used up
    // Rounds from verdict records win over the ledger's upper bound: a failed run is not a round.
    assert.equal(
      (await policy.check({ ...SUBJECT, rounds: 1 }, { tokens: 10 }, NOW)).kind,
      "continue",
    );
    assert.equal((await policy.check({ ...SUBJECT, rounds: 2 }, { tokens: 10 }, NOW)).kind, "stop");
    const other = await policy.check(
      { ...SUBJECT, threadKey: "octo-org/widgets#8" },
      { tokens: 10, startsRound: true },
      NOW,
    );
    assert.equal(other.kind, "continue");
  });

  it("counts other threads against the global daily budget, but not yesterday's runs", async () => {
    const ledger = new FakeUsageLedger();
    const policy = createBudgetPolicy(rules, ledger);
    await reserve(ledger, "old", 2900, {
      threadKey: "octo-org/widgets#1",
      at: at("2026-03-14T23:59:59Z"),
    });
    assert.equal((await policy.check(SUBJECT, { tokens: 200 }, NOW)).kind, "continue");
    await reserve(ledger, "today", 2900, { threadKey: "octo-org/widgets#2", round: null });
    const decision = await policy.check(SUBJECT, { tokens: 200 }, NOW);
    assert.deepEqual(decision.kind === "stop" && decision.exhausted.map((l) => l.limit.scope), [
      "global",
    ]);
  });
});
