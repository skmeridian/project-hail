import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  backoffSeconds,
  decideAfterError,
  isLastAttempt,
  DEFAULT_RETRY_POLICY,
  errorText,
  MAX_ERROR_TEXT,
} from "../../src/core/retry.js";
import {
  AccountBusyError,
  LeaseLostError,
  RateLimitedError,
  RepositoryNotListedError,
  RunnersPausedError,
  SupersededError,
  TransientError,
} from "../../src/core/types.js";

const now = new Date("2026-03-01T12:00:00.000Z");
const fresh = { attempt: 1, ageFrom: now, now };

describe("backoffSeconds", () => {
  it("grows by 45 s per attempt and stops at 300 s", () => {
    assert.deepEqual(
      [1, 2, 3, 6, 7, 50].map((attempt) => backoffSeconds(attempt)),
      [45, 90, 135, 270, 300, 300],
    );
  });

  it("treats a nonsensical attempt as the first", () => {
    assert.equal(backoffSeconds(0), 45);
    assert.equal(backoffSeconds(-3), 45);
  });
});

describe("errorText", () => {
  it("redacts secrets and bounds the length", () => {
    const text = errorText(new Error(`push failed: https://bot:hunter2secret@example.com/x`));
    assert.ok(!text.includes("hunter2secret"));
    assert.ok(text.includes("[REDACTED:url-credentials]"));
    assert.ok(errorText(new Error("x".repeat(5000))).length <= MAX_ERROR_TEXT + 3);
  });

  it("never echoes a thrown non-error object", () => {
    assert.equal(errorText({ password: "value" }), "non-error value thrown");
  });
});

describe("isLastAttempt", () => {
  it("is the attempt whose transient failure is terminal, for a plain step and for an agent's", () => {
    for (const agentStep of [false, true]) {
      for (let attempt = 1; attempt <= 7; attempt += 1) {
        const { action } = decideAfterError(new TransientError("x"), {
          ...{ ...fresh, attempt, agentStep },
        });
        assert.equal(isLastAttempt({ attempt, agentStep }), action === "fail");
      }
    }
  });
});

describe("decideAfterError", () => {
  it("fails an unclassified error at once, however few attempts were spent", () => {
    const decision = decideAfterError(new Error("boom"), fresh);
    assert.equal(decision.action, "fail");
    assert.equal(decision.action === "fail" && decision.outcome.reason, "handler-error");
  });

  it("does not believe a message that merely sounds transient", () => {
    assert.equal(decideAfterError(new Error("ECONNRESET, please retry"), fresh).action, "fail");
  });

  it("retries a transient error with backoff while under the attempt limit", () => {
    assert.deepEqual(decideAfterError(new TransientError("db busy"), { ...fresh, attempt: 3 }), {
      action: "retry",
      delaySeconds: 135,
      error: "TransientError: db busy",
    });
  });

  it("fails a transient error on the last attempt", () => {
    const decision = decideAfterError(new TransientError("db busy"), { ...fresh, attempt: 6 });
    assert.equal(decision.action, "fail");
    assert.equal(decision.action === "fail" && decision.outcome.reason, "retries-exhausted");
  });

  it("a transient error may name the reason its last attempt ends with", () => {
    const error = new TransientError("unread", { spentReason: "switch-unread" });
    assert.equal(decideAfterError(error, { ...fresh, attempt: 5 }).action, "retry");
    const last = decideAfterError(error, { ...fresh, attempt: 6 });
    assert.equal(last.action === "fail" && last.outcome.reason, "switch-unread");
  });

  it("re-queues a rate-limited job past the reset and refunds the attempt", () => {
    const resetAt = new Date(now.getTime() + 90_000);
    const decision = decideAfterError(new RateLimitedError("slow down", resetAt), {
      ...fresh,
      attempt: 6,
    });
    assert.deepEqual(decision, {
      action: "requeue",
      availableAt: resetAt,
      reason: "rate-limited",
      error: "RateLimitedError: slow down",
    });
  });

  it("clamps a reset time in the past or far in the future", () => {
    const past = decideAfterError(new RateLimitedError("x", new Date(0)), fresh);
    assert.equal(
      past.action === "requeue" && past.availableAt.getTime(),
      now.getTime() + DEFAULT_RETRY_POLICY.minNotNowDelaySeconds * 1000,
    );
    const far = decideAfterError(new RateLimitedError("x", new Date("2099-01-01")), fresh);
    assert.equal(
      far.action === "requeue" && far.availableAt.getTime(),
      now.getTime() + DEFAULT_RETRY_POLICY.maxNotNowDelaySeconds * 1000,
    );
  });

  it("re-queues a paused job for 30 minutes when no resume time is known", () => {
    const decision = decideAfterError(new RunnersPausedError("all paused"), fresh);
    assert.equal(decision.action, "requeue");
    assert.equal(decision.action === "requeue" && decision.reason, "runners-paused");
    assert.equal(
      decision.action === "requeue" && decision.availableAt.getTime(),
      now.getTime() + 30 * 60 * 1000,
    );
  });

  it("names what a job waits for when that is not a pause", () => {
    const at = new Date(now.getTime() + 60_000);
    const busy = decideAfterError(new AccountBusyError("in use", at), fresh);
    assert.equal(busy.action === "requeue" && busy.reason, "account-busy");
    assert.equal(busy.action === "requeue" && busy.availableAt.getTime(), at.getTime());
    const odd = { retryClass: "paused", waitReason: "Not a code; really" };
    const decision = decideAfterError(odd, fresh);
    assert.equal(decision.action === "requeue" && decision.reason, "runners-paused");
  });

  it("a wait that names its own end counts against no bound before it, and against all after it", () => {
    const old = new Date(0);
    const input = { attempt: 6, ageFrom: old, now, notNowCount: 9_999 };
    const until = (ms: number) =>
      decideAfterError(
        new RepositoryNotListedError(
          new Date(now.getTime() + 300_000),
          new Date(now.getTime() + ms),
        ),
        input,
      );
    const waiting = until(1);
    assert.equal(waiting.action === "requeue" && waiting.uncounted, true);
    assert.equal(waiting.action === "requeue" && waiting.reason, "repository-not-listed");
    assert.equal(until(0).action, "fail");
  });

  it("stops refunding once the job is older than the not-now budget", () => {
    const old = new Date(now.getTime() - DEFAULT_RETRY_POLICY.notNowBudgetSeconds * 1000);
    const spent = decideAfterError(new RunnersPausedError("paused"), {
      attempt: 2,
      ageFrom: old,
      now,
    });
    assert.equal(spent.action, "retry");
    const last = decideAfterError(new RunnersPausedError("paused"), {
      attempt: 6,
      ageFrom: old,
      now,
    });
    assert.equal(last.action === "fail" && last.outcome.reason, "runners-paused-too-long");
  });

  it("lets a job wait for a budget to open again, however old it is and however often it waited", () => {
    const month = 31 * 24 * 3600 * 1000;
    const opens = new Date(now.getTime() + 60_000);
    const input = { attempt: 6, ageFrom: new Date(now.getTime() - month), now, notNowCount: 500 };
    const budget = new RunnersPausedError("used up", opens, { untilReset: true });
    const decision = decideAfterError(budget, input);
    assert.equal(decision.action, "requeue");
    assert.equal(decision.action === "requeue" && decision.availableAt.getTime(), opens.getTime());
    // Without a time at which it opens it is a pause like any other.
    const endless = new RunnersPausedError("used up", undefined, { untilReset: true });
    assert.equal(decideAfterError(endless, input).action, "fail");
  });

  it("stops refunding once the scope used up its counted re-queues", () => {
    const max = DEFAULT_RETRY_POLICY.maxNotNowRequeues;
    const resetAt = new Date(now.getTime() + 60_000);
    const within = decideAfterError(new RateLimitedError("x", resetAt), {
      ...fresh,
      notNowCount: max,
    });
    assert.equal(within.action, "requeue");
    const over = decideAfterError(new RateLimitedError("x", resetAt), {
      ...fresh,
      notNowCount: max + 1,
    });
    assert.equal(over.action, "retry");
  });

  it("ends a superseded job quietly and writes nothing for a lost lease", () => {
    const superseded = decideAfterError(new SupersededError(), fresh);
    assert.equal(superseded.action === "superseded" && superseded.outcome.kind, "superseded");
    assert.deepEqual(decideAfterError(new LeaseLostError(), fresh), { action: "lease-lost" });
  });

  it("classifies a foreign error by its declared retry class", () => {
    const foreign = Object.assign(new Error("502 from the code host"), { retryClass: "transient" });
    assert.equal(decideAfterError(foreign, fresh).action, "retry");
  });
});

describe("decideAfterError for an agent step", () => {
  const agent = { ...fresh, agentStep: true };

  it("allows one automatic retry, then fails", () => {
    assert.equal(decideAfterError(new TransientError("runner crashed"), agent).action, "retry");
    const second = decideAfterError(new TransientError("runner crashed"), { ...agent, attempt: 2 });
    assert.equal(second.action, "fail");
    assert.equal(second.action === "fail" && second.outcome.reason, "retries-exhausted");
    // The same second attempt of a step that runs no agent is still retried.
    assert.equal(
      decideAfterError(new TransientError("db busy"), { ...fresh, attempt: 2 }).action,
      "retry",
    );
  });

  it("never lets the agent bound exceed the general one", () => {
    const policy = { ...DEFAULT_RETRY_POLICY, maxAttempts: 1, maxAgentAttempts: 5 };
    assert.equal(decideAfterError(new TransientError("x"), agent, policy).action, "fail");
    const zero = { ...DEFAULT_RETRY_POLICY, maxAgentAttempts: 0 };
    assert.equal(decideAfterError(new TransientError("x"), agent, zero).action, "fail");
  });

  it("still refunds a rate-limited agent step", () => {
    const limited = new RateLimitedError("slow down", new Date(now.getTime() + 60_000));
    assert.equal(decideAfterError(limited, { ...agent, attempt: 2 }).action, "requeue");
  });
});
