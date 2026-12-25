import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  DEFAULT_GATE_CONFIG,
  UNIVERSAL_PREDICATES,
  decideStop,
  evaluateGate,
  universalGate,
  boundStop,
  createGate,
  recheckAtMerge,
} from "../../../src/pipeline/gate/index.js";
import type { AnyPredicate, GateContext, GateInputs } from "../../../src/pipeline/gate/index.js";
import { readable, unreadable } from "../../../src/pipeline/types.js";
import type { GateResult, PrSnapshot, SnapshotField } from "../../../src/pipeline/types.js";
import { HEAD, OTHER, context, passingInputs, passingSnapshot } from "./fixtures.js";

const reply = (published = true) => ({ author: { login: "alice" }, body: "Done.", published });

/** A review thread; resolved ones carry a published reply unless told otherwise. */
const thread = (resolved: boolean, replies: readonly ReturnType<typeof reply>[] = [reply()]) => ({
  id: "T1",
  resolved,
  path: "src/widgets/list.ts",
  line: 3,
  author: { login: "bob" },
  body: "Is this right?",
  createdAt: null,
  replies,
});

/** `<stop>:<reason>` of the deciding blocker, `route:<kind>:<reason>` for routes, or `merge`. */
function outcome(result: GateResult): string {
  const decision = decideStop(result);
  if (decision.kind === "merge") return "merge";
  if (decision.kind === "route") return `route:${decision.routeTo}:${decision.blocker.reason}`;
  return `${decision.kind}:${decision.blocker.reason}`;
}

function gate(
  snapshot: Partial<PrSnapshot> = {},
  inputs: Partial<GateInputs> = {},
  config: Partial<GateContext["config"]> = {},
): string {
  // A test that says something about the external verdict is about a repository with a reviewer chain.
  const chain = "externalVerdict" in snapshot ? { externalReviewRequired: true } : {};
  const ctx = context(inputs, { ...chain, ...config });
  return outcome(universalGate(ctx.inputs, ctx.config)(passingSnapshot(snapshot)));
}

const mergeEligibility = (snapshot: PrSnapshot, inputs: GateInputs): GateResult =>
  universalGate(inputs)(snapshot);

function withPr(over: Record<string, unknown>): Partial<PrSnapshot> {
  const base = passingSnapshot().pr;
  assert.ok(base.ok);
  return { pr: readable({ ...base.value, ...over }) };
}

function withVerdict(over: Record<string, unknown> | null): Partial<PrSnapshot> {
  const base = passingSnapshot().internalVerdict;
  assert.ok(base.ok && base.value !== null);
  return { internalVerdict: readable(over === null ? null : { ...base.value, ...over }) };
}

describe("universalGate", () => {
  it("passes and names the head when every condition holds", () => {
    const result = mergeEligibility(passingSnapshot(), passingInputs());
    assert.deepEqual(result, { kind: "pass", head: HEAD });
    assert.deepEqual(decideStop(result), { kind: "merge", head: HEAD });
  });

  const blocked: [string, Partial<PrSnapshot>, Partial<GateInputs>, string][] = [
    [
      "an author who is not allowlisted",
      { consent: readable({ granted: true, authorTrusted: false }) },
      {},
      "skip:untrusted-author",
    ],
    [
      "absent consent",
      { consent: readable({ granted: false, authorTrusted: true }) },
      {},
      "skip:no-consent",
    ],
    ["a closed pull request", withPr({ state: "closed" }), {}, "skip:not-open"],
    ["a merged pull request", withPr({ state: "merged" }), {}, "skip:not-open"],
    ["a draft", withPr({ draft: true }), {}, "park:draft"],
    [
      "a hold marker",
      {
        bodyTrust: readable({
          trusted: false,
          lastEditor: "bob",
          specLines: [],
          holds: [""],
          requiredEvidence: [],
        }),
      },
      {},
      "refuse:hold",
    ],
    [
      "a human who requested changes",
      {
        approval: readable({
          state: "changes_requested",
          approvers: [
            { approver: { login: "bob" }, state: "changes_requested", at: "2026-01-01T00:00:00Z" },
          ],
        }),
      },
      {},
      "refuse:changes-requested",
    ],
    ["a stopped budget", {}, { budget: { stopped: true } }, "refuse:budget-exhausted"],
    ["no review verdict", withVerdict(null), {}, "route:run.internal-review:no-review-at-head"],
    [
      "a verdict for another commit",
      withVerdict({ headSha: OTHER }),
      {},
      "route:run.internal-review:no-review-at-head",
    ],
    [
      "a changes verdict",
      withVerdict({ verdict: "changes" }),
      {},
      "route:run.fixer:review-changes",
    ],
    [
      "a pending trusted instruction",
      {},
      { pendingInstruction: readable(true) },
      "route:run.fixer:instruction-pending",
    ],
    [
      "an unreadable pending-instruction read",
      {},
      { pendingInstruction: unreadable() },
      "wait:unreadable",
    ],
    [
      "a rate-limited pending-instruction read",
      {},
      { pendingInstruction: unreadable("rate-limited") },
      "wait:rate-limited",
    ],
    [
      "an external approval of another commit",
      { externalVerdict: readable({ kind: "approved", at: OTHER, by: ["reviewer-a"] }) },
      {},
      "route:run.external-review:external-stale",
    ],
    [
      "external findings",
      { externalVerdict: readable({ kind: "changes", at: HEAD, findings: [] }) },
      {},
      "route:run.fixer:external-changes",
    ],
    [
      "a pending external review",
      { externalVerdict: readable({ kind: "waiting", on: ["reviewer-a"] }) },
      {},
      "park:external-pending",
    ],
    [
      "a stalled external review",
      { externalVerdict: readable({ kind: "stalled", reason: "silent" }) },
      {},
      "refuse:external-stalled",
    ],
    [
      "an unresolved thread",
      { threads: readable([thread(true), thread(false)]) },
      {},
      "refuse:threads-unresolved",
    ],
    [
      "a secret in the pull request",
      {},
      { secrets: { head: HEAD, outcome: "blocked" } },
      "refuse:secrets-found",
    ],
    [
      "a failed secret scan",
      {},
      { secrets: { head: HEAD, outcome: "unreadable" } },
      "wait:secrets-clean-unreadable",
    ],
    [
      "a secret scan of another commit",
      {},
      { secrets: { head: OTHER, outcome: "clean" } },
      "retry:secrets-clean-stale",
    ],
    [
      "a blocked vulnerability check",
      {},
      { vulnerabilities: { head: HEAD, outcome: "blocked" } },
      "refuse:vulns-blocked",
    ],
    [
      "a stale vulnerability check",
      {},
      { vulnerabilities: { head: OTHER, outcome: "clean" } },
      "retry:vulns-within-policy-stale",
    ],
    ["pending checks", {}, { checks: { head: HEAD, verdict: "pending" } }, "park:checks-pending"],
    [
      "a missing required check",
      {},
      { checks: { head: HEAD, verdict: "missing" } },
      "park:checks-missing",
    ],
    ["red checks", {}, { checks: { head: HEAD, verdict: "red" } }, "route:run.fixer:checks-red"],
    [
      "unreadable checks",
      {},
      { checks: { head: HEAD, verdict: "unreadable" } },
      "wait:checks-unreadable",
    ],
    [
      "green checks for another commit",
      {},
      { checks: { head: OTHER, verdict: "green" } },
      "retry:checks-wrong-head",
    ],
    [
      "checks that could not be read just now",
      {},
      { checks: { head: HEAD, verdict: "unreadable", transient: true } },
      "retry:checks-transient",
    ],
    [
      "a required check that names no producer",
      {},
      { checks: { head: HEAD, verdict: "missing", reason: "required-unbound" } },
      "refuse:required-unbound",
    ],
    [
      "a conflict",
      { mergeability: readable({ conflicts: "conflicting" }) },
      {},
      "route:run.resolve-conflict:conflict",
    ],
    [
      "mergeability still being computed",
      { mergeability: readable({ conflicts: "unknown" }) },
      {},
      "wait:mergeability-unknown",
    ],
  ];
  for (const [name, snapshot, inputs, expected] of blocked) {
    it(`blocks on ${name}`, () => {
      assert.equal(gate(snapshot, inputs), expected);
    });
  }

  it("passes with an external approval at the head and with resolved threads", () => {
    assert.equal(
      gate({
        externalVerdict: readable({ kind: "approved", at: HEAD, by: ["reviewer-a"] }),
        threads: readable([thread(true)]),
      }),
      "merge",
    );
  });

  it("ignores a bot's change request here and a human's approval elsewhere", () => {
    const approvers = [
      { approver: { login: "lint-bot[bot]", isBot: true }, state: "changes_requested", at: "t" },
      { approver: { login: "bob" }, state: "approved", at: "t" },
    ] as const;
    assert.equal(gate({ approval: readable({ state: "approved", approvers }) }), "merge");
  });

  it("refuses on red checks when configured not to route to the fixer", () => {
    assert.equal(
      gate({}, { checks: { head: HEAD, verdict: "red" } }, { fixOnRedChecks: false }),
      "refuse:checks-red",
    );
  });

  it("updates a branch behind its base only when configured", () => {
    const behind = { mergeability: readable({ conflicts: "none", behindBase: true } as const) };
    assert.equal(gate(behind), "merge");
    assert.equal(
      gate(behind, {}, { requireUpToDate: true, sync: "merge-base" }),
      "route:run.update-branch:behind-base",
    );
  });

  it("updates no branch unless the sync policy says merge-base in as many words", () => {
    const behind = { mergeability: readable({ conflicts: "none", behindBase: true } as const) };
    assert.equal(DEFAULT_GATE_CONFIG.sync, "require-human");
    assert.equal(gate(behind, {}, { requireUpToDate: true }), "refuse:behind-base-human");
  });

  it("hands a branch behind its base to a person when the sync policy says so", () => {
    const behind = { mergeability: readable({ conflicts: "none", behindBase: true } as const) };
    for (const sync of ["require-human", "never"] as const) {
      assert.equal(gate(behind, {}, { requireUpToDate: true, sync }), "refuse:behind-base-human");
      assert.equal(gate(behind, {}, { requireUpToDate: false, sync }), "merge");
    }
  });

  it("never reads unknown base drift as up to date when being up to date is required", () => {
    const unknown = { mergeability: readable({ conflicts: "none" } as const) };
    assert.equal(gate(unknown), "merge");
    // Not a verdict on the change: a wait, which the evaluator bounds like every other.
    for (const sync of ["merge-base", "require-human", "never"] as const) {
      assert.equal(gate(unknown, {}, { requireUpToDate: true, sync }), "wait:base-drift-unknown");
    }
  });

  it("retries a transient read quietly instead of waiting or refusing", () => {
    const transient = { ok: false, why: "transient" } as unknown as ReturnType<typeof unreadable>;
    assert.equal(gate({ mergeability: transient }), "retry:read-transient");
    assert.equal(gate({ threads: transient }), "retry:read-transient");
    assert.equal(
      gate({ externalVerdict: transient }, {}, { externalReviewRequired: true }),
      "retry:read-transient",
    );
    assert.equal(gate({}, { pendingInstruction: transient }), "retry:read-transient");
  });
});

describe("external review is required by configuration, never by the verdict's absence", () => {
  const chain = { externalReviewRequired: true };

  it("asks for the review when a chain is configured and no verdict exists", () => {
    assert.equal(gate({}, {}, chain), "route:run.external-review:external-missing");
    assert.equal(
      gate({ externalVerdict: readable(null) }),
      "route:run.external-review:external-missing",
    );
  });

  it("waits when a chain is configured and the verdict cannot be read", () => {
    assert.equal(gate({ externalVerdict: unreadable() }, {}, chain), "wait:unreadable");
  });

  it("ignores the verdict, readable or not, when no chain is configured", () => {
    const off = { externalReviewRequired: false };
    assert.equal(gate({ externalVerdict: unreadable() }, {}, off), "merge");
    const stalled = readable({ kind: "stalled", reason: "silent" } as const);
    assert.equal(gate({ externalVerdict: stalled }, {}, off), "merge");
  });
});

describe("review threads need an answer, not only a click", () => {
  it("refuses a thread resolved without any reply", () => {
    assert.equal(gate({ threads: readable([thread(true, [])]) }), "refuse:threads-unanswered");
  });

  it("does not count an unpublished reply or one with no known author", () => {
    const pending = thread(true, [reply(false)]);
    const anonymous = thread(true, [{ ...reply(), author: null } as never]);
    assert.equal(gate({ threads: readable([pending]) }), "refuse:threads-unanswered");
    assert.equal(gate({ threads: readable([anonymous]) }), "refuse:threads-unanswered");
  });

  it("needs no reply on an outdated thread, but still needs it resolved", () => {
    const outdated = { ...thread(true, []), outdated: true };
    assert.equal(gate({ threads: readable([outdated, thread(true)]) }), "merge");
    const open = { ...thread(false, []), outdated: true };
    assert.equal(gate({ threads: readable([open]) }), "refuse:threads-unresolved");
  });
});

describe("quiet stops are bounded", () => {
  const T = (ms: number): Date => new Date(ms);
  const pending = { checks: { head: HEAD, verdict: "pending" } } as const;
  const at = (
    takenAt: Date,
    inputs: Partial<GateInputs>,
    config: Partial<GateContext["config"]> = {},
  ): GateResult => {
    const ctx = context(inputs, config);
    return universalGate(ctx.inputs, ctx.config)(passingSnapshot({ takenAt }));
  };

  it("gives every park and wait blocker an expiry, and no other blocker one", () => {
    const park = at(T(1000), pending, { parkExpiryMs: 500 });
    assert.ok(park.kind === "blocked");
    assert.deepEqual(park.blockers[0]?.expiresAt, T(1500));
    const wait = at(T(1000), { secrets: { head: HEAD, outcome: "unreadable" } });
    assert.ok(wait.kind === "blocked");
    assert.equal(wait.blockers[0]?.stop, "wait");
    assert.ok(wait.blockers[0].expiresAt instanceof Date);
    const refuse = at(T(1000), { budget: { stopped: true } });
    assert.ok(refuse.kind === "blocked");
    assert.equal(refuse.blockers[0]?.expiresAt, undefined);
  });

  it("measures from the wait on record and refuses with a notice once it is over", () => {
    const waitingSince = { reason: "checks-pending", since: T(1000) };
    const config = { parkExpiryMs: 500 };
    assert.equal(outcome(at(T(1499), { ...pending, waitingSince }, config)), "park:checks-pending");
    const late = at(T(1500), { ...pending, waitingSince }, config);
    assert.equal(outcome(late), "refuse:checks-pending-expired");
    const stop = decideStop(late);
    assert.ok(stop.kind === "refuse" && stop.notice);
  });

  it("does not let a wait on record for another reason, or a start in the future, shorten or stretch it", () => {
    const other = { reason: "external-pending", since: T(0) };
    assert.equal(
      outcome(at(T(5000), { ...pending, waitingSince: other }, { parkExpiryMs: 500 })),
      "park:checks-pending",
    );
    // With no wait on record, a park is measured from when the head was first seen.
    const seen = at(T(5000), { ...pending, headSince: T(4000) }, { parkExpiryMs: 2000 });
    assert.ok(seen.kind === "blocked");
    assert.deepEqual(seen.blockers[0]?.expiresAt, T(6000));
    assert.equal(
      outcome(at(T(5000), { ...pending, headSince: T(1000) }, { parkExpiryMs: 2000 })),
      "refuse:checks-pending-expired",
    );
    // A limit for the reason itself replaces the general one.
    const own = { parkExpiryMs: 500, expiryMs: { "checks-pending": 3000 } };
    assert.equal(outcome(at(T(2000), { ...pending, headSince: T(0) }, own)), "park:checks-pending");
    // A failed read is not about the head: an old head does not expire it at once.
    const unread = { checks: { head: HEAD, verdict: "unreadable" } } as const;
    assert.equal(
      outcome(at(T(9_000_000), { ...unread, headSince: T(0) }, { waitExpiryMs: 1000 })),
      "wait:checks-unreadable",
    );
    const future = { reason: "checks-pending", since: T(9000) };
    const result = at(T(5000), { ...pending, waitingSince: future }, { parkExpiryMs: 500 });
    assert.ok(result.kind === "blocked");
    assert.deepEqual(result.blockers[0]?.expiresAt, T(5500));
  });

  it("bounds an unreadable security scan as a wait, then refuses", () => {
    const stale = { secrets: { head: HEAD, outcome: "unreadable" } } as const;
    assert.equal(outcome(at(T(1000), stale)), "wait:secrets-clean-unreadable");
    const waitingSince = { reason: "secrets-clean-unreadable", since: T(0) };
    assert.equal(
      outcome(at(T(1000), { ...stale, waitingSince }, { waitExpiryMs: 1000 })),
      "refuse:secrets-clean-unreadable-expired",
    );
  });

  it("leaves skip, refuse and route blockers as they are", () => {
    const ctx = context();
    for (const stop of ["skip", "refuse", "retry"] as const) {
      const blocker = { predicate: "p", reason: "r", message: "m", stop };
      assert.equal(boundStop(blocker, passingSnapshot(), ctx), blocker);
    }
  });
});

describe("unreadable inputs", () => {
  const cases: [SnapshotField, string][] = [
    ["consent", "wait:unreadable"],
    ["pr", "wait:unreadable"],
    ["bodyTrust", "wait:unreadable"],
    ["approval", "wait:unreadable"],
    ["internalVerdict", "wait:unreadable"],
    ["externalVerdict", "wait:unreadable"],
    ["threads", "wait:unreadable"],
    ["mergeability", "wait:unreadable"],
  ];
  for (const [field, expected] of cases) {
    it(`never passes when ${field} is unreadable`, () => {
      assert.equal(gate({ [field]: unreadable() }), expected);
    });
    it(`waits when ${field} is rate limited`, () => {
      assert.equal(gate({ [field]: unreadable("rate-limited") }), "wait:rate-limited");
    });
  }

  it("treats unreadable consent as neither yes nor no", () => {
    const result = mergeEligibility(passingSnapshot({ consent: unreadable() }), passingInputs());
    assert.equal(result.kind, "blocked");
    assert.equal(decideStop(result).kind, "wait");
  });

  it("lets configuration make an unreadable input stricter but never looser", () => {
    const strict = { unreadable: { "threads-resolved": "refuse" } } as const;
    assert.equal(gate({ threads: unreadable() }, {}, strict), "refuse:unreadable");
    const refusing: AnyPredicate = {
      id: "strict-one",
      inputs: ["labels"],
      check: () => "pass",
      onUnreadable: "refuse",
      onFail: "refuse",
    };
    const loose = context({}, { unreadable: { "strict-one": "wait" } });
    const result = evaluateGate([refusing], passingSnapshot({ labels: unreadable() }), loose);
    assert.equal(outcome(result), "refuse:unreadable");
  });

  it("lets only an advisory predicate pass on an unreadable input, and does not run it", () => {
    let ran = 0;
    const lenient: AnyPredicate = {
      id: "advisory",
      inputs: ["labels"],
      check: () => {
        ran += 1;
        return "pass";
      },
      onUnreadable: "pass",
      onFail: "skip",
    };
    const snapshot = passingSnapshot({ labels: unreadable() });
    // Without the explicit flag, "pass" on unreadable is read as "wait".
    assert.equal(outcome(evaluateGate([lenient], snapshot, context())), "wait:unreadable");
    const advisory = { ...lenient, advisory: true };
    assert.deepEqual(evaluateGate([advisory], snapshot, context()), { kind: "pass", head: HEAD });
    assert.equal(ran, 0);
  });

  it("gives no universal predicate a way to pass on an unreadable input", () => {
    for (const predicate of UNIVERSAL_PREDICATES) {
      assert.notEqual(predicate.onUnreadable, "pass", predicate.id);
    }
  });

  it("never passes without a readable head, even with no predicates", () => {
    const result = evaluateGate([], passingSnapshot({ pr: unreadable() }), context());
    assert.equal(outcome(result), "wait:unreadable");
  });
});

describe("evaluation order", () => {
  it("lets the first blocker decide and lists the rest", () => {
    const result = mergeEligibility(
      passingSnapshot({
        bodyTrust: readable({
          trusted: true,
          lastEditor: "alice",
          specLines: [],
          holds: ["x"],
          requiredEvidence: [],
        }),
        threads: readable([thread(false)]),
      }),
      passingInputs({ checks: { head: HEAD, verdict: "pending" } }),
    );
    assert.ok(result.kind === "blocked");
    assert.deepEqual(
      result.blockers.map((blocker) => blocker.reason),
      ["hold", "threads-unresolved", "checks-pending"],
    );
    assert.equal(outcome(result), "refuse:hold");
  });

  it("stops at a skip and says nothing more", () => {
    const result = mergeEligibility(
      passingSnapshot({
        consent: readable({ granted: false, authorTrusted: false }),
        threads: readable([thread(false)]),
      }),
      passingInputs({ secrets: { head: HEAD, outcome: "blocked" } }),
    );
    assert.ok(result.kind === "blocked");
    assert.deepEqual(
      result.blockers.map((blocker) => blocker.reason),
      ["untrusted-author"],
    );
  });

  it("checks the author before consent, and both before anything else", () => {
    assert.deepEqual(
      UNIVERSAL_PREDICATES.slice(0, 2).map((predicate) => predicate.id),
      ["trusted-author", "consent"],
    );
    const ids = UNIVERSAL_PREDICATES.map((predicate) => predicate.id);
    assert.equal(new Set(ids).size, ids.length);
  });

  it("writes blocker messages without untrusted text", () => {
    const hostile = "zq-untrusted-text";
    const base = passingSnapshot().pr;
    assert.ok(base.ok);
    const chain = context({}, { externalReviewRequired: true });
    const result = universalGate(
      chain.inputs,
      chain.config,
    )(
      passingSnapshot({
        pr: readable({
          ...base.value,
          title: hostile,
          body: hostile,
          headBranch: hostile,
          draft: true,
        }),
        bodyTrust: readable({
          trusted: false,
          lastEditor: hostile,
          specLines: [],
          holds: [hostile],
          requiredEvidence: [hostile],
        }),
        threads: readable([{ ...thread(false), body: hostile }]),
        externalVerdict: readable({ kind: "stalled", reason: hostile }),
      }),
    );
    assert.ok(result.kind === "blocked" && result.blockers.length >= 4);
    assert.ok(!JSON.stringify(result).includes(hostile));
  });
});

describe("decideStop", () => {
  it("posts a notice exactly for refuse", () => {
    const notices = (snapshot: Partial<PrSnapshot>, inputs: Partial<GateInputs> = {}): boolean => {
      const decision = decideStop(
        mergeEligibility(passingSnapshot(snapshot), passingInputs(inputs)),
      );
      return decision.kind !== "merge" && decision.notice;
    };
    assert.equal(notices({ threads: readable([thread(false)]) }), true);
    assert.equal(notices({ consent: readable({ granted: false, authorTrusted: true }) }), false);
    assert.equal(notices({}, { checks: { head: HEAD, verdict: "pending" } }), false);
    assert.equal(notices({ mergeability: readable({ conflicts: "unknown" }) }), false);
    assert.equal(notices(withVerdict(null)), false);
  });

  it("refuses a route without a target and an empty blocker list is an error", () => {
    const broken: GateResult = {
      kind: "blocked",
      blockers: [{ predicate: "p", reason: "r", message: "m", stop: "route" }],
    };
    const decision = decideStop(broken);
    assert.ok(decision.kind === "refuse");
    assert.equal(decision.notice, true);
    assert.throws(() => decideStop({ kind: "blocked", blockers: [] }), TypeError);
  });
});

describe("recheckAtMerge", () => {
  it("re-evaluates every universal predicate on the new snapshot", () => {
    assert.deepEqual(recheckAtMerge(passingSnapshot(), passingInputs(), HEAD), {
      kind: "pass",
      head: HEAD,
    });
    const revoked = passingSnapshot({ consent: readable({ granted: false, authorTrusted: true }) });
    assert.equal(outcome(recheckAtMerge(revoked, passingInputs(), HEAD)), "skip:no-consent");
    const held = passingSnapshot({
      bodyTrust: readable({
        trusted: true,
        lastEditor: "alice",
        specLines: [],
        holds: ["wait"],
        requiredEvidence: [],
      }),
    });
    assert.equal(outcome(recheckAtMerge(held, passingInputs(), HEAD)), "refuse:hold");
  });

  it("ends quietly when the head moved after the gate passed", () => {
    assert.equal(
      outcome(recheckAtMerge(passingSnapshot(), passingInputs(), OTHER)),
      "skip:head-moved",
    );
  });

  it("does not merge when the head cannot be re-read", () => {
    const result = recheckAtMerge(passingSnapshot({ pr: unreadable() }), passingInputs(), HEAD);
    assert.equal(decideStop(result).kind, "wait");
  });

  it("checks the same predicate list the gate evaluated, added predicates included", () => {
    // A policy predicate that is not marked for the merge point and changes its mind.
    let allowed = true;
    const added: AnyPredicate = {
      id: "policy-freeze",
      inputs: [],
      check: () =>
        allowed
          ? "pass"
          : { predicate: "policy-freeze", reason: "frozen", message: "Frozen.", stop: "refuse" },
      onUnreadable: "refuse",
      onFail: "refuse",
    };
    const gateWithPolicy = createGate(undefined, [...UNIVERSAL_PREDICATES, added]);
    assert.equal(outcome(gateWithPolicy.evaluate(passingSnapshot(), passingInputs())), "merge");
    allowed = false;
    assert.equal(
      outcome(gateWithPolicy.recheck(passingSnapshot(), passingInputs(), HEAD)),
      "refuse:frozen",
    );
    assert.equal(
      outcome(
        recheckAtMerge(passingSnapshot(), passingInputs(), HEAD, undefined, [
          ...UNIVERSAL_PREDICATES,
          added,
        ]),
      ),
      "refuse:frozen",
    );
    assert.equal(
      outcome(gateWithPolicy.recheck(passingSnapshot(), passingInputs(), OTHER)),
      "skip:head-moved",
    );
  });
});
