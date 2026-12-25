import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type {
  ChecksConfig,
  ChecksReaction,
  ChecksVerdict,
  RawCheck,
} from "../../../src/pipeline/checks/index.js";
import { checksVerdict, decideReaction } from "../../../src/pipeline/checks/index.js";
import { CI, CONFIG, done, HEAD, ok, OTHER_HEAD, UNREADABLE } from "./fixtures.js";

const NOW = new Date("2026-03-01T10:00:00Z");
const LATER = new Date("2026-03-01T10:30:00Z");
const config: ChecksConfig = { ...CONFIG, flaky: ["e2e"] };

function verdictOf(runs: readonly RawCheck[], required: readonly string[]): ChecksVerdict {
  return checksVerdict(
    ok(runs),
    ok({ entries: required.map((name) => ({ name, sourceId: CI })) }),
    HEAD,
    config,
  );
}

interface Extra {
  readonly logs?: Readonly<Record<string, string>>;
  readonly reruns?: Readonly<Record<string, number>>;
  readonly canRerun?: boolean;
  readonly late?: boolean;
  readonly config?: ChecksConfig;
}

function react(verdict: ChecksVerdict, extra: Extra = {}): ChecksReaction {
  return decideReaction({
    verdict,
    logs: new Map(Object.entries(extra.logs ?? {})),
    reruns: new Map(Object.entries(extra.reruns ?? {})),
    canRerun: extra.canRerun ?? true,
    deadline: { head: HEAD, at: LATER },
    now: extra.late === true ? LATER : NOW,
    config: extra.config ?? config,
  });
}

function blockReason(reaction: ChecksReaction): string {
  assert.equal(reaction.kind, "block");
  assert.ok(reaction.kind === "block");
  assert.ok(reaction.message.length > 0);
  assert.ok(reaction.actions.length > 0, "a block always says what a human can do");
  return reaction.reason;
}

describe("decideReaction", () => {
  it("proceeds only on green", () => {
    assert.deepEqual(react(verdictOf([done("build", "success")], ["build"])), {
      kind: "proceed",
      head: HEAD,
    });
  });

  it("waits for pending checks until the deadline, resuming on an event", () => {
    const reaction = react(
      verdictOf([{ name: "build", status: "in_progress", headSha: HEAD, sourceId: CI }], ["build"]),
    );
    assert.deepEqual(reaction, {
      kind: "wait",
      head: HEAD,
      reason: "checks-pending",
      until: LATER,
      recheck: "on-event",
    });
  });

  it("blocks pending checks once the deadline has passed", () => {
    const reaction = react(
      verdictOf([{ name: "build", status: "queued", headSha: HEAD, sourceId: CI }], ["build"]),
      {
        late: true,
      },
    );
    assert.equal(blockReason(reaction), "checks-timeout");
    assert.deepEqual(reaction.kind === "block" ? reaction.checks : [], ["build"]);
  });

  it("blocks a check that has been queued past the stuck limit, before the deadline", () => {
    const old = new Date(NOW.getTime() - config.stuckAfterMs).toISOString();
    const fresh = new Date(NOW.getTime() - config.stuckAfterMs + 1).toISOString();
    const stuck: RawCheck = {
      name: "build",
      status: "queued",
      headSha: HEAD,
      sourceId: CI,
      createdAt: old,
    };
    const fine: RawCheck = {
      name: "lint",
      status: "in_progress",
      headSha: HEAD,
      sourceId: CI,
      createdAt: fresh,
    };
    const reaction = react(verdictOf([stuck, fine], ["build", "lint"]));
    assert.equal(blockReason(reaction), "checks-stuck");
    assert.deepEqual(reaction.kind === "block" ? reaction.checks : [], ["build"]);
    assert.equal(react(verdictOf([fine], ["lint"])).kind, "wait");
  });

  it("a check of unknown age is not called stuck; the deadline bounds it", () => {
    const unknown: RawCheck = {
      name: "build",
      status: "queued",
      headSha: HEAD,
      sourceId: CI,
      createdAt: "not a date",
    };
    assert.equal(react(verdictOf([unknown], ["build"])).kind, "wait");
    assert.equal(
      blockReason(react(verdictOf([unknown], ["build"]), { late: true })),
      "checks-timeout",
    );
  });

  it("waits for missing checks, then blocks at the deadline", () => {
    const verdict = verdictOf([], ["build"]);
    assert.equal(react(verdict).kind, "wait");
    assert.equal(blockReason(react(verdict, { late: true })), "checks-missing");
  });

  it("blocks at once when no checks are configured: waiting cannot help", () => {
    assert.equal(blockReason(react(verdictOf([], []))), "no-checks-configured");
  });

  it("polls an unreadable verdict, then blocks at the deadline; it never proceeds", () => {
    const verdict = checksVerdict(
      UNREADABLE,
      ok({ entries: [{ name: "build", sourceId: CI }] }),
      HEAD,
      config,
    );
    const early = react(verdict);
    assert.equal(early.kind, "wait");
    assert.equal(early.kind === "wait" ? early.recheck : "", "poll");
    assert.equal(blockReason(react(verdict, { late: true })), "checks-unreadable");
  });

  it("refuses to act on a verdict for a different head than the deadline's", () => {
    const verdict = checksVerdict(
      ok([done("build", "success")]),
      ok({ entries: [{ name: "build", sourceId: CI }] }),
      OTHER_HEAD,
      config,
    );
    assert.equal(blockReason(react(verdict)), "checks-head-mismatch");
  });

  describe("red", () => {
    it("hands a real failure to the fixer with only that job's trimmed log", () => {
      const log = [
        "setup",
        ...Array.from({ length: 300 }, (_, i) => `ok ${String(i)}`),
        "error: expected 1, got 2",
      ].join("\r\n");
      const reaction = react(
        verdictOf([done("build", "failure"), done("lint", "success")], ["build", "lint"]),
        { logs: { build: log, lint: "all fine" } },
      );
      assert.equal(reaction.kind, "hand-to-fixer");
      assert.ok(reaction.kind === "hand-to-fixer");
      assert.equal(reaction.failures.length, 1);
      const failure = reaction.failures[0];
      assert.equal(failure?.name, "build");
      assert.equal(failure?.class, "real");
      assert.equal(failure?.log?.truncated, true);
      assert.ok(failure?.log?.text.includes("error: expected 1, got 2"));
      assert.ok((failure?.log?.text.split("\n").length ?? 0) < 20);
    });

    it("hands over a failure without a log as a null log", () => {
      const reaction = react(verdictOf([done("build", "failure")], ["build"]));
      assert.deepEqual(reaction, {
        kind: "hand-to-fixer",
        head: HEAD,
        failures: [{ name: "build", class: "real", log: null }],
      });
    });

    it("blocks a real failure when fixing check failures is turned off", () => {
      const reaction = react(verdictOf([done("build", "failure")], ["build"]), {
        config: { ...config, onFailure: "block" },
      });
      assert.equal(blockReason(reaction), "checks-failed");
    });

    const rerunnable: readonly (readonly [string, RawCheck, Readonly<Record<string, string>>])[] = [
      ["cancelled", done("build", "cancelled"), {}],
      ["timed-out", done("build", "timed_out"), {}],
      ["infrastructure", done("build", "failure"), { build: "Runner lost" }],
    ];
    for (const [cls, raw, logs] of rerunnable) {
      it(`re-runs a ${cls} check up to the limit, then blocks`, () => {
        const verdict = verdictOf([{ ...raw, pipelineId: "p1" }], ["build"]);
        assert.deepEqual(react(verdict, { logs }), {
          kind: "rerun",
          head: HEAD,
          reason: "checks-rerun",
          checks: [{ name: "build", pipelineId: "p1", class: cls, attempt: 1 }],
        });
        const second = react(verdict, { logs, reruns: { build: 1 } });
        assert.equal(second.kind === "rerun" ? second.checks[0]?.attempt : 0, 2);
        assert.equal(
          blockReason(react(verdict, { logs, reruns: { build: 2 } })),
          "checks-rerun-exhausted",
        );
      });

      it(`blocks a ${cls} check when the forge cannot re-run`, () => {
        const verdict = verdictOf([raw], ["build"]);
        assert.equal(
          blockReason(react(verdict, { logs, canRerun: false })),
          "checks-rerun-unavailable",
        );
      });
    }

    it("never re-runs when the limit is zero", () => {
      const reaction = react(verdictOf([done("build", "cancelled")], ["build"]), {
        config: { ...config, maxInfrastructureReruns: 0 },
      });
      assert.equal(blockReason(reaction), "checks-rerun-exhausted");
    });

    it("re-runs a flaky check once, then believes the failure", () => {
      const verdict = verdictOf([done("e2e", "failure")], ["e2e"]);
      const first = react(verdict);
      assert.equal(first.kind, "rerun");
      assert.equal(first.kind === "rerun" ? first.checks[0]?.class : "", "flaky");
      const second = react(verdict, { reruns: { e2e: 1 } });
      assert.equal(second.kind, "hand-to-fixer");
      assert.equal(react(verdict, { canRerun: false }).kind, "hand-to-fixer");
    });

    it("blocks a check that needs a person, without a re-run or a fixer", () => {
      const reaction = react(verdictOf([done("build", "action_required")], ["build"]));
      assert.equal(blockReason(reaction), "checks-need-human");
    });

    it("a real failure goes to the fixer even when another check could be re-run", () => {
      const reaction = react(
        verdictOf(
          [done("build", "failure"), done("e2e", "failure"), done("lint", "cancelled")],
          ["build", "e2e", "lint"],
        ),
      );
      assert.ok(reaction.kind === "hand-to-fixer");
      assert.deepEqual(
        reaction.failures.map((f) => f.name),
        ["build"],
      );
    });

    it("blocks rather than re-run when one check has used up its re-runs", () => {
      const reaction = react(
        verdictOf([done("build", "cancelled"), done("lint", "cancelled")], ["build", "lint"]),
        { reruns: { build: 2 } },
      );
      assert.equal(blockReason(reaction), "checks-rerun-exhausted");
      assert.deepEqual(reaction.kind === "block" ? reaction.checks : [], ["build"]);
    });

    it("a failure is acted on at once, even past the deadline", () => {
      const reaction = react(verdictOf([done("build", "failure")], ["build"]), { late: true });
      assert.equal(reaction.kind, "hand-to-fixer");
    });

    it("a check named like an object member is looked up safely", () => {
      const reaction = react(verdictOf([done("constructor", "failure")], ["constructor"]));
      assert.deepEqual(reaction.kind === "hand-to-fixer" ? reaction.failures : [], [
        { name: "constructor", class: "real", log: null },
      ]);
    });
  });
});
