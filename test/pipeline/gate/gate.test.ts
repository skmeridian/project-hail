import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { REVIEW_STAGE_CASES } from "../../config/reviewStageCases.js";
import {
  DEFAULT_GATE_CONFIG,
  NO_HOST_RULES,
  UNIVERSAL_PREDICATES,
  checksGreen,
  decideStop,
  evaluateGate,
  universalGate,
  boundStop,
  conditionsAtQueue,
  createGate,
  recheckAtMerge,
} from "../../../src/pipeline/gate/index.js";
import type { AnyPredicate, GateContext, GateInputs } from "../../../src/pipeline/gate/index.js";
import type { EditState } from "../../../src/forge/types.js";
import { readable, unreadable } from "../../../src/pipeline/types.js";
import type { GateResult, PrSnapshot, SnapshotField } from "../../../src/pipeline/types.js";
import {
  ALICE_ID,
  BOT_ID,
  HEAD,
  OTHER,
  context,
  passingInputs,
  passingSnapshot,
} from "./fixtures.js";

const reply = (published = true) => ({
  author: { login: "alice", id: ALICE_ID },
  body: "Done.",
  published,
});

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
  const chain = "externalVerdict" in snapshot ? { externalReview: "required" as const } : {};
  const ctx = context(inputs, { ...chain, ...config });
  return outcome(universalGate(ctx.inputs, ctx.config)(passingSnapshot(snapshot)));
}

/** The check at the merge point, given what the default gate was given. */
const recheck = (snapshot: PrSnapshot, inputs: GateInputs, expectedHead: string): GateResult =>
  recheckAtMerge(snapshot, inputs, expectedHead, DEFAULT_GATE_CONFIG, UNIVERSAL_PREDICATES);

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
        changeRequests: readable({
          clearTag: "bot:clear-review",
          fixTag: "bot:fix",
          startsFixer: false,
          standing: [
            {
              reviewId: "7",
              accountId: "42",
              trusted: false,
              ...{ listed: false, writes: "yes" as const },
              unread: false,
              submittedAt: "2026-01-01T12:00:00Z",
            },
          ],
          uncounted: [],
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
    ["a comment nobody handled yet", {}, { newComments: readable(true) }, "wait:new-comments"],
    [
      "an off whose author's role cannot be read",
      ...([{}, { newComments: readable("role-unread" as const) }] as const),
      "wait:command-role-unread",
    ],
    ["unreadable new comments", {}, { newComments: unreadable() }, "wait:unreadable"],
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
      "scans that are switched off",
      {},
      {
        secrets: { head: HEAD, outcome: "not-scanned" },
        vulnerabilities: { head: HEAD, outcome: "not-scanned" },
      },
      "merge",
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
    [
      "pending checks",
      {},
      { checks: { head: HEAD, verdict: "pending", hostRules: NO_HOST_RULES } },
      "park:checks-pending",
    ],
    [
      "a missing required check",
      {},
      { checks: { head: HEAD, verdict: "missing", hostRules: NO_HOST_RULES } },
      "park:checks-missing",
    ],
    [
      "red checks",
      {},
      { checks: { head: HEAD, verdict: "red", hostRules: NO_HOST_RULES } },
      "route:run.fixer:checks-red",
    ],
    [
      "unreadable checks",
      {},
      { checks: { head: HEAD, verdict: "unreadable", hostRules: NO_HOST_RULES } },
      "wait:checks-unreadable",
    ],
    [
      "green checks for another commit",
      {},
      { checks: { head: OTHER, verdict: "green", hostRules: NO_HOST_RULES } },
      "retry:checks-wrong-head",
    ],
    [
      "checks that could not be read just now",
      {},
      { checks: { head: HEAD, verdict: "unreadable", transient: true, hostRules: NO_HOST_RULES } },
      "retry:checks-transient",
    ],
    [
      "a required check that names no producer",
      {},
      {
        checks: {
          head: HEAD,
          verdict: "missing",
          reason: "required-unbound",
          hostRules: NO_HOST_RULES,
        },
      },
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

  it("says whether a required check is late or none is required at all", () => {
    const textFor = (reason: string): string => {
      const checks = { head: HEAD, verdict: "missing", reason, hostRules: NO_HOST_RULES } as const;
      const result = mergeEligibility(passingSnapshot(), passingInputs({ checks }));
      const decision = decideStop(result);
      return decision.kind === "merge" ? "" : decision.blocker.message;
    };
    assert.match(textFor("checks-missing"), /has not reported/u);
    assert.match(textFor("no-checks-configured"), /^No check is required.*checks\.required/u);
  });

  it("passes with an external approval at the head and with resolved threads", () => {
    assert.equal(
      gate({
        externalVerdict: readable({ kind: "approved", at: HEAD, by: ["reviewer-a"] }),
        threads: readable([thread(true)]),
      }),
      "merge",
    );
  });

  it("refuses on red checks when configured not to route to the fixer", () => {
    assert.equal(
      gate(
        {},
        { checks: { head: HEAD, verdict: "red", hostRules: NO_HOST_RULES } },
        { fixOnRedChecks: false },
      ),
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
      gate({ externalVerdict: transient }, {}, { externalReview: "required" as const }),
      "retry:read-transient",
    );
    assert.equal(gate({}, { pendingInstruction: transient }), "retry:read-transient");
  });
});

describe("external review is required by configuration, never by the verdict's absence", () => {
  const chain = { externalReview: "required" as const };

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
    const off = { externalReview: "off" as const };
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
  const pending = { checks: { head: HEAD, verdict: "pending", hostRules: NO_HOST_RULES } } as const;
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
    const unread = {
      checks: { head: HEAD, verdict: "unreadable", hostRules: NO_HOST_RULES },
    } as const;
    assert.equal(
      outcome(at(T(9_000_000), { ...unread, headSince: T(0) }, { waitExpiryMs: 1000 })),
      "wait:checks-unreadable",
    );
    const future = { reason: "checks-pending", since: T(9000) };
    const result = at(T(5000), { ...pending, waitingSince: future }, { parkExpiryMs: 500 });
    assert.ok(result.kind === "blocked");
    assert.deepEqual(result.blockers[0]?.expiresAt, T(5500));
  });

  it("counts the limit of the external review from the end of a pause that holds it up", () => {
    const config = {
      externalReview: "required",
      expiryMs: { "external-pending": 1000 },
    } as const;
    const look = (takenAt: Date, externalPausedUntil: Date | null): GateResult => {
      const ctx = context({ headSince: T(0), externalPausedUntil }, config);
      const externalVerdict = readable({ kind: "waiting", on: ["second"] } as const);
      return universalGate(ctx.inputs, ctx.config)(passingSnapshot({ takenAt, externalVerdict }));
    };
    assert.equal(outcome(look(T(5000), null)), "refuse:external-pending-expired");
    assert.equal(outcome(look(T(5000), T(9000))), "park:external-pending");
    assert.equal(outcome(look(T(9999), T(9000))), "park:external-pending");
    assert.equal(outcome(look(T(10_000), T(9000))), "refuse:external-pending-expired");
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
    ["changeRequests", "wait:unreadable"],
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
      passingInputs({ checks: { head: HEAD, verdict: "pending", hostRules: NO_HOST_RULES } }),
    );
    assert.ok(result.kind === "blocked");
    assert.deepEqual(
      result.blockers.map((blocker) => blocker.reason),
      ["hold", "threads-unresolved", "checks-pending"],
    );
    assert.equal(outcome(result), "refuse:hold");
  });

  it("says no-consent for a listed bot, with the sentence of that refusal", () => {
    const note = "a branch name asks no person, and a pull request by a listed bot needs one";
    const result = mergeEligibility(
      passingSnapshot({
        consent: readable({ granted: false, authorTrusted: true, listedBot: true, note }),
      }),
      passingInputs(),
    );
    assert.ok(result.kind === "blocked");
    assert.equal(result.blockers[0]?.reason, "no-consent");
    assert.equal(result.blockers[0]?.message, note);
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

  it("says for every condition what it means on the commit of a merge queue", () => {
    // A new condition fails here until somebody has decided: does it take Hail's own success back?
    const roles = (["takes-back", "needed", "reviews", "not-asked"] as const).map((role) => [
      role,
      conditionsAtQueue(role).map(({ id }) => id),
    ]);
    assert.deepEqual(Object.fromEntries(roles), {
      "takes-back": ["hold", "human-review", "threads-resolved"],
      needed: ["trusted-author", "consent"],
      reviews: ["approval-at-head", "external-review"],
      "not-asked": [
        "open",
        "budget",
        "review-policy",
        "pending-instruction",
        "secrets-clean",
        "vulns-within-policy",
        "lost-base-changes",
        "checks-green",
        "base-branch",
        "host-rules",
        "mergeable",
      ],
    });
    assert.equal(roles.flatMap(([, ids]) => ids).length, UNIVERSAL_PREDICATES.length);
  });

  it("names where a secret was found, when the scan says it", () => {
    const messageWith = (found?: readonly string[]) => {
      const secrets = { head: HEAD, outcome: "blocked", ...(found && { found }) } as const;
      const result = mergeEligibility(passingSnapshot(), passingInputs({ secrets }));
      assert.ok(result.kind === "blocked");
      return result.blockers.map((blocker) => blocker.message);
    };
    const line = "- src/a.ts:3 [github-token] GitHub token";
    assert.deepEqual(messageWith([line]), [`The secret scan stops this pull request:\n${line}`]);
    assert.deepEqual(messageWith(), ["The secret scan found a credential in the pull request."]);
  });

  it("writes blocker messages without untrusted text", () => {
    const hostile = "zq-untrusted-text";
    const base = passingSnapshot().pr;
    assert.ok(base.ok);
    const chain = context({}, { externalReview: "required" as const });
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

describe("the notice about open threads", () => {
  it("names each place without markup, and what a person can do", () => {
    const at = (path: string | null, line: number | null) => ({ ...thread(false), path, line });
    const threads = [at("src/auth.ts", 9), at("a`@bob\n.ts", null), at(null, null)];
    const result = mergeEligibility(
      passingSnapshot({ threads: readable([...threads, ...threads]) }),
      passingInputs(),
    );
    assert.ok(result.kind === "blocked");
    const message = result.blockers[0]?.message ?? "";
    assert.match(
      message,
      /^6 review thread\(s\) are unresolved: `src\/auth\.ts:9`, `a\?\?bob\?\.ts`, one not/u,
    );
    assert.match(
      message,
      /, 1 more\. Read each one on the code host, then resolve it there; the author of this pull request or anyone with write access can\./u,
    );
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
    assert.equal(
      notices({}, { checks: { head: HEAD, verdict: "pending", hostRules: NO_HOST_RULES } }),
      false,
    );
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
    assert.deepEqual(recheck(passingSnapshot(), passingInputs(), HEAD), {
      kind: "pass",
      head: HEAD,
    });
    const revoked = passingSnapshot({ consent: readable({ granted: false, authorTrusted: true }) });
    assert.equal(outcome(recheck(revoked, passingInputs(), HEAD)), "skip:no-consent");
    const held = passingSnapshot({
      bodyTrust: readable({
        trusted: true,
        lastEditor: "alice",
        specLines: [],
        holds: ["wait"],
        requiredEvidence: [],
      }),
    });
    assert.equal(outcome(recheck(held, passingInputs(), HEAD)), "refuse:hold");
  });

  it("ends quietly when the head moved after the gate passed", () => {
    assert.equal(outcome(recheck(passingSnapshot(), passingInputs(), OTHER)), "skip:head-moved");
  });

  it("does not merge when the head cannot be re-read", () => {
    const result = recheck(passingSnapshot({ pr: unreadable() }), passingInputs(), HEAD);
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
        recheckAtMerge(passingSnapshot(), passingInputs(), HEAD, DEFAULT_GATE_CONFIG, [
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

describe("review stages are required, advisory or off by configuration", () => {
  const levels = ["required", "advisory", "off"] as const;
  /** No verdict of either kind on record: only configuration can say what that means. */
  const nothing = { internalVerdict: readable(null), externalVerdict: readable(null) };
  const changes = (source: "internal" | "external") => {
    const base = passingSnapshot().internalVerdict;
    if (!base.ok || base.value === null) throw new Error("fixture");
    return readable({ ...base.value, source, verdict: "changes" as const });
  };

  for (const internalReview of levels) {
    for (const externalReview of levels) {
      it(`internal ${internalReview}, external ${externalReview}`, () => {
        const config = { internalReview, externalReview, allowUnreviewed: true };
        const expected =
          internalReview === "required"
            ? "route:run.internal-review:no-review-at-head"
            : externalReview === "required"
              ? "route:run.external-review:external-missing"
              : "merge";
        assert.equal(gate(nothing, {}, config), expected);
        // A stage that is not required never blocks, whatever its verdict says or fails to say.
        const loud = {
          internalVerdict:
            internalReview === "required" ? passingSnapshot().internalVerdict : changes("internal"),
          externalVerdict:
            externalReview === "required"
              ? readable({ kind: "approved" as const, at: HEAD, by: ["reviewer-a"] })
              : readable({ kind: "changes" as const, at: HEAD, findings: [] }),
        };
        assert.equal(gate(loud, {}, config), "merge");
        const unread = {
          ...(internalReview === "required" ? {} : { internalVerdict: unreadable() }),
          ...(externalReview === "required"
            ? { externalVerdict: loud.externalVerdict }
            : { externalVerdict: unreadable() }),
        };
        assert.equal(gate(unread, {}, config), "merge");
      });
    }
  }

  describe("a merge Hail writes needs a required stage or allowUnreviewed", () => {
    assert.equal(REVIEW_STAGE_CASES.length, 90);
    for (const c of REVIEW_STAGE_CASES) {
      it(`${c.refused ? "refuses" : "does not refuse"}: ${c.name}`, () => {
        // Every verdict a required stage needs is present and passing, so only the policy can refuse.
        const facts = {
          internalVerdict: passingSnapshot().internalVerdict,
          externalVerdict: readable({ kind: "approved" as const, at: HEAD, by: ["reviewer-a"] }),
        };
        const config = {
          internalReview: c.internal,
          externalReview: c.external,
          allowUnreviewed: c.allowUnreviewed,
          mergeWrites: c.mergeWrites,
        };
        assert.equal(gate(facts, {}, config), c.refused ? "refuse:unreviewed-merge" : "merge");
      });
    }

    it("refuses by default when the switches are absent", () => {
      const config = { internalReview: "advisory", externalReview: "advisory" } as const;
      assert.equal(gate({}, {}, config), "refuse:unreviewed-merge");
    });
  });

  it("requires the internal review by default and never infers otherwise from a missing verdict", () => {
    assert.equal(DEFAULT_GATE_CONFIG.internalReview, "required");
    assert.equal(DEFAULT_GATE_CONFIG.externalReview, "off");
    assert.equal(
      gate({ internalVerdict: readable(null) }),
      "route:run.internal-review:no-review-at-head",
    );
  });
});

describe("a thread is answered only by the bot or a trusted account, by id", () => {
  const by = (author: { login: string; id?: string } | null, body = "Done.") =>
    ({ author, body, published: true }) as never;
  const answered = (replies: readonly never[], inputs: Partial<GateInputs> = {}): string =>
    gate({ threads: readable([thread(true, replies)]) }, inputs);

  it("accepts the bot's own reply and a trusted account's", () => {
    const bot = { login: "hail-bot[bot]", id: BOT_ID };
    const reply = { ...(by(bot, "Declined. Spec: caching is opt-in") as object), id: "r1" };
    const declined = thread(true, [reply as never]);
    const settledReplies = [{ thread: declined.id, reply: "r1", at: "measured" as const }];
    const replyAuthors = { botId: BOT_ID, trustedIds: [ALICE_ID] };
    const recorded = { replyAuthors: { ...replyAuthors, settledReplies } };
    assert.equal(gate({ threads: readable([declined]) }, recorded), "merge");
    assert.equal(answered([by({ login: "alice", id: ALICE_ID })]), "merge");
  });

  it("does not accept anyone else, a login without an id, or an empty reply", () => {
    const unanswered = "refuse:threads-unanswered";
    // The thread's opener, or any other account, replying to itself.
    assert.equal(answered([by({ login: "bob", id: "2002" })]), unanswered);
    // A trusted login with no id, and an account renamed to a trusted login.
    assert.equal(answered([by({ login: "alice" })]), unanswered);
    assert.equal(answered([by({ login: "alice", id: "6006" })]), unanswered);
    assert.equal(answered([by({ login: "hail-bot[bot]" })]), unanswered);
    assert.equal(answered([by({ login: "alice", id: ALICE_ID }, "  \r\n")]), unanswered);
    assert.equal(answered([by({ login: "alice", id: "" })]), unanswered);
    // With no ids configured, nothing answers a thread.
    const none = { replyAuthors: { botId: null, trustedIds: [] } };
    assert.equal(answered([by({ login: "alice", id: ALICE_ID })], none), unanswered);
  });
});

it("takes a trusted person's reply only while it is still theirs", () => {
  const alice = { login: "alice", id: ALICE_ID };
  const carol = { login: "carol", id: "3003" };
  const answered = (state: EditState): string =>
    gate(
      {
        threads: readable([
          thread(true, [{ author: alice, body: "Fine as it is.", published: true, ...state }]),
        ]),
      },
      { replyAuthors: { botId: BOT_ID, trustedIds: [ALICE_ID, "3003"] } },
    );
  const unanswered = "refuse:threads-unanswered";
  assert.equal(answered({ edited: false, minimized: false }), "merge");
  assert.equal(answered({ edited: true, lastEditor: alice }), "merge", "changed by its author");
  assert.equal(answered({ edited: true, lastEditor: carol }), "merge", "by another trusted one");
  const stranger = { login: "alice", id: "6006" };
  assert.equal(answered({ edited: true, lastEditor: stranger }), unanswered, "a namesake");
  assert.equal(answered({ edited: true, lastEditor: { login: "alice" } }), unanswered, "no id");
  assert.equal(answered({ edited: true, lastEditor: null }), unanswered, "nobody knows who");
  assert.equal(answered({ edited: false, minimized: true }), unanswered, "hidden");
  // A code host that never names an editor: a changed reply cannot be recognised there.
  assert.equal(answered({ edited: true }), "merge");
  assert.equal(answered({}), "merge");
});

it("takes no reply for a person's when its trusted account is also a listed bot", () => {
  const alice = { login: "Alice", id: ALICE_ID };
  const answered = (ids: string[], logins: string[]): string =>
    gate(
      { threads: readable([thread(true, [{ author: alice, body: "Done.", published: true }])]) },
      { replyAuthors: { botId: BOT_ID, trustedIds: [ALICE_ID], bots: { ids, logins } } },
    );
  assert.equal(answered([BOT_ID], ["hail-bot[bot]"]), "merge");
  assert.equal(answered([ALICE_ID], []), "refuse:threads-unanswered");
  assert.equal(answered([], ["alice"]), "refuse:threads-unanswered");
});

describe("the bot's own reply answers a thread only in a canonical form", () => {
  const bot = { login: "hail-bot[bot]", id: BOT_ID };
  const answered = (body: string, verified?: readonly string[], of = "T"): string => {
    const answer = thread(true, [{ author: bot, body, published: true }]);
    return gate(
      { threads: readable([{ ...answer, id: "T" }]) },
      {
        replyAuthors: {
          botId: BOT_ID,
          trustedIds: [ALICE_ID],
          ...(verified
            ? {
                verifiedFixes: verified.map((sha) => ({
                  thread: of,
                  sha,
                  at: "measured" as const,
                })),
              }
            : {}),
        },
      },
    );
  };
  const unanswered = "refuse:threads-unanswered";

  it("accepts a fix measured on another head only when a review is required at this one", () => {
    const answer = thread(true, [
      { author: bot, body: `Fixed in ${HEAD}. Test: test/a.test.ts`, published: true },
    ]);
    const at = (measured: "measured" | "contained", config: Partial<GateContext["config"]>) =>
      gate(
        {
          threads: readable([{ ...answer, id: "T" }]),
          ...(config.externalReview === "required"
            ? { externalVerdict: readable({ kind: "approved", at: HEAD, by: ["second-reader"] }) }
            : {}),
        },
        {
          replyAuthors: {
            ...{ botId: BOT_ID, trustedIds: [ALICE_ID] },
            verifiedFixes: [{ thread: "T", sha: HEAD, at: measured }],
          },
        },
        { allowUnreviewed: true, ...config },
      );
    for (const internalReview of ["off", "advisory"] as const) {
      for (const externalReview of ["off", "advisory"] as const) {
        const config = { internalReview, externalReview };
        assert.equal(at("contained", config), unanswered, "nothing would see it undone");
        assert.equal(at("measured", config), "merge");
      }
      assert.equal(at("contained", { internalReview, externalReview: "required" }), "merge");
    }
    assert.equal(at("contained", { internalReview: "required", externalReview: "off" }), "merge");
  });

  it("does not go by the words of a decline or a deferral, which others can change", () => {
    assert.equal(answered("Done."), unanswered);
    assert.equal(answered("Declined. Spec: caching is opt-in"), unanswered);
    assert.equal(answered("Deferred to #12."), unanswered);
  });

  it("counts Fixed in only for a verified commit and only with a test named", () => {
    const body = `Fixed in ${HEAD.slice(0, 9)}.\r\nTest: test/widgets/list.test.ts`;
    assert.equal(answered(body), unanswered, "no claim was verified");
    assert.equal(answered(body, [OTHER]), unanswered, "another commit was verified");
    assert.equal(answered(body, [HEAD]), "merge");
    assert.equal(answered(body, [HEAD], "other"), unanswered, "verified for another thread");
    const long = "a".repeat(64);
    assert.equal(answered(`Fixed in ${long}. Test: x`, [long]), "merge", "a SHA-256 commit id");
    assert.equal(answered(`Fixed in ${HEAD.slice(0, 9)}.`, [HEAD]), unanswered, "names no test");
    assert.equal(answered("Fixed in abc. Test: x", [HEAD]), unanswered, "names no commit");
    for (const sha of ["ab".repeat(20), "ab".repeat(32)]) {
      assert.equal(answered(`Fixed in ${sha}. Test: x`, [sha]), "merge", String(sha.length));
      assert.equal(answered(`Fixed in ${sha}. Test: x`, [HEAD]), unanswered);
    }
  });
});

describe("a rate limit is a wait until the stated time", () => {
  it("carries retryAt, has no expiry and does not turn into a refusal", () => {
    const retryAt = new Date(5_000_000);
    const limited = { ok: false, why: "rate-limited", retryAt } as const;
    const waitingSince = { reason: "rate-limited", since: new Date(0) };
    for (const snapshot of [{ threads: limited }, { mergeability: limited }]) {
      const result = universalGate(passingInputs({ waitingSince }), {
        ...DEFAULT_GATE_CONFIG,
        waitExpiryMs: 1,
      })(passingSnapshot({ ...snapshot, takenAt: new Date(4_000_000) }));
      assert.ok(result.kind === "blocked");
      const blocker = result.blockers[0];
      assert.deepEqual([blocker?.stop, blocker?.reason], ["wait", "rate-limited"]);
      assert.deepEqual(blocker?.retryAt, retryAt);
      assert.equal(blocker?.expiresAt, undefined);
    }
    const inCheck = universalGate(passingInputs({ pendingInstruction: limited }))(
      passingSnapshot(),
    );
    assert.ok(inCheck.kind === "blocked");
    assert.deepEqual(inCheck.blockers[0]?.retryAt, retryAt);
  });
});

describe("the notice for a required check that names no producer", () => {
  const messageFor = (unbound?: GateInputs["checks"]["unbound"]): string => {
    const checks: GateInputs["checks"] = {
      ...{ head: HEAD, verdict: "missing", reason: "required-unbound", hostRules: NO_HOST_RULES },
      ...(unbound === undefined ? {} : { unbound }),
    };
    const result = checksGreen.check(passingSnapshot(), context({ ...passingInputs(), checks }));
    assert.ok(result !== "pass" && "message" in result);
    return result.message;
  };

  it("says who reported it, without advising to trust them", () => {
    const text = messageFor([
      { name: "build", reportedBy: ["app:4242", "user:77"] },
      { name: "deploy", reportedBy: [] },
    ]);
    assert.match(text, /`build`: reported at this commit by `app:4242`, `user:77`\./u);
    assert.match(text, /`deploy`: nothing with an id has reported it/u);
    assert.match(text, /Anyone who can post a check can choose its name/u);
    assert.doesNotMatch(messageFor([{ name: "deploy", reportedBy: [] }]), /Anyone/u);
    assert.doesNotMatch(messageFor(), /reported/u);
  });

  it("quotes names and ids as data and keeps the list short", () => {
    const text = messageFor([
      { name: "a`@octo-org/all <b>\n# hi", reportedBy: ["app:1:workflow:x`](https://e.test)"] },
      { name: "many", reportedBy: Array.from({ length: 8 }, (_, i) => `app:${String(i)}`) },
      ...Array.from({ length: 6 }, (_, i) => ({ name: `c${String(i)}`, reportedBy: [] })),
    ]);
    assert.doesNotMatch(text, /[@<>()[\]#\n]/u);
    assert.equal((text.match(/`/gu) ?? []).length % 2, 0);
    assert.match(text, /`app:4`, 3 more\./u);
    assert.match(text, /`c2`: .* 3 more\. Anyone/u);
  });
});
