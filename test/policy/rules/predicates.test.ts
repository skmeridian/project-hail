import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { decideStop, evaluateGate } from "../../../src/pipeline/gate/evaluate.js";
import { APPROVAL_WAITS } from "../../../src/pipeline/merge/eligibility.js";
import { rateLimited, readable, unreadable } from "../../../src/pipeline/types.js";
import type { CheckRun } from "../../../src/forge/types.js";
import type { GatePredicate, PrSnapshot } from "../../../src/pipeline/types.js";
import { applyNoticeTemplates, composeGate, validatePolicy } from "../../../src/policy/index.js";
import {
  mayWaiveRule,
  ruleAdvisories,
  RuleConfigError,
  ruleNoticePolicy,
  rulePredicateId,
  RULES,
  toRulePredicates,
} from "../../../src/policy/rules/index.js";
import type { RuleFacts, RulesConfig, RuleWaiver } from "../../../src/policy/rules/index.js";
import { context } from "../../pipeline/gate/fixtures.js";
import { builtIns, files, HEAD, snapshot } from "../fixtures.js";

const OTHER = "b".repeat(40);

function facts(over: Partial<RuleFacts> = {}): RuleFacts {
  return {
    head: HEAD,
    files: readable(files("src/widget.ts")),
    commits: readable([]),
    waivers: readable([]),
    bots: { ids: [], logins: ["hail-bot[bot]"] },
    ...over,
  };
}

/** The gate's decision with the rules composed after the built-in predicates. */
function decide(config: RulesConfig, given: RuleFacts = facts(), snap: PrSnapshot = snapshot()) {
  const rules = toRulePredicates(config, given);
  const gate = composeGate([...builtIns, ...rules.required, ...rules.advisory], [], {
    invariantIds: ["consent", "hold"],
  });
  return decideStop(evaluateGate(gate, snap, context()));
}

const waiver = (over: Partial<RuleWaiver> = {}): RuleWaiver => ({
  rule: "tests-changed-with-source",
  threadKey: "octo-org/widgets#7",
  head: HEAD,
  grantedBy: "1001",
  expiresAt: new Date(60_000),
  ...over,
});

const NEEDS_PATHS = ["forbidden-paths", "visual-approval"];
const TESTS: RulesConfig = { "tests-changed-with-source": "required" };

describe("toRulePredicates", () => {
  it("builds nothing for rules that are off or not named", () => {
    const rules = toRulePredicates(
      { "conventional-title": "off", "linked-issue": { mode: "off" } },
      facts(),
    );
    assert.deepEqual(rules, { required: [], advisory: [] });
    assert.equal(decide({}).kind, "merge");
  });

  it("makes a required rule a refusal with the rule's own reason, re-checked at merge", () => {
    const decision = decide(TESTS);
    assert.equal(decision.kind, "refuse");
    assert.ok(decision.kind === "refuse" && decision.notice);
    assert.equal(decision.blocker.predicate, "rule-tests-changed-with-source");
    assert.equal(decision.blocker.reason, "rule-tests-changed-with-source");
    assert.match(
      decision.blocker.message,
      /^Source files changed and no test did\. 1 source file/u,
    );
    assert.doesNotMatch(decision.blocker.message, /widget/u);
    const [predicate] = toRulePredicates(TESTS, facts()).required;
    assert.equal(predicate?.recheckAtMerge, true);
    assert.equal(predicate?.onUnreadable, "wait");
  });

  it("passes a required rule that is met, with its parameters applied", () => {
    const met = facts({ files: readable(files("src/widget.ts", "test/widget.test.ts")) });
    assert.deepEqual(decide(TESTS, met), { kind: "merge", head: HEAD });
    const params: RulesConfig = {
      "tests-changed-with-source": { mode: "required", source: ["lib/**"] },
    };
    assert.equal(decide(params).kind, "merge");
  });

  it("never asks a rule before consent", () => {
    const noConsent = snapshot({ consent: readable({ granted: false, authorTrusted: true }) });
    assert.equal(decide(TESTS, facts(), noConsent).kind, "skip");
  });

  it("waits, and never passes, when a required rule cannot read what it needs", () => {
    const cases: [RuleFacts, PrSnapshot][] = [
      [facts({ files: unreadable() }), snapshot()],
      // Facts read for another commit are not facts about this one.
      [facts({ head: OTHER, files: readable(files("test/a.test.ts")) }), snapshot()],
    ];
    for (const [given, snap] of cases) {
      const decision = decide(TESTS, given, snap);
      assert.equal(decision.kind, "wait");
      assert.equal(decision.blocker.reason, "rule-tests-changed-with-source-unreadable");
    }
    const limited = decide(TESTS, facts({ files: rateLimited(new Date(90_000)) }));
    assert.equal(limited.kind, "wait");
    assert.equal(limited.blocker.reason, "rate-limited");
    assert.deepEqual(limited.blocker.retryAt, new Date(90_000));
    const labels: RulesConfig = { "required-labels": { mode: "required", labels: ["bot"] } };
    assert.equal(decide(labels).kind, "merge");
    assert.equal(decide(labels, facts(), snapshot({ labels: unreadable() })).kind, "wait");
  });

  it("waits quietly where only an approval helps, after every rule somebody can put right now", () => {
    const manifest = facts({ files: readable(files("package.json")) });
    const both: RulesConfig = {
      "human-approvals": { mode: "required", count: 2 },
      "dependency-added-needs-approval": "required",
    };
    const waits = decide(both, manifest);
    assert.equal(waits.kind, "park");
    assert.ok(waits.kind === "park" && !waits.notice);
    assert.deepEqual(
      waits.blockers.map(({ reason }) => reason),
      ["rule-human-approvals", "rule-dependency-added-needs-approval"],
    );
    assert.match(waits.blocker.message, /0 of 2 required .* by people who may approve merges/u);
    // `forbidden-paths` comes after `human-approvals` in the catalogue.
    const refused = decide(
      { ...both, "forbidden-paths": { mode: "required", paths: ["package.json"] } },
      manifest,
    );
    assert.equal(refused.kind, "refuse");
    assert.equal(refused.blocker.reason, "rule-forbidden-paths");
  });

  describe("a change that a person has to look at", () => {
    const LOOK: RulesConfig = {
      "visual-approval": { mode: "required", paths: ["images/**"], check: "Render preview" },
    };
    const picture = facts({ files: readable(files("images/a.png")) });
    const ran = (status: CheckRun["status"], conclusion?: CheckRun["conclusion"], head = HEAD) =>
      snapshot({
        checks: readable([
          {
            ...{ name: "Render preview", status, headSha: head },
            ...(conclusion === undefined ? {} : { conclusion }),
          },
        ]),
      });

    it("asks nobody before the check has made something at this commit", () => {
      const cases = [
        [snapshot({ checks: readable([]) }), "wait", "visual-check-pending"],
        [ran("queued"), "wait", "visual-check-pending"],
        [ran("in_progress"), "wait", "visual-check-pending"],
        [ran("completed", "success", OTHER), "wait", "visual-check-pending"],
        [ran("completed", "failure"), "park", "visual-check-failed"],
        [ran("completed", "cancelled"), "park", "visual-check-failed"],
        [ran("completed"), "park", "visual-check-failed"],
        [ran("completed", "skipped"), "park", "visual-check-empty"],
        [ran("completed", "neutral"), "park", "visual-check-empty"],
        [
          snapshot({
            checks: readable([
              {
                ...{ name: "Render preview", status: "completed", conclusion: "success" },
                ...{ headSha: HEAD, otherWorkflow: { withheldSourceId: "ci", path: "ci.yml" } },
              },
            ]),
          }),
          ...(["park", "visual-check-failed"] as const),
        ],
        [snapshot({ checks: unreadable() }), "wait", "rule-visual-approval-unreadable"],
      ] as const;
      for (const [snap, kind, reason] of cases) {
        const [rule] = toRulePredicates(LOOK, picture).required;
        const blocker = rule?.check(snap, context());
        assert.ok(typeof blocker === "object" && "stop" in blocker, reason);
        assert.deepEqual([blocker.stop, blocker.reason], [kind, reason]);
        assert.equal(blocker.asks, undefined, "nobody is asked");
      }
      const [rule] = toRulePredicates(LOOK, picture).required;
      const asked = rule?.check(ran("completed", "success"), context());
      assert.ok(typeof asked === "object" && "stop" in asked);
      assert.deepEqual([asked.stop, asked.reason], ["park", "rule-visual-approval"]);
      assert.deepEqual(asked.asks, [{ id: "rule-visual-approval", paths: ["images/a.png"] }]);
      assert.match(asked.message, /0 of 1 required .* in the check `Render preview`/u);
    });

    it("needs neither the check nor the approvals when no such file changed", () => {
      const unread = { checks: unreadable(), approval: unreadable() } as const;
      const [rule] = toRulePredicates(LOOK, facts()).required;
      assert.equal(rule?.check(snapshot(unread), context()), "pass");
      const [held] = toRulePredicates(LOOK, picture).required;
      assert.notEqual(held?.check(snapshot(unread), context()), "pass");
      const plain: RulesConfig = { "visual-approval": { mode: "required", paths: ["images/**"] } };
      const [open] = toRulePredicates(plain, picture).required;
      const asked = open?.check(snapshot({ checks: unreadable() }), context());
      assert.ok(typeof asked === "object" && "stop" in asked);
      assert.equal(asked.reason, "rule-visual-approval", "without a check, checks decide nothing");
    });

    it("is lifted by a waiver for this commit", () => {
      const waivers = readable([waiver({ rule: "visual-approval" })]);
      assert.equal(decide(LOOK, { ...picture, waivers }).kind, "merge");
    });

    it("says nothing as an advisory rule while the check still runs", () => {
      const advisory: RulesConfig = {
        "visual-approval": { mode: "advisory", paths: ["images/**"], check: "Render preview" },
      };
      const [rule] = toRulePredicates(advisory, picture).advisory;
      assert.equal(rule?.advise(ran("in_progress")), null);
      assert.equal(rule?.advise(ran("completed", "success"))?.findings.length, 1);
    });
  });

  it("the gate knows every rule that waits for an approval", () => {
    const waiting = RULES.filter((rule) => rule.waitsForApproval === true).map(({ id }) => id);
    assert.deepEqual(
      APPROVAL_WAITS.filter((reason) => reason.startsWith("rule-")).sort(),
      waiting.map(rulePredicateId).sort(),
    );
    const asks = RULES.filter(({ needs }) => needs.includes("approval")).map(({ id }) => id);
    assert.deepEqual(waiting, asks);
  });

  it("refuses when a rule fails to run", () => {
    const broken = facts({ files: readable([null as never]) });
    const decision = decide(TESTS, broken);
    assert.equal(decision.kind, "refuse");
    assert.equal(decision.blocker.reason, "rule-error");
  });

  it("refuses an unknown rule, mode or parameter", () => {
    const bad: unknown[] = [
      { "no-such-rule": "required" },
      { "conventional-title": "strict" },
      { "conventional-title": { mode: "required", surprise: true } },
      { "forbidden-paths": "required" },
      { "no-new-skip-markers": { mode: "advisory", patterns: ["(a+)+$"] } },
    ];
    for (const config of bad) {
      assert.throws(() => toRulePredicates(config as RulesConfig, facts()), RuleConfigError);
    }
  });
});

describe("advisory rules", () => {
  const ADVISORY: RulesConfig = { "tests-changed-with-source": "advisory" };

  it("never block, whatever they find or cannot read", () => {
    for (const given of [facts(), facts({ files: unreadable() }), facts({ head: OTHER })]) {
      assert.equal(decide(ADVISORY, given).kind, "merge");
    }
    const unread = snapshot({ labels: unreadable(), approval: unreadable() });
    const all = Object.fromEntries(
      RULES.map((rule) => [rule.id, "advisory"]).filter(
        ([id]) => ![...NEEDS_PATHS, "required-labels", "branch-naming"].includes(id ?? ""),
      ),
    ) as RulesConfig;
    assert.equal(decide(all, facts(), unread).kind, "merge");
    for (const predicate of toRulePredicates(all, facts()).advisory) {
      const plain: GatePredicate = predicate;
      assert.equal(plain.check(unread, undefined), "pass");
      assert.equal(predicate.advisory, true);
    }
  });

  it("report a finding once per head through advise", () => {
    const { advisory } = toRulePredicates(ADVISORY, facts());
    const [advice, ...rest] = ruleAdvisories(advisory, snapshot());
    assert.equal(rest.length, 0);
    assert.equal(advice?.reason, "rule-tests-changed-with-source");
    assert.equal(advice?.head, HEAD);
    assert.equal(advice?.what, "Source files changed and no test did.");
    assert.ok((advice?.actions.length ?? 0) > 0);
    assert.deepEqual(advice?.findings[0]?.paths, ["src/widget.ts"]);
  });

  it("stay silent when met, waived or unreadable", () => {
    const silent = [
      facts({ files: readable(files("src/a.ts", "test/a.test.ts")) }),
      facts({ files: unreadable() }),
      facts({ head: OTHER }),
      facts({ waivers: readable([waiver()]) }),
    ];
    for (const given of silent) {
      assert.deepEqual(ruleAdvisories(toRulePredicates(ADVISORY, given).advisory, snapshot()), []);
    }
    const { advisory } = toRulePredicates(ADVISORY, facts());
    assert.deepEqual(ruleAdvisories(advisory, snapshot({ pr: unreadable() })), []);
  });
});

describe("waivers", () => {
  const withWaiver = (over: Partial<RuleWaiver> = {}) =>
    decide(TESTS, facts({ waivers: readable([waiver(over)]) })).kind;

  it("lift a required rule for exactly this pull request, head and time", () => {
    assert.equal(withWaiver(), "merge");
    assert.equal(withWaiver({ head: OTHER }), "refuse");
    assert.equal(withWaiver({ threadKey: "octo-org/widgets#8" }), "refuse");
    assert.equal(withWaiver({ rule: "linked-issue" }), "refuse");
    assert.equal(withWaiver({ expiresAt: new Date(0) }), "refuse");
    assert.equal(withWaiver({ expiresAt: new Date(Number.NaN) }), "refuse");
    assert.equal(withWaiver({ grantedBy: " " }), "refuse");
  });

  it("count for nothing when they cannot be read", () => {
    assert.equal(decide(TESTS, facts({ waivers: unreadable() })).kind, "refuse");
  });

  it("need the role the rule names", () => {
    assert.equal(mayWaiveRule("maintainer", "maintainer"), true);
    assert.equal(mayWaiveRule("maintainer", "operator"), true);
    assert.equal(mayWaiveRule("maintainer", "contributor"), false);
    assert.equal(mayWaiveRule("operator", "maintainer"), false);
    assert.equal(mayWaiveRule("nobody", "operator"), false);
    assert.equal(mayWaiveRule("maintainer", "owner" as never), false);
  });
});

describe("ruleNoticePolicy", () => {
  it("is a valid policy that adds each rule's why and actions to its notice", () => {
    const policy = ruleNoticePolicy("bot:waive");
    assert.deepEqual(validatePolicy(policy.definition), []);
    const notice = applyNoticeTemplates(
      {
        kind: "gate-blocked",
        threadKey: "octo-org/widgets#7",
        head: HEAD,
        reason: "rule-forbidden-paths",
        what: "Blocked.",
        why: "A predicate did not pass.",
        actions: ["Ask a maintainer."],
      },
      [policy],
    );
    assert.match(notice.why, /may not be changed/u);
    assert.equal(notice.actions[0], "Ask a maintainer.");
    assert.match(
      notice.actions.at(-1) ?? "",
      /An operator can waive .* `bot:waive forbidden-paths`/u,
    );
    const plain = ruleNoticePolicy().definition.noticeTemplates ?? {};
    const reasons = Object.keys(plain);
    assert.equal(reasons.filter((reason) => !reason.endsWith("-expired")).length, RULES.length);
    assert.ok(reasons.includes("rule-human-approvals-expired"), "the end of a wait is told");
    assert.doesNotMatch(JSON.stringify(plain), /waive/u);
  });
});
