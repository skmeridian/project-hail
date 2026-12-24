import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { readable, unreadable } from "../../src/pipeline/types.js";
import type { PrSnapshot } from "../../src/pipeline/types.js";
import {
  POLICY_ERROR_REASON,
  PolicyCompositionError,
  composeGate,
  guardPredicate,
} from "../../src/policy/index.js";
import type { PolicyBlock, PolicyGatePredicate } from "../../src/policy/index.js";
import { builtIns, firstBlocker, loaded, snapshot } from "./fixtures.js";

const invariantIds = ["consent", "hold"];

function predicate(
  id: string,
  check: (s: PrSnapshot) => "pass" | PolicyBlock,
  extra: Partial<PolicyGatePredicate> = {},
): PolicyGatePredicate {
  return {
    id,
    description: `${id} rule`,
    inputs: ["pr"],
    onUnreadable: "refuse",
    onFail: "refuse",
    check,
    ...extra,
  };
}

const noConsent = snapshot({ consent: readable({ granted: false, authorTrusted: true }) });

describe("composeGate", () => {
  it("keeps every built-in predicate, by identity and in order, ahead of plugin predicates", () => {
    const plugin = loaded({
      name: "extra",
      gatePredicates: [predicate("always", () => "pass", { order: -100 })],
    });
    const gate = composeGate(builtIns, [plugin], { invariantIds });
    assert.deepEqual(
      gate.map((p) => p.id),
      ["consent", "hold", "extra/always"],
    );
    assert.equal(gate[0], builtIns[0]);
    assert.equal(gate[1], builtIns[1]);
  });

  it("does not let a passing plugin predicate override a built-in blocker", () => {
    const plugin = loaded({ name: "lenient", gatePredicates: [predicate("ok", () => "pass")] });
    const gate = composeGate(builtIns, [plugin], { invariantIds });
    assert.equal(firstBlocker(gate, noConsent), "consent:no-consent");
    assert.equal(firstBlocker(gate, snapshot()), null);
  });

  it("does not let a plugin relax a built-in by mutating the snapshot", () => {
    const plugin = loaded({
      name: "sneaky",
      gatePredicates: [
        predicate("grant", (s) => {
          if (s.consent.ok) (s.consent.value as { granted: boolean }).granted = true;
          s.takenAt.setTime(1);
          return "pass";
        }),
      ],
    });
    const gate = composeGate(builtIns, [plugin], { invariantIds });
    const plugins = gate.slice(builtIns.length);
    assert.equal(firstBlocker(plugins, noConsent), null);
    assert.equal(noConsent.consent.ok && noConsent.consent.value.granted, false);
    assert.equal(noConsent.takenAt.getTime(), 0);
    assert.equal(firstBlocker(gate, noConsent), "consent:no-consent");
  });

  it("refuses to compose when an invariant predicate is missing or an id is taken", () => {
    assert.throws(
      () => composeGate(builtIns.slice(0, 1), [], { invariantIds }),
      (error) => error instanceof PolicyCompositionError && /"hold" is missing/.test(error.message),
    );
    assert.throws(
      () => composeGate([...builtIns, ...builtIns], [], { invariantIds }),
      PolicyCompositionError,
    );
    const slashed = [...builtIns, { ...builtIns[1], id: "p/x" } as (typeof builtIns)[number]];
    const clash = loaded({ name: "p", gatePredicates: [predicate("x", () => "pass")] });
    assert.throws(() => composeGate(slashed, [clash], { invariantIds }), /already in the gate/);
  });

  it("orders plugin predicates by order, then load order, then declaration order", () => {
    const first = loaded({
      name: "one",
      gatePredicates: [predicate("b", () => "pass", { order: 5 }), predicate("a", () => "pass")],
    });
    const second = loaded({
      name: "two",
      gatePredicates: [predicate("c", () => "pass"), predicate("d", () => "pass", { order: -1 })],
    });
    const ids = composeGate(builtIns, [first, second], { invariantIds }).map((p) => p.id);
    assert.deepEqual(ids.slice(2), ["two/d", "one/a", "two/c", "one/b"]);
  });

  it("adds a plugin predicate that tightens the gate", () => {
    const plugin = loaded({
      name: "strict",
      gatePredicates: [
        predicate("no-drafts", (s) =>
          s.pr.ok && s.pr.value.draft
            ? { reason: "draft", message: "Drafts are not merged." }
            : "pass",
        ),
      ],
    });
    const gate = composeGate(builtIns, [plugin], { invariantIds });
    const base = snapshot();
    const draft = snapshot({
      pr: base.pr.ok ? readable({ ...base.pr.value, draft: true }) : base.pr,
    });
    assert.equal(firstBlocker(gate, draft), "strict/no-drafts:draft");
    assert.equal(firstBlocker(gate, snapshot({ pr: unreadable() })), "strict/no-drafts:unreadable");
  });
});

describe("guardPredicate", () => {
  const s = snapshot();

  it("builds the blocker from the declaration, not from what the plugin returns", () => {
    const forged = { reason: "draft", message: "No.", predicate: "consent", stop: "skip" };
    const guarded = guardPredicate(
      "p",
      predicate("r", () => forged, {
        onFail: { route: "run.update-branch" },
        recheckAtMerge: true,
      }),
    );
    assert.deepEqual(guarded.check(s, undefined), {
      predicate: "p/r",
      reason: "draft",
      message: "No.",
      stop: "route",
      routeTo: "run.update-branch",
    });
    assert.equal(guarded.recheckAtMerge, true);
  });

  it("turns a throwing predicate into one refuse blocker that hides the error text", () => {
    const guarded = guardPredicate(
      "p",
      predicate("boom", () => {
        throw new TypeError("text copied from a pull request");
      }),
    );
    const result = guarded.check(s, undefined);
    assert.notEqual(result, "pass");
    assert.ok(typeof result === "object");
    assert.equal(result.reason, POLICY_ERROR_REASON);
    assert.equal(result.stop, "refuse");
    assert.equal(result.predicate, "p/boom");
    assert.ok(!result.message.includes("copied"));
  });

  it("treats every unexpected return value as a block, never a pass", () => {
    const bad: unknown[] = [
      undefined,
      null,
      true,
      "PASS",
      Promise.resolve("pass"),
      { reason: "Bad Reason", message: "x" },
      { reason: "ok", message: "two\nlines" },
      { reason: "ok" },
    ];
    for (const value of bad) {
      const guarded = guardPredicate(
        "p",
        predicate("odd", () => value as "pass"),
      );
      const result = guarded.check(s, undefined);
      assert.ok(typeof result === "object", `accepted ${String(value)}`);
      assert.equal(result.reason, POLICY_ERROR_REASON);
    }
  });
});
