import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { readable, unreadable } from "../../src/pipeline/types.js";
import type { Notice, PrSnapshot } from "../../src/pipeline/types.js";
import {
  POLICY_ERROR_REASON,
  applyNoticeTemplates,
  faultBlocker,
  reviewLimits,
  riskyChangePredicate,
  riskyChanges,
  skipDecision,
} from "../../src/policy/index.js";
import type { PolicyDefinition } from "../../src/policy/index.js";
import { HEAD, approvalBy, files, firstBlocker, loaded, rolesOf, snapshot } from "./fixtures.js";

const s = snapshot();
const boom = (): never => {
  throw new Error("broken rule");
};

function policy(definition: Omit<PolicyDefinition, "name">, name = "p") {
  return loaded({ name, ...definition });
}

describe("reviewLimits", () => {
  const rules = policy({
    reviewRules: [
      { id: "more", description: "d", apply: () => ({ maxRounds: 50 }) },
      {
        id: "docs",
        description: "d",
        apply: ({ files: f }) => (f.length === 1 ? { maxRounds: 1 } : null),
      },
      { id: "two", description: "d", apply: () => ({ maxRounds: 2 }) },
    ],
  });

  it("only ever lowers the configured limit", () => {
    const many = reviewLimits([rules], 3, s, readable(files("a", "b")));
    assert.deepEqual(many.value, { maxRounds: 2, tightenedBy: ["p/two"] });
    const one = reviewLimits([rules], 3, s, readable(files("a")));
    assert.deepEqual(one.value, { maxRounds: 1, tightenedBy: ["p/docs"] });
    assert.deepEqual(one.faults, []);
  });

  it("keeps the configured limit when files are unreadable and reports faulty rules", () => {
    assert.equal(reviewLimits([rules], 3, s, unreadable()).value.maxRounds, 3);
    const faulty = policy({
      reviewRules: [
        { id: "boom", description: "d", apply: boom },
        { id: "zero", description: "d", apply: () => ({ maxRounds: 0 }) },
      ],
    });
    const result = reviewLimits([faulty], 3, s, readable(files("a")));
    assert.equal(result.value.maxRounds, 3);
    assert.deepEqual(
      result.faults.map((fault) => fault.rule),
      ["p/boom", "p/zero"],
    );
    const blocker = faultBlocker(result.faults);
    assert.equal(blocker?.reason, POLICY_ERROR_REASON);
    assert.equal(blocker?.stop, "refuse");
    assert.ok(!blocker?.message.includes("broken rule"));
    assert.equal(faultBlocker([]), null);
  });
});

describe("skipDecision", () => {
  const skipper = policy({
    skipRules: [
      { id: "ext", description: "d", stage: "external-review", skip: () => true },
      {
        id: "docs",
        description: "d",
        stage: "internal-review",
        skip: ({ files: f }) => f.length === 1,
      },
    ],
  });

  it("skips with the deciding rule as the reason, for the matching stage only", () => {
    assert.deepEqual(skipDecision([skipper], "internal-review", s, readable(files("a"))).value, {
      run: false,
      reason: "policy:p/docs",
    });
    assert.deepEqual(
      skipDecision([skipper], "internal-review", s, readable(files("a", "b"))).value,
      {
        run: true,
      },
    );
  });

  it("runs the model when files are unreadable or a rule is faulty", () => {
    assert.deepEqual(skipDecision([skipper], "internal-review", s, unreadable()).value, {
      run: true,
    });
    const faulty = policy(
      { skipRules: [{ id: "boom", description: "d", stage: "internal-review", skip: boom }] },
      "q",
    );
    const result = skipDecision([faulty, skipper], "internal-review", s, readable(files("a")));
    assert.deepEqual(result.value, { run: true });
    assert.deepEqual(result.faults, [{ rule: "q/boom", detail: "threw Error" }]);
  });
});

describe("riskyChanges", () => {
  const risky = policy({
    riskyChangeRules: [
      {
        id: "ci",
        description: "CI changed.",
        requires: "human-approval",
        matches: ({ files: f }) => f.some((file) => file.path.startsWith("ci/")),
      },
      { id: "note", description: "Noted.", requires: "finding", matches: () => true },
    ],
  });

  it("lists the rules that match", () => {
    const hits = riskyChanges([risky], s, readable(files("src/a.ts"))).value;
    assert.deepEqual(hits, [
      { rule: "p/note", description: "Noted.", requires: "finding", assumed: false },
    ]);
    assert.equal(riskyChanges([risky], s, readable(files("ci/build.yml"))).value.length, 2);
  });

  it("fails closed: unreadable files and faulty rules count as matches", () => {
    const blind = riskyChanges([risky], s, unreadable("rate-limited"));
    assert.deepEqual(
      blind.value.map((hit) => [hit.rule, hit.assumed]),
      [
        ["p/ci", true],
        ["p/note", true],
      ],
    );
    const faulty = policy({
      riskyChangeRules: [
        { id: "boom", description: "d", requires: "human-approval", matches: boom },
      ],
    });
    const result = riskyChanges([faulty], s, readable(files("a")));
    assert.equal(result.value[0]?.assumed, true);
    assert.equal(result.faults.length, 1);
  });
});

const BOTS = { ids: ["u-hail-bot[bot]"], logins: ["hail-bot[bot]"] };

describe("riskyChangePredicate", () => {
  const hit = {
    rule: "p/ci",
    description: "CI changed.",
    requires: "human-approval",
    assumed: false,
  } as const;
  const gate = [riskyChangePredicate([hit], BOTS)];
  const everybody = rolesOf(["bob", "alice", "carol", "Hail-Bot[bot]"]);
  const withApprovers = (...approvers: ReturnType<typeof approvalBy>[]) =>
    snapshot({
      approval: readable({ state: "approved", approvers }),
      approverRoles: readable(everybody),
    });

  it("passes only for a human approval of the current head", () => {
    assert.equal(firstBlocker(gate, withApprovers(approvalBy("bob", HEAD))), null);
    const blocked = "risky-change-approved:risky-change-unapproved";
    assert.equal(firstBlocker(gate, withApprovers()), blocked);
    assert.equal(firstBlocker(gate, withApprovers(approvalBy("bob", "b".repeat(40)))), blocked);
    assert.equal(firstBlocker(gate, withApprovers(approvalBy("bob"))), blocked);
    assert.equal(firstBlocker(gate, withApprovers(approvalBy("carol", HEAD, true))), blocked);
    assert.equal(firstBlocker(gate, withApprovers(approvalBy("Hail-Bot[bot]", HEAD))), blocked);
    assert.equal(firstBlocker(gate, withApprovers(approvalBy("alice", HEAD))), blocked, "author");
    assert.equal(
      firstBlocker(gate, snapshot({ approval: unreadable() })),
      "risky-change-approved:unreadable",
    );
  });

  it("counts nobody who may not approve a merge, and waits for a role that was not read", () => {
    const by = (approverRoles: PrSnapshot["approverRoles"]) =>
      riskyChangePredicate([hit], BOTS).check(
        {
          ...withApprovers(approvalBy("bob", HEAD)),
          approverRoles,
        },
        undefined,
      );
    const reasonOf = (answer: ReturnType<typeof by>) =>
      answer === "pass" ? answer : [answer.reason, answer.stop];
    assert.deepEqual(reasonOf(by(readable(rolesOf(["bob"], "no")))), [
      "risky-change-unapproved",
      "park",
    ]);
    const passing = rolesOf(["bob"], "unread").map((role) => ({ ...role, mayPass: true as const }));
    const holds = (answer: ReturnType<typeof by>) => answer === "pass" || !answer.holdsNobody;
    assert.equal(holds(by(readable(passing))), true, "a fault that passes keeps the place");
    assert.equal(holds(by(readable(rolesOf(["bob"], "unread")))), false, "a lasting one does not");
    for (const roles of [rolesOf(["bob"], "unread"), []]) {
      const answer = by(readable(roles));
      assert.deepEqual(reasonOf(answer), ["risky-change-approver-unread", "wait"]);
      assert.ok(answer !== "pass" && /Could not read the role/u.test(answer.message));
    }
  });

  it("passes when nothing requires an approval, and is re-checked at merge", () => {
    const finding = { ...hit, requires: "finding" } as const;
    assert.equal(firstBlocker([riskyChangePredicate([finding], BOTS)], s), null);
    assert.equal(gate[0]?.recheckAtMerge, true);
  });
});

describe("applyNoticeTemplates", () => {
  const notice: Notice = {
    kind: "gate-blocked",
    threadKey: "octo-org/widgets#7",
    head: HEAD,
    reason: "hold",
    what: "Merging stopped.",
    why: "A hold is set.",
    actions: ["Remove the hold marker."],
  };

  it("rewords and adds actions but never drops a built-in action", () => {
    const first = policy({ noticeTemplates: { hold: { why: "Held by policy.", actions: [] } } });
    const second = policy(
      { noticeTemplates: { hold: { why: "Ignored.", actions: ["Ask in the team channel."] } } },
      "q",
    );
    const result = applyNoticeTemplates(notice, [first, second]);
    assert.equal(result.why, "Held by policy.");
    assert.deepEqual(result.actions, ["Remove the hold marker.", "Ask in the team channel."]);
    assert.deepEqual(applyNoticeTemplates({ ...notice, reason: "toString" }, [first]).actions, [
      "Remove the hold marker.",
    ]);
  });
});
