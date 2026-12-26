import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { DEFAULT_PERMISSION_MATRIX } from "../../../src/authz/matrix.js";
import { NO_ROLE_SOURCES } from "../../../src/authz/roles.js";
import type { Actor, PullRequest } from "../../../src/forge/types.js";
import { UNIVERSAL_PREDICATES } from "../../../src/pipeline/gate/index.js";
import type { AnyPredicate } from "../../../src/pipeline/gate/evaluate.js";
import { executeJob, PARK_LOOK_MS } from "../../../src/pipeline/handlers/gate.js";
import type { GateRuleFacts } from "../../../src/pipeline/handlers/gateFacts.js";
import { composeGate } from "../../../src/policy/compose.js";
import { riskyChangePredicate } from "../../../src/policy/rules.js";
import { toRulePredicates } from "../../../src/policy/rules/index.js";
import type { RuleFacts, RulesConfig } from "../../../src/policy/rules/index.js";
import { ALICE, BOB, BOT, MONA } from "./harness.js";
import { createStageHarness } from "./stageHarness.js";
import type { StageHarness } from "./stageHarness.js";

const catalogue = (rules: RulesConfig) => (facts: GateRuleFacts) =>
  toRulePredicates(rules, {
    ...facts,
    bots: { ids: [BOT.id ?? ""], logins: [BOT.login] },
  } as RuleFacts).required;

/** Every rule that asks for a human approval, as composition builds it. */
const RULES: Readonly<Record<string, (facts: GateRuleFacts) => readonly AnyPredicate[]>> = {
  "human-approvals": catalogue({ "human-approvals": "required" }),
  "dependency-added-needs-approval": catalogue({ "dependency-added-needs-approval": "required" }),
  "a risky change": () => [
    riskyChangePredicate(
      [{ rule: "p/ci", description: "CI", requires: "human-approval", assumed: false }],
      { ids: [BOT.id ?? ""], logins: [BOT.login] },
    ),
  ],
};

interface Scene {
  readonly h: StageHarness;
  readonly pr: PullRequest;
  approve(by: Actor, commit?: string): void;
  /** The reason the gate ends with. */
  gate(): Promise<string | undefined>;
  /** How many merges a merge job sends. */
  merge(): Promise<number>;
}

/** A pull request that lacks nothing but the approval. The code host's permission is a source of roles. */
function scene(rule: keyof typeof RULES, author: Actor = ALICE): Scene {
  const h = createStageHarness({
    stages: { internal: "off", external: "off" },
    settings: {
      authz: {
        sources: {
          ...NO_ROLE_SOURCES,
          users: { contributor: [], maintainer: [MONA.id ?? ""], operator: [] },
          forgePermission: {
            ...{ admin: "maintainer", maintain: "maintainer", write: "contributor" },
            ...{ triage: "none", read: "none", none: "none" },
          },
          botIds: [BOT.id ?? ""],
        },
        matrix: DEFAULT_PERMISSION_MATRIX,
        edited: "ignore",
      },
    },
  });
  const pr = h.addOptedInPr({ author });
  h.host.setFiles(pr.ref, [{ path: "package.json", status: "modified" }]);
  h.composeRules = (facts) => {
    const rules = RULES[rule]?.(facts) ?? [];
    const invariantIds = UNIVERSAL_PREDICATES.map(({ id }) => id);
    return {
      predicates: composeGate([...UNIVERSAL_PREDICATES, ...rules], [], { invariantIds }),
      advisories: () => [],
      notice: (notice) => notice,
    };
  };
  const payload = { headSha: pr.headSha };
  return {
    h,
    pr,
    approve: (by, commit = pr.headSha) =>
      void h.host.addReview(pr.ref, { author: by, state: "approved", commit }),
    gate: async () => {
      await h.store.supersedeQueued(h.threadKey(pr.ref), "test", ["run.merge"]);
      return (await h.run(h.jobFor("run.merge", pr.ref, payload))).job.outcome?.reason;
    },
    merge: async () => {
      // The very job the gate queued when it passed, or the same one where it did not.
      await h.run(executeJob(h.threadKey(pr.ref), pr.headSha));
      return h.host.callsTo("prs.merge").length;
    },
  };
}

const WITHOUT: Readonly<Record<string, (s: Scene) => void>> = {
  "a stranger": (s) => s.approve(BOB),
  "the author": (s) => s.approve(ALICE),
  "a second account of the author": (s) => s.approve({ login: "alice-two", id: "u-alice-two" }),
  "an account that took a maintainer's login": (s) => s.approve({ login: "mona", id: "u-else" }),
  "an account whose id is not known": (s) => s.approve({ login: "mona" }),
  "a contributor": (s) => {
    s.h.permissions.setPermission("u-bob", "write");
    s.approve(BOB);
  },
  "a maintainer at an older commit": (s) => s.approve(MONA, "b".repeat(40)),
  "an account whose role cannot be read": (s) => {
    s.h.permissions.failWith = new Error("no answer");
    s.approve(BOB);
  },
};

for (const rule of Object.keys(RULES)) {
  describe(`who can approve: ${rule}`, () => {
    for (const [who, approve] of Object.entries(WITHOUT)) {
      it(`${who} cannot, in the gate and in the merge`, async () => {
        const s = scene(rule);
        approve(s);
        assert.notEqual(await s.gate(), "gate-pass");
        assert.equal(await s.merge(), 0);
      });
    }

    it("a maintainer cannot approve their own pull request", async () => {
      const s = scene(rule, MONA);
      s.approve(MONA);
      assert.notEqual(await s.gate(), "gate-pass");
      assert.equal(await s.merge(), 0);
    });

    it("a maintainer can, by the list or by the code host's permission", async () => {
      for (const by of [MONA, BOB]) {
        const s = scene(rule);
        s.h.permissions.setPermission("u-bob", "maintain");
        s.approve(by);
        assert.equal(await s.gate(), "gate-pass", by.login);
        assert.equal(await s.merge(), 1, by.login);
      }
    });
  });
}

describe("waiting for the approval a rule asks for", () => {
  const DAY = 24 * 60 * 60_000;
  const stops = async ({ h }: Scene): Promise<unknown[]> =>
    (await h.store.list({ states: ["queued"], kinds: ["run.notice"] })).map(
      ({ payload }) => payload["reason"],
    );

  for (const rule of ["human-approvals", "dependency-added-needs-approval"] as const) {
    it(`${rule}: quiet for 14 days, an approval wakes the gate, and its end is told once`, async () => {
      const s = scene(rule);
      const start = s.h.clock.now().getTime();
      assert.equal(await s.gate(), `rule-${rule}`);
      const [wait] = await s.h.waits.list(s.h.threadKey(s.pr.ref));
      assert.equal(wait?.reason, `rule-${rule}`);
      assert.equal(wait.expiresAt?.getTime(), start + PARK_LOOK_MS, "looks again by itself");
      assert.ok(wait.resumeOn.includes("review"), "an approval wakes the gate");
      s.h.clock.advance(14 * DAY - 1);
      assert.equal(await s.gate(), `rule-${rule}`);
      assert.deepEqual(await stops(s), []);
      s.h.clock.advance(1);
      assert.equal(await s.gate(), `rule-${rule}-expired`);
      assert.deepEqual(await stops(s), [`rule-${rule}-expired`]);

      s.approve(MONA);
      assert.equal(await s.gate(), "gate-pass", "an approval after the end still counts");
    });
  }

  it("reads the changed files only when a rule asks for them", async () => {
    const s = scene("human-approvals");
    s.h.stage.facts.rulesReadFiles = () => false;
    await s.gate();
    assert.deepEqual(s.h.host.callsTo("prs.files"), []);
    s.h.stage.facts.rulesReadFiles = () => true;
    await s.gate();
    assert.equal(s.h.host.callsTo("prs.files").length, 1);
  });
});

describe("reading the roles of approvers", () => {
  const RULE = "human-approvals";
  const reads = (s: Scene): string[] =>
    s.h.permissions.calls.filter((call) => call.startsWith("permissionOf"));

  it("a role that cannot be read is a wait that says so, and counts at a later look", async () => {
    for (const [rule, reason] of [
      ["human-approvals", "rule-human-approvals-unreadable"],
      ["a risky change", "risky-change-approver-unread"],
    ] as const) {
      const s = scene(rule);
      s.approve(BOB);
      s.h.permissions.failWith = new Error("no answer");
      assert.equal(await s.gate(), reason);
      const [again, ...others] = await s.h.store.list({ states: ["queued"] });
      assert.deepEqual(
        [again?.kind, others],
        ["run.merge", []],
        "it looks again, and says nothing",
      );
      assert.ok(again !== undefined && again.availableAt > s.h.clock.now());
      s.h.permissions.failWith = null;
      s.h.permissions.setPermission("u-bob", "maintain");
      assert.equal(await s.gate(), "gate-pass");
    }
  });

  it("the merge reads the role again: one that was taken away since the gate passed counts no more", async () => {
    const s = scene(RULE);
    s.approve(BOB);
    s.h.permissions.setPermission("u-bob", "maintain");
    assert.equal(await s.gate(), "gate-pass");
    s.h.permissions.setPermission("u-bob", "read");
    assert.equal(await s.merge(), 0);
  });

  it("reads each role once per job, and none without a rule or an approval of the head", async () => {
    const s = scene(RULE);
    s.h.permissions.setPermission("u-bob", "maintain");
    s.approve(ALICE);
    s.approve(BOB, "b".repeat(40));
    await s.gate();
    assert.deepEqual(reads(s), []);
    s.approve(BOB);
    await s.gate();
    assert.equal(reads(s).length, 1);
    assert.equal(await s.merge(), 1);
    assert.equal(reads(s).length, 2, "the merge looks twice at everything else");

    const none = scene(RULE);
    none.h.stage.facts.asksForApproval = () => false;
    none.approve(BOB);
    assert.equal(await none.gate(), "unreadable", "a rule that asks all the same waits");
    assert.deepEqual(reads(none), []);
  });
});
