import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { breakerResume } from "../../src/core/breakers.js";
import type { BudgetStatus, ExhaustionEvent } from "../../src/core/types.js";
import { ZERO_USAGE } from "../../src/core/usage.js";
import type { BudgetLine, BudgetRule } from "../../src/pipeline/budget.js";
import { evaluateRule, NO_ESTIMATE } from "../../src/pipeline/budget.js";
import type {
  ExhaustionConfig,
  ExhaustionState,
  ExhaustionStep,
  ProviderReason,
  RunnerAvailability,
} from "../../src/pipeline/exhaustion.js";
import {
  decideExhaustion,
  DEFAULT_POLICIES,
  policyKeyFor,
  providerEvent,
  reasonCode,
  stepsFor,
} from "../../src/pipeline/exhaustion.js";
import {
  describeExhaustion,
  manualBreakerNotify,
  warningNotify,
} from "../../src/pipeline/exhaustionNotice.js";

const at = (iso: string): Date => new Date(iso);
const NOW = at("2026-03-15T13:45:00Z");
const SUBJECT = {
  runId: "run-1",
  threadKey: "octo-org/widgets#7",
  repo: "octo-org/widgets",
  runner: "hosted",
};
const LOG = { key: null, webhook: false, audience: "log" } as const;

const runner = (id: string, over: Partial<RunnerAvailability> = {}): RunnerAvailability => ({
  id,
  paused: false,
  meetsMinEnforcement: true,
  hasBudget: true,
  meetsModelFloor: true,
  ...over,
});

function state(over: Partial<ExhaustionState> = {}): ExhaustionState {
  return {
    now: NOW,
    threadKey: "octo-org/widgets#7",
    runner: "hosted",
    roleFailover: [],
    runners: [runner("hosted"), runner("local"), runner("spare")],
    downgraded: false,
    downgradeAllowed: true,
    interrupted: false,
    resultValid: false,
    probeAttempts: 0,
    ...over,
  };
}

function line(over: Partial<BudgetRule> = {}, spent = 1000): BudgetLine {
  const rule: BudgetRule = {
    id: "pr-tokens",
    scope: "thread",
    window: { kind: "per_pr" },
    unit: "tokens",
    limit: 1000,
    softRatio: 0.8,
    ...over,
  };
  const usage = { ...ZERO_USAGE, tokens: spent, costUsd: spent, agentRuns: spent };
  const evaluated = evaluateRule(rule, SUBJECT, usage, NO_ESTIMATE, NOW);
  assert.ok(evaluated);
  return evaluated;
}

const budget = (over: Partial<BudgetRule> = {}): ExhaustionEvent => ({
  kind: "budget",
  status: line(over),
});

const provider = (reason: ProviderReason, resetAt?: Date): ExhaustionEvent => ({
  kind: "provider",
  reason,
  runner: "hosted",
  ...(resetAt === undefined ? {} : { resetAt }),
});

const RESET: ExhaustionStep = { do: "pause", until: { kind: "reset" } };
const MANUAL: ExhaustionStep = { do: "pause", until: { kind: "manual" } };
const STOP: ExhaustionStep = { do: "stop" };
const cfg = (policies: NonNullable<ExhaustionConfig["policies"]>): ExhaustionConfig => ({
  policies,
  webhook: true,
});

describe("providerEvent", () => {
  const own = { source: "error-channel", selfExited: true } as const;

  it("turns exhaustion classes into events and keeps the reset time", () => {
    const reset = at("2026-03-15T18:00:00Z");
    assert.deepEqual(
      providerEvent("hosted", { ...own, class: "usage-exhausted", resetAt: reset }),
      {
        kind: "provider",
        runner: "hosted",
        reason: "usage-exhausted",
        resetAt: reset,
      },
    );
    assert.deepEqual(providerEvent("hosted", { ...own, class: "auth" }), provider("auth"));
    assert.deepEqual(
      providerEvent("hosted", { class: "outdated", source: "final-event", selfExited: true }),
      provider("outdated"),
    );
    assert.deepEqual(
      providerEvent("hosted", { ...own, class: "auth", authTarget: "provider" }),
      provider("auth"),
    );
  });

  it("never treats capacity, or any other class, as exhaustion", () => {
    for (const cls of ["capacity", "launch", "failed", "none", "", "something-new"]) {
      assert.equal(providerEvent("hosted", { ...own, class: cls, resetAt: NOW }), null, cls);
    }
  });

  it("refuses false trips: wrong source, a killed run, or a code-host auth failure", () => {
    for (const cls of ["usage-exhausted", "auth", "outdated"]) {
      assert.equal(providerEvent("hosted", { ...own, class: cls, source: "other" }), null, cls);
      assert.equal(providerEvent("hosted", { ...own, class: cls, selfExited: false }), null, cls);
    }
    assert.equal(providerEvent("hosted", { ...own, class: "auth", authTarget: "forge" }), null);
  });
});

describe("policy selection", () => {
  it("names a policy for every event", () => {
    assert.equal(policyKeyFor(provider("usage-exhausted")), "provider.usage-exhausted");
    assert.equal(policyKeyFor(provider("auth")), "provider.auth");
    assert.equal(policyKeyFor(provider("outdated")), "provider.outdated");
    assert.equal(policyKeyFor(budget()), "budget.thread");
    assert.equal(
      policyKeyFor(budget({ scope: "global", window: { kind: "per_day" } })),
      "budget.global",
    );
    assert.equal(reasonCode(budget()), "budget-pr-tokens");
    assert.equal(reasonCode(provider("auth")), "provider-auth");
  });

  it("prefers a rule's own steps, then the configured list, then the default", () => {
    const event = budget();
    assert.equal(stepsFor(event, {}), DEFAULT_POLICIES["budget.thread"]);
    const scoped = [MANUAL];
    const forRule: ExhaustionStep[] = [{ do: "downgrade", effort: "low" }];
    assert.equal(stepsFor(event, { policies: { "budget.thread": scoped } }), scoped);
    const both = { policies: { "budget.thread": scoped }, rulePolicies: { "pr-tokens": forRule } };
    assert.equal(stepsFor(event, both), forRule);
    assert.equal(
      stepsFor(event, { rulePolicies: { other: forRule } }),
      DEFAULT_POLICIES["budget.thread"],
    );
  });

  it("works for a plain status that carries no rule id", () => {
    const { limit, used, level, resetsAt } = line();
    const { scope, scopeId, window, unit, softRatio } = limit;
    const unnamed = { scope, scopeId: scopeId ?? "", window, unit, limit: limit.limit, softRatio };
    const status: BudgetStatus = { limit: unnamed, used, level, resetsAt };
    const event: ExhaustionEvent = { kind: "budget", status };
    assert.equal(
      stepsFor(event, { rulePolicies: { "pr-tokens": [MANUAL] } }),
      DEFAULT_POLICIES["budget.thread"],
    );
    const decision = decideExhaustion(event, state());
    assert.deepEqual(decision.action, {
      kind: "stop",
      scope: "thread",
      scopeId: "octo-org/widgets#7",
      reason: "budget-tokens",
    });
  });
});

describe("decideExhaustion: guards that come before any policy", () => {
  it("completes a run that already produced a valid result, whatever ran out", () => {
    for (const event of [provider("usage-exhausted"), provider("auth"), budget()]) {
      const decision = decideExhaustion(
        event,
        state({ resultValid: true, interrupted: true, roleFailover: ["local"] }),
      );
      assert.deepEqual(decision, {
        action: { kind: "complete" },
        breaker: null,
        notify: { ...LOG, event: "run.completed-despite-exhaustion" },
        preserveWork: false,
      });
    }
  });

  it("asks for the work to be preserved only when a run was cut short", () => {
    const usage = provider("usage-exhausted");
    assert.equal(decideExhaustion(usage, state({ interrupted: true })).preserveWork, true);
    assert.equal(decideExhaustion(usage, state()).preserveWork, false);
    assert.equal(decideExhaustion(budget(), state({ interrupted: true })).preserveWork, true);
  });
});

describe("decideExhaustion: provider defaults", () => {
  it("fails over to the first usable runner of the role's list", () => {
    const decision = decideExhaustion(
      provider("usage-exhausted"),
      state({ roleFailover: ["local", "spare"] }),
    );
    assert.deepEqual(decision, {
      action: { kind: "failover", toRunner: "local" },
      // The runner being left is paused until a probe finds it usable again.
      breaker: {
        scope: "runner",
        scopeId: "hosted",
        reason: "usage-exhausted",
        until: null,
        nextProbeAt: at("2026-03-15T14:00:00Z"),
        detail: { code: "provider-usage-exhausted", probeAttempts: 0, failover: true },
      },
      notify: { ...LOG, event: "assignment.failover" },
      preserveWork: false,
    });
  });

  it("pauses the runner it fails over from until the stated reset, when one is known", () => {
    const reset = at("2026-03-15T18:00:00Z");
    const decision = decideExhaustion(
      provider("usage-exhausted", reset),
      state({ roleFailover: ["local"] }),
    );
    assert.equal(decision.action.kind, "failover");
    assert.deepEqual(
      [decision.breaker?.scopeId, decision.breaker?.until, decision.breaker?.nextProbeAt],
      ["hosted", reset, null],
    );
    // A reset time already behind us is no reason to trust the runner: probe.
    const stale = decideExhaustion(
      provider("usage-exhausted", at("2026-03-15T13:00:00Z")),
      state({ roleFailover: ["local"] }),
    );
    assert.equal(stale.breaker?.until, null);
    assert.notEqual(stale.breaker?.nextProbeAt, null);
  });

  for (const reason of ["auth", "outdated"] as const) {
    it(`${reason}: a failover leaves the runner paused until an operator resumes it, and says so once`, () => {
      const decision = decideExhaustion(
        // A stated reset time changes nothing: time does not sign anybody in.
        provider(reason, at("2026-03-15T18:00:00Z")),
        state({ roleFailover: ["local"], probeAttempts: 2 }),
        cfg({}),
      );
      assert.deepEqual(decision, {
        action: { kind: "failover", toRunner: "local" },
        breaker: {
          scope: "runner",
          scopeId: "hosted",
          reason,
          until: null,
          nextProbeAt: null,
          detail: { code: `provider-${reason}`, probeAttempts: 2, failover: true },
        },
        notify: {
          audience: "operator",
          event: "assignment.failover",
          key: "exhausted:runner:hosted:2026-03-15:manual:2026-03-15T13:45:00.000Z",
          webhook: true,
        },
        preserveWork: false,
      });
      assert.equal(decision.breaker === null ? null : breakerResume(decision.breaker), "manual");
      const notice = describeExhaustion(provider(reason), decision, {
        workPreserved: false,
        reviewTag: "bot:review",
      });
      assert.match(
        notice.what,
        /Runner "hosted" reported .+\. Work continues on runner "local"\./u,
      );
      assert.equal(notice.actions.length, 1);
      assert.match(notice.actions[0] ?? "", /operator must restore runner "hosted"/u);
    });
  }

  it("keeps the probing breaker and the log-only failover when usage ran out", () => {
    const decision = decideExhaustion(
      provider("usage-exhausted"),
      state({ roleFailover: ["local"] }),
      cfg({}),
    );
    assert.equal(decision.action.kind, "failover");
    assert.equal(decision.breaker === null ? null : breakerResume(decision.breaker), "probe");
    assert.deepEqual(decision.notify, { ...LOG, event: "assignment.failover" });
  });

  it("pauses the runner whose own budget ran out when it fails over", () => {
    const event = budget({ id: "runner-day", scope: "runner", window: { kind: "per_day" } });
    const decision = decideExhaustion(event, state({ roleFailover: ["local"] }));
    assert.equal(decision.action.kind, "failover");
    assert.deepEqual(
      [decision.breaker?.scope, decision.breaker?.scopeId, decision.breaker?.reason],
      ["runner", "hosted", "budget"],
    );
    assert.equal(decision.breaker?.until?.toISOString(), "2026-03-16T00:00:00.000Z");
  });

  it("pauses no runner when a failover answers something other than a runner running out", () => {
    const config = cfg({ "budget.thread": [{ do: "failover" }] });
    const decision = decideExhaustion(budget(), state({ roleFailover: ["local"] }), config);
    assert.equal(decision.action.kind, "failover");
    assert.equal(decision.breaker, null);
  });

  const unusable: [string, Partial<RunnerAvailability>][] = [
    ["paused", { paused: true }],
    ["below the role's minimum enforcement", { meetsMinEnforcement: false }],
    ["out of budget", { hasBudget: false }],
    ["below the role's model floor", { meetsModelFloor: false }],
  ];
  for (const [name, over] of unusable) {
    it(`skips a failover runner that is ${name}`, () => {
      const runners = [runner("hosted"), runner("local", over), runner("spare")];
      const decision = decideExhaustion(
        provider("usage-exhausted"),
        state({ roleFailover: ["local", "spare"], runners }),
      );
      assert.deepEqual(decision.action, { kind: "failover", toRunner: "spare" });
    });
  }

  it("never fails over to the exhausted runner itself or to an unknown runner", () => {
    const decision = decideExhaustion(
      provider("usage-exhausted"),
      state({ roleFailover: ["hosted", "ghost"] }),
    );
    assert.equal(decision.action.kind, "pause");
  });

  it("pauses the runner until the provider's stated reset when there is no failover", () => {
    const reset = at("2026-03-15T18:00:00Z");
    assert.deepEqual(decideExhaustion(provider("usage-exhausted", reset), state()), {
      action: { kind: "pause", scope: "runner", scopeId: "hosted", until: { kind: "reset" } },
      breaker: {
        scope: "runner",
        scopeId: "hosted",
        reason: "usage-exhausted",
        until: reset,
        nextProbeAt: null,
        detail: { code: "provider-usage-exhausted", probeAttempts: 0 },
      },
      notify: {
        audience: "operator",
        event: "breaker.opened",
        key: "exhausted:runner:hosted:2026-03-15",
        webhook: false,
      },
      preserveWork: false,
    });
  });

  it("probes with backoff when no reset time is known or it is already past", () => {
    const first = decideExhaustion(provider("usage-exhausted"), state());
    assert.equal(first.breaker?.until, null);
    assert.equal(first.breaker?.nextProbeAt?.toISOString(), "2026-03-15T14:00:00.000Z");
    const past = provider("usage-exhausted", at("2026-03-15T13:00:00Z"));
    const later = decideExhaustion(past, state({ probeAttempts: 2 }));
    assert.equal(later.breaker?.until, null);
    assert.equal(later.breaker?.nextProbeAt?.toISOString(), "2026-03-15T14:45:00.000Z");
    assert.equal(later.breaker?.detail["probeAttempts"], 2);
    const custom = decideExhaustion(provider("usage-exhausted"), state({ probeAttempts: 9 }), {
      probe: { baseSeconds: 60, maxSeconds: 300 },
    });
    assert.equal(custom.breaker?.nextProbeAt?.toISOString(), "2026-03-15T13:50:00.000Z");
  });

  for (const reason of ["auth", "outdated"] as const) {
    it(`${reason}: fails over when possible, else pauses until an operator resumes`, () => {
      const over = decideExhaustion(provider(reason), state({ roleFailover: ["local"] }));
      assert.equal(over.action.kind, "failover");
      assert.equal(over.breaker?.nextProbeAt, null, "nothing a probe could repair");
      const decision = decideExhaustion(provider(reason), state());
      assert.deepEqual(decision.action, {
        kind: "pause",
        scope: "runner",
        scopeId: "hosted",
        until: { kind: "manual" },
      });
      assert.deepEqual(
        [decision.breaker?.reason, decision.breaker?.until, decision.breaker?.nextProbeAt],
        [reason, null, null],
      );
      // A pause only a human can end is always announced: the key is unique per opening.
      assert.equal(
        decision.notify.key,
        "exhausted:runner:hosted:2026-03-15:manual:2026-03-15T13:45:00.000Z",
      );
      const again = decideExhaustion(provider(reason), state({ now: at("2026-03-15T13:46:00Z") }));
      assert.notEqual(again.notify.key, decision.notify.key);
      assert.equal(again.notify.audience, "operator");
    });
  }
});

describe("decideExhaustion: budget defaults", () => {
  it("stops the one pull request when a run needs more than the whole budget", () => {
    for (const scope of ["global", "repo", "runner"] as const) {
      const status = { ...line({ scope, window: { kind: "per_day" } }), used: 0 };
      const empty = decideExhaustion({ kind: "budget", status }, state(), cfg({}));
      assert.equal(empty.action.kind, "stop", scope);
      assert.equal(empty.breaker, null, "nothing is paused: another run may fit");
      const some = { ...status, used: 1 };
      const spent = decideExhaustion({ kind: "budget", status: some }, state(), cfg({}));
      assert.equal(spent.action.kind, "pause", scope);
    }
  });

  it("pauses only when what is left is too little for the smallest run", () => {
    const decided = (scope: "global" | "repo" | "runner", used: number, smallestRun?: number) => {
      const status = { ...line({ scope, window: { kind: "per_day" }, limit: 1000 }), used };
      const at = state(smallestRun === undefined ? {} : { smallestRun });
      const { action, breaker } = decideExhaustion({ kind: "budget", status }, at, cfg({}));
      return [action.kind, breaker !== null];
    };
    for (const scope of ["global", "repo", "runner"] as const) {
      assert.deepEqual(decided(scope, 100, 900), ["stop", false], `${scope}: it just fits`);
      assert.deepEqual(decided(scope, 100, 901), ["pause", true], `${scope}: one too many`);
      assert.deepEqual(decided(scope, 1000, 0), ["pause", true], `${scope}: the limit is reached`);
      assert.deepEqual(decided(scope, 100), ["pause", true], `${scope}: nobody knows the size`);
    }
  });

  it("thread budget: stop with one thread notice keyed by scope and window", () => {
    assert.deepEqual(decideExhaustion(budget(), state({ roleFailover: ["local"] })), {
      action: {
        kind: "stop",
        scope: "thread",
        scopeId: "octo-org/widgets#7",
        reason: "budget-pr-tokens",
      },
      breaker: null,
      notify: {
        audience: "thread",
        event: "budget.stopped",
        key: "exhausted:thread:octo-org/widgets#7:pr",
        webhook: false,
      },
      preserveWork: false,
    });
  });

  it("run budget: stop, on the thread", () => {
    const decision = decideExhaustion(
      budget({ scope: "run", window: { kind: "per_run" } }),
      state(),
    );
    assert.equal(decision.action.kind, "stop");
    assert.equal(decision.notify.audience, "thread");
    assert.equal(decision.notify.key, "exhausted:run:run-1:run");
  });

  it("global daily budget: pause all agent work until the window resets", () => {
    const event = budget({ id: "day", scope: "global", window: { kind: "per_day" } });
    assert.deepEqual(decideExhaustion(event, state()), {
      action: { kind: "pause", scope: "global", until: { kind: "reset" } },
      breaker: {
        scope: "global",
        scopeId: "",
        reason: "budget",
        until: at("2026-03-16T00:00:00Z"),
        nextProbeAt: null,
        detail: { code: "budget-day", probeAttempts: 0 },
      },
      notify: {
        audience: "operator",
        event: "breaker.opened",
        key: "exhausted:global:2026-03-15",
        webhook: false,
      },
      preserveWork: false,
    });
  });

  it("global rolling budget: pause and re-check with backoff", () => {
    const event = budget({ scope: "global", window: { kind: "rolling", hours: 5 } });
    const { breaker } = decideExhaustion(event, state());
    assert.deepEqual(
      [breaker?.until, breaker?.nextProbeAt?.toISOString()],
      [null, "2026-03-15T14:00:00.000Z"],
    );
  });

  it("repo monthly budget: pause until the month ends", () => {
    const event = budget({ scope: "repo", window: { kind: "per_month" } });
    const { breaker } = decideExhaustion(event, state());
    assert.deepEqual(
      [breaker?.scope, breaker?.scopeId, breaker?.until?.toISOString()],
      ["repo", "octo-org/widgets", "2026-04-01T00:00:00.000Z"],
    );
    assert.equal(breaker?.scope === "repo" && breaker.threadKey, "octo-org/widgets#7");
  });

  it("runner budget: fail over, else pause until reset", () => {
    const event = budget({ scope: "runner", window: { kind: "per_day" }, unit: "cost_usd" });
    assert.equal(
      decideExhaustion(event, state({ roleFailover: ["local"] })).action.kind,
      "failover",
    );
    const paused = decideExhaustion(event, state());
    assert.deepEqual([paused.breaker?.scope, paused.breaker?.scopeId], ["runner", "hosted"]);
  });
});

describe("decideExhaustion: configured steps", () => {
  const usage = provider("usage-exhausted");

  it("uses a step's own runner list in order", () => {
    const config = cfg({
      "provider.usage-exhausted": [{ do: "failover", runners: ["spare", "local"] }],
    });
    const decision = decideExhaustion(usage, state({ roleFailover: ["local"] }), config);
    assert.deepEqual(decision.action, { kind: "failover", toRunner: "spare" });
  });

  it("downgrades once, then moves to the next step", () => {
    const config = cfg({
      "provider.usage-exhausted": [{ do: "downgrade", model: "small-model", effort: "low" }, STOP],
    });
    const first = decideExhaustion(usage, state(), config);
    assert.deepEqual(first.action, { kind: "downgrade", model: "small-model", effort: "low" });
    assert.deepEqual(first.notify, { ...LOG, event: "assignment.downgrade" });
    assert.equal(decideExhaustion(usage, state({ downgraded: true }), config).action.kind, "stop");
  });

  it("pauses a review role instead of downgrading it", () => {
    const config = cfg({
      "provider.usage-exhausted": [{ do: "downgrade", model: "small-model" }, RESET],
    });
    const decision = decideExhaustion(usage, state({ downgradeAllowed: false }), config);
    assert.equal(decision.action.kind, "pause");
  });

  it("does not downgrade for auth or outdated, nor with an empty downgrade", () => {
    const steps: ExhaustionStep[] = [{ do: "downgrade", effort: "low" }, STOP];
    const auth = decideExhaustion(provider("auth"), state(), cfg({ "provider.auth": steps }));
    assert.equal(auth.action.kind, "stop");
    const old = decideExhaustion(
      provider("outdated"),
      state(),
      cfg({ "provider.outdated": steps }),
    );
    assert.equal(old.action.kind, "stop");
    const empty = cfg({ "budget.thread": [{ do: "downgrade" }, MANUAL] });
    assert.equal(decideExhaustion(budget(), state(), empty).action.kind, "pause");
  });

  it("downgrades on a budget event and omits unset fields", () => {
    const config = cfg({ "budget.thread": [{ do: "downgrade", effort: "low" }] });
    assert.deepEqual(decideExhaustion(budget(), state(), config).action, {
      kind: "downgrade",
      effort: "low",
    });
  });

  it("pauses for a fixed duration, for budgets and providers alike", () => {
    const step: ExhaustionStep[] = [{ do: "pause", until: { kind: "duration", ms: 3_600_000 } }];
    for (const [event, key] of [
      [budget(), "budget.thread"],
      [usage, "provider.usage-exhausted"],
    ] as const) {
      const decision = decideExhaustion(event, state(), cfg({ [key]: step }));
      assert.equal(decision.breaker?.until?.toISOString(), "2026-03-15T14:45:00.000Z");
      assert.equal(decision.breaker?.nextProbeAt, null);
      assert.equal(decision.notify.webhook, true);
    }
  });

  it("falls through to stop when a pause cannot apply", () => {
    // A per-pull-request budget never resets, and a single run cannot be paused.
    const never = decideExhaustion(budget(), state(), cfg({ "budget.thread": [RESET] }));
    assert.equal(never.action.kind, "stop");
    const run = budget({ scope: "run", window: { kind: "per_run" } });
    assert.equal(
      decideExhaustion(run, state(), cfg({ "budget.run": [MANUAL] })).action.kind,
      "stop",
    );
  });

  it("stops when the list is empty or nothing applies: never a silent continue", () => {
    const empty = decideExhaustion(usage, state(), cfg({ "provider.usage-exhausted": [] }));
    assert.deepEqual(empty.action, {
      kind: "stop",
      scope: "runner",
      scopeId: "hosted",
      reason: "provider-usage-exhausted",
    });
    assert.equal(empty.notify.audience, "operator");
    const none = decideExhaustion(
      provider("auth"),
      state(),
      cfg({ "provider.auth": [{ do: "failover" }] }),
    );
    assert.equal(none.action.kind, "stop");
  });

  it("takes the first applicable step, in order", () => {
    const config = cfg({ "provider.usage-exhausted": [STOP, { do: "failover" }] });
    const decision = decideExhaustion(usage, state({ roleFailover: ["local"] }), config);
    assert.equal(decision.action.kind, "stop");
  });
});

describe("notices", () => {
  it("gives one notice key per scope and window, shared by every rule of that scope", () => {
    const a = decideExhaustion(budget({ id: "a" }), state());
    const b = decideExhaustion(budget({ id: "b", unit: "agent_runs" }), state());
    assert.equal(a.notify.key, b.notify.key);
    const day1 = decideExhaustion(provider("usage-exhausted"), state());
    const sameDay = decideExhaustion(
      provider("usage-exhausted"),
      state({ now: at("2026-03-15T23:00:00Z") }),
    );
    assert.equal(day1.notify.key, sameDay.notify.key);
    const day2 = decideExhaustion(
      provider("usage-exhausted"),
      state({ now: at("2026-03-16T00:00:01Z") }),
    );
    assert.notEqual(day1.notify.key, day2.notify.key);
  });

  it("always announces a breaker opened by hand", () => {
    const a = manualBreakerNotify({ scope: "global", scopeId: "" }, NOW);
    const b = manualBreakerNotify({ scope: "global", scopeId: "" }, at("2026-03-15T13:45:01Z"));
    assert.deepEqual(a, {
      audience: "operator",
      event: "breaker.opened",
      key: "exhausted:global:manual:2026-03-15T13:45:00.000Z",
      webhook: false,
    });
    assert.notEqual(a.key, b.key);
  });

  it("warns the thread for thread budgets and the operator for wider ones", () => {
    assert.deepEqual(warningNotify(line({}, 900)), {
      audience: "thread",
      event: "budget.warning",
      key: "budget:pr-tokens:thread:octo-org/widgets#7:pr:soft",
      webhook: false,
    });
    const global = line({ scope: "global", window: { kind: "per_day" } }, 900);
    assert.equal(warningNotify(global, { webhook: true }).audience, "operator");
    assert.equal(warningNotify(global, { webhook: true }).webhook, true);
  });

  it("says what ran out, what was preserved and how to resume", () => {
    const facts = { workPreserved: true, reviewTag: "bot:review" };
    const event = budget();
    const stop = describeExhaustion(event, decideExhaustion(event, state()), facts);
    assert.match(stop.what, /Budget "pr-tokens" \(tokens, per_pr\) is used up: 1000 of 1000 /u);
    assert.match(stop.why, /were saved and will be offered to the next run/u);
    assert.equal(stop.actions.length, 1);
    assert.match(stop.actions[0] ?? "", /Raise or remove the budget "pr-tokens".*`bot:review`/u);

    const auth = provider("auth");
    const manual = describeExhaustion(auth, decideExhaustion(auth, state()), {
      ...facts,
      workPreserved: false,
    });
    assert.match(manual.what, /Runner "hosted" reported auth\./u);
    assert.match(manual.why, /No unsaved work/u);
    assert.match(manual.actions[0] ?? "", /operator must restore runner "hosted"/u);

    const timed = provider("usage-exhausted", at("2026-03-15T18:00:00Z"));
    const auto = describeExhaustion(timed, decideExhaustion(timed, state()), facts);
    assert.match(auto.actions[0] ?? "", /resumes automatically after 2026-03-15T18:00:00\.000Z/u);
    const unknown = provider("usage-exhausted");
    const probed = describeExhaustion(unknown, decideExhaustion(unknown, state()), facts);
    assert.match(probed.actions[0] ?? "", /periodic check/u);

    const global = budget({ scope: "global", window: { kind: "per_pr" }, id: "cap" });
    const held = decideExhaustion(global, state(), cfg({ "budget.global": [MANUAL] }));
    assert.match(
      describeExhaustion(global, held, facts).actions[0] ?? "",
      /raise the budget "cap" or resume/u,
    );
  });
});
