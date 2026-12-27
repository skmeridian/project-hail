import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { decideLoop as decide } from "../../../src/pipeline/limits/governor.js";
import { DEFAULT_LOOP_LIMITS } from "../../../src/pipeline/limits/loopTypes.js";
import type {
  ExtendGrant,
  LoopDecision,
  LoopLimitsConfig,
  LoopState,
} from "../../../src/pipeline/limits/loopTypes.js";
import { measureChange } from "../../../src/pipeline/limits/measure.js";
import type { ReviewRound } from "../../../src/pipeline/limits/progress.js";
import type { UnmeasuredSize } from "../../../src/pipeline/limits/sizeTypes.js";
import { limitNoticeKind, toLoopVerdict } from "../../../src/pipeline/limits/verdict.js";
import { buildNotice } from "../../../src/pipeline/notices.js";
import { LIMIT_BOUNDS } from "../../../src/util/limitBounds.js";

const T0 = new Date("2026-03-01T00:00:00Z");
const after = (minutes: number): Date => new Date(T0.getTime() + minutes * 60_000);
const NONE = { lockfiles: [], excludedPaths: [] };
const TREE = { baseGeneratedPaths: [], manifestPaths: [], baseManifestPaths: [] };
const lines = (count: number) =>
  measureChange([{ path: "src/a.ts", addedLines: count, deletedLines: 0 }], NONE, TREE);

const state = (over: Partial<LoopState> = {}): LoopState => ({
  step: "fix",
  headSha: "h1",
  roundsAtHead: 0,
  roundsForPr: 0,
  checks: { review: 0, external: null },
  unanswered: { atHead: 0, forPr: 0 },
  conflict: null,
  fixedHeads: [],
  history: [],
  size: { pr: lines(10) },
  work: [{ from: T0, to: null }],
  loopStartedAt: T0,
  now: after(5),
  grants: [],
  ...over,
});

/** A stop or a park. */
type Noticed = { readonly notice: object };

/** Decides about a change that was measured. */
function decideLoop(
  from: LoopState,
  config: LoopLimitsConfig,
): Exclude<LoopDecision, { kind: "unmeasured" }> {
  const decision = decide(from, config);
  assert.ok(decision.kind !== "unmeasured");
  return decision;
}

const grant = (over: Partial<ExtendGrant>): ExtendGrant => ({
  id: "g1",
  limit: "fix.max_rounds_per_pr",
  amount: 1,
  used: 0,
  grantedAt: T0,
  expiresAt: after(60),
  grantedBy: "1001",
  ...over,
});

const CONFIG = DEFAULT_LOOP_LIMITS;
/** The room of a small change is what one fix may change. */
const ROOM = { lineAllowance: CONFIG.size.fix.maxChangedLinesPerRound.max };
const CONTINUE = { kind: "continue", warnings: [], consume: [], ...ROOM };
const A = { source: "internal", path: "src/a.ts", line: null, titleHash: "hash-a" } as const;
const stuck: ReviewRound[] = [1, 2, 3, 4].map((n) => ({
  headSha: `h${n}`,
  source: "internal",
  findings: [A],
  attempted: [A],
  untestable: [],
}));

describe("decideLoop", () => {
  it("continues when nothing is reached", () => {
    assert.deepEqual(decideLoop(state(), CONFIG), CONTINUE);
  });

  it("stops at the per-head round limit with one notice, and a new head starts again", () => {
    const max = CONFIG.rounds.fix.perHead.max;
    assert.equal(
      decideLoop(state({ roundsAtHead: max - 1, roundsForPr: max - 1 }), CONFIG).kind,
      "continue",
    );
    const decision = decideLoop(state({ roundsAtHead: max, roundsForPr: max }), CONFIG);
    assert.equal(decision.kind, "stop");
    assert.equal(decision.limit, "fix.max_rounds_per_head");
    assert.equal(decision.notice.reason, "limit-fix-max-rounds-per-head");
    assert.ok(decision.notice.actions.length >= 2);
    const moved = state({ headSha: "h2", roundsAtHead: 0, roundsForPr: max });
    assert.equal(decideLoop(moved, CONFIG).kind, "continue");
  });

  it("allows four fixes at one commit by default, and eight for the pull request", () => {
    assert.equal(CONFIG.rounds.fix.perHead.max, 4);
    assert.equal(CONFIG.rounds.fix.perPr.max, 8);
  });

  it("a new head cannot reset the life-time count", () => {
    const max = CONFIG.rounds.fix.perPr.max;
    const decision = decideLoop(
      state({ headSha: "h9", roundsAtHead: 0, roundsForPr: max }),
      CONFIG,
    );
    assert.ok(decision.kind !== "continue");
    assert.equal(decision.limit, "fix.max_rounds_per_pr");
  });

  it("with the defaults, eight fixes and the review of each fit under ten reviews", () => {
    const may = (step: "review" | "fix", roundsForPr: number) =>
      decideLoop(state({ step, headSha: `h${roundsForPr}`, roundsForPr }), CONFIG).kind;
    let reviews = 0;
    let fixes = 0;
    while (may("review", reviews) === "continue") {
      reviews += 1;
      if (may("fix", fixes) !== "continue") break;
      fixes += 1;
    }
    assert.deepEqual({ fixes, reviews }, { fixes: 8, reviews: 9 });
    assert.equal(may("review", reviews), "continue", "the fixes ran out, not the reviews");
    assert.equal(may("fix", fixes), "park");
  });

  it("uses the limits of the step that is about to run", () => {
    const review = CONFIG.rounds.review.perPr.max;
    assert.equal(decideLoop(state({ step: "fix", roundsForPr: review - 1 }), CONFIG).kind, "park");
    const decision = decideLoop(state({ step: "external", roundsAtHead: 3 }), CONFIG);
    assert.ok(decision.kind !== "continue");
    assert.equal(decision.limit, "external.max_rounds_per_head");
  });

  describe("a fix and the review that checks it", () => {
    const reviews = CONFIG.rounds.review.perPr.max;
    const externals = CONFIG.rounds.external.perPr.max;

    it("no fix starts when no review round is left to check it", () => {
      const last = { checks: { review: reviews - 1, external: null } };
      assert.equal(decideLoop(state(last), CONFIG).kind, "continue");
      const decision = decideLoop(state({ checks: { review: reviews, external: null } }), CONFIG);
      assert.equal(decision.kind, "park");
      assert.equal(decision.limit, "review.max_rounds_per_pr");
      assert.match(decision.notice.what, /No review round is left/u);
      const required = decideLoop(state({ checks: { review: 0, external: externals } }), CONFIG);
      assert.ok(required.kind !== "continue");
      assert.equal(required.limit, "external.max_rounds_per_pr");
      // Only a fix needs a review after it.
      const review = state({ step: "review", checks: { review: 0, external: externals } });
      assert.equal(decideLoop(review, CONFIG).kind, "continue");
    });

    it("a grant of the fix limit buys the fix and the reviews of the head it pushes", () => {
      const grants = [grant({ used: 1, headSha: "h1" })];
      const checks = { review: reviews, external: externals };
      const fixedHeads = [{ head: "h2", from: "h1", review: false, external: false }];
      const base = { checks, grants, fixedHeads };
      const atFix = { ...base, headSha: "h1", roundsForPr: CONFIG.rounds.fix.perPr.max };
      const kind = (over: Partial<LoopState>) => decideLoop(state(over), CONFIG).kind;
      assert.equal(kind(atFix), "continue");
      for (const [step, roundsForPr] of [
        ["review", reviews],
        ["external", externals],
      ] as const) {
        const atCheck = { ...base, step, roundsForPr, headSha: "h2" };
        assert.equal(kind(atCheck), "continue");
        assert.equal(kind({ ...atCheck, headSha: "h9" }), "park", "another head cannot use it");
        assert.equal(kind({ ...atCheck, roundsForPr: roundsForPr + 1 }), "park");
      }
      const optional = { ...base, checks: { review: reviews, external: null } };
      const external = { step: "external", roundsForPr: externals, headSha: "h2" } as const;
      assert.equal(kind({ ...optional, ...external }), "park");
    });

    it("a grant for one commit raises no limit of the whole pull request", () => {
      const perHead = grant({ limit: "fix.max_rounds_per_head", used: 1, headSha: "h1" });
      const over = { grants: [perHead], headSha: "h1" };
      const atFix = state({ ...over, roundsForPr: CONFIG.rounds.fix.perPr.max });
      assert.equal(decideLoop(atFix, CONFIG).kind, "park");
      const unchecked = state({ ...over, checks: { review: reviews, external: null } });
      assert.equal(decideLoop(unchecked, CONFIG).kind, "park");
    });

    it("the text of a limit for the whole pull request does not send anyone to push a commit", () => {
      for (const step of ["review", "fix", "external"] as const) {
        const { max } = CONFIG.rounds[step].perPr;
        const decision = decideLoop(state({ step, roundsForPr: max }), CONFIG);
        assert.ok(decision.kind !== "continue");
        assert.match(decision.notice.why, /New commits do not reset this count/u);
        // Past the fixes a person can push one: it is reviewed. No other count leaves room for that.
        const advice = decision.notice.actions.join(" ");
        assert.equal(/by hand and push/u.test(advice), step === "fix", advice);
      }
      const { max } = CONFIG.rounds.fix.perPr;
      const pushed = state({ step: "review", headSha: "by-hand", roundsForPr: max + 1 });
      assert.equal(decideLoop(pushed, CONFIG).kind, "continue");
    });

    it("a park says exactly how to resume, and that a new commit does not", () => {
      const parks: [Partial<LoopState>, RegExp][] = [
        [{ step: "review", roundsForPr: reviews }, /one more round/u],
        [{ now: after(13 * 60) }, /the configured time once more/u],
        [{ history: stuck }, /one more round/u],
        [
          { step: "external", unanswered: { atHead: 0, forPr: CONFIG.unanswered.perPr.max } },
          /one more request/u,
        ],
      ];
      for (const [over, bought] of parks) {
        const decision = decideLoop(state(over), CONFIG);
        assert.equal(decision.kind, "park");
        const advice = decision.notice.actions.join(" ");
        assert.match(advice, /^.*To resume, a maintainer comments bot:extend, which allows/u);
        assert.match(advice, /A new commit does not resume it\./u);
        assert.match(advice, bought);
      }
      // What the loop no longer does itself, a person can do by hand and push.
      const { fix, update } = CONFIG.rounds;
      for (const [over, bought] of [
        [{ roundsForPr: fix.perPr.max }, /allows one more fix and its review/u],
        [{ step: "update", roundsForPr: update.perPr.max }, /allows one more update/u],
      ] as const) {
        const { kind, notice } = decideLoop(state(over), CONFIG) as Extract<LoopDecision, Noticed>;
        assert.equal(kind, "park");
        assert.match(notice.actions.join(" "), bought);
        assert.doesNotMatch(notice.actions.join(" "), /does not resume/u);
      }
      // A smaller change does help at a size limit, so nothing of the kind is said there.
      const size = decideLoop(state({ size: { pr: lines(1001) } }), CONFIG);
      assert.ok(size.kind !== "continue");
      assert.doesNotMatch(size.notice.actions.join(" "), /does not resume/u);
    });
  });

  describe("the room a fix has", () => {
    const LIMIT = CONFIG.size.pr.maxChangedLines.max;
    const PER_ROUND = CONFIG.size.fix.maxChangedLinesPerRound.max;
    const ask = (changed: number, over: Partial<LoopState> = {}, config = CONFIG) =>
      decideLoop(state({ size: { pr: lines(changed) }, ...over }), config);
    const room = (...args: Parameters<typeof ask>) => {
      const decision = ask(...args);
      return decision.kind === "continue" ? decision.lineAllowance : decision.kind;
    };

    it("no fix starts when it could not add a line, and the review of the same change does", () => {
      assert.equal(room(LIMIT - 1), 1);
      const full = ask(LIMIT);
      assert.equal(full.kind, "stop");
      assert.equal(full.limit, "pr.max_changed_lines");
      assert.match(full.notice.what, /A fix would take the change over a size limit/u);
      assert.match(full.notice.actions.join(" "), /bot:extend/u);
      assert.equal(ask(LIMIT, { step: "review" }).kind, "continue");
    });

    it("a pull request that starts at 550 lines has 50 lines for its fixes, by default", () => {
      assert.equal(room(550), 50);
      assert.equal(ask(600, { step: "review" }).kind, "continue");
      // A fix that took more than it was told is not reviewed: a person decides.
      const over = ask(601, { step: "review" });
      assert.equal(over.kind, "stop");
      assert.equal(over.limit, "pr.max_changed_lines");
      assert.match(over.notice.actions.join(" "), /bot:extend/u);
    });

    it("a fix is told the smallest of what the limits leave", () => {
      assert.equal(room(10), PER_ROUND);
      assert.equal(room(LIMIT - 20), 20);
      const fixes = { changedLinesBefore: 100, changedLinesByFixes: 195 };
      const { floorLines } = CONFIG.size.fix.maxGrowth;
      assert.equal(room(10, { size: { pr: lines(10), fixes } }), floorLines - 195);
      const spent = { ...fixes, changedLinesByFixes: floorLines };
      const grown = ask(10, { size: { pr: lines(10), fixes: spent } });
      assert.ok(grown.kind !== "continue");
      assert.equal(grown.limit, "fix.max_growth");
    });

    it("an extension makes room, and a limit that only warns leaves it up to the ceiling", () => {
      const more = grant({ limit: "pr.max_changed_lines", amount: 40 });
      assert.equal(room(LIMIT, { grants: [more] }), 40);
      const maxChangedLines = { max: LIMIT, action: "warn" } as const;
      const size = { ...CONFIG.size, pr: { ...CONFIG.size.pr, maxChangedLines } };
      const { ceiling } = LIMIT_BOUNDS["pr.max_changed_lines"];
      assert.equal(room(ceiling - 5, {}, { ...CONFIG, size }), 5);
      assert.equal(room(ceiling, {}, { ...CONFIG, size }), "stop");
    });
  });

  it("requests nobody answered have an allowance of their own, and only for asking again", () => {
    const { max } = CONFIG.unanswered.perHead;
    const ask = (over: Partial<LoopState>) =>
      decideLoop(state({ step: "external", ...over }), CONFIG);
    const spentHere = { atHead: max, forPr: max };
    assert.equal(ask({ unanswered: { atHead: max - 1, forPr: max } }).kind, "continue");
    const spent = ask({ unanswered: spentHere });
    assert.equal(spent.kind, "stop");
    assert.equal(spent.limit, "external.max_unanswered_per_head");
    assert.match(spent.notice.what, /gave no verdict/u);
    assert.equal(decideLoop(state({ unanswered: spentHere }), CONFIG).kind, "continue");
    const more = grant({ limit: "external.max_unanswered_per_head", headSha: "h1" });
    assert.equal(ask({ unanswered: spentHere, grants: [more] }).kind, "continue");
    assert.equal(ask({ unanswered: spentHere, grants: [{ ...more, headSha: "h0" }] }).kind, "stop");
  });

  it("parks when the time limit has passed, and fails closed on an unreadable clock", () => {
    const late = decideLoop(state({ now: after(12 * 60 + 1) }), CONFIG);
    assert.equal(late.kind, "park");
    assert.equal(late.limit, "max_elapsed");
    assert.equal(decideLoop(state({ now: after(12 * 60) }), CONFIG).kind, "continue");
    // A pull request that was open for a month and hardly worked is within the limit.
    const idle = { now: after(29 * 24 * 60), work: [{ from: after(0), to: after(60) }] };
    assert.equal(decideLoop(state(idle), CONFIG).kind, "continue");
    // No extension can cover a time nobody can read, so waiting for one would be waiting for nothing.
    assert.equal(decideLoop(state({ loopStartedAt: new Date(Number.NaN) }), CONFIG).kind, "stop");
  });

  it("a size limit stops the loop with a finding that is never fixable", () => {
    const decision = decideLoop(state({ size: { pr: lines(1501) } }), CONFIG);
    assert.equal(decision.kind, "stop");
    assert.equal(decision.limit, "pr.max_changed_lines");
    assert.equal(decision.finding?.fixable, false);
    assert.match(decision.notice.what, /cannot make a change smaller/u);
    assert.match(decision.notice.actions.join(" "), /Split the change/u);
  });

  it("a warn-only size limit continues with a warning", () => {
    const big = measureChange(
      [{ path: "src/a.ts", addedLines: 5, deletedLines: 0, linesBefore: 900, linesAfter: 1001 }],
      NONE,
      TREE,
    );
    const warned = decideLoop(state({ size: { pr: big } }), CONFIG);
    assert.equal(warned.kind, "continue");
    assert.deepEqual(
      warned.warnings.map((warning) => warning.key),
      ["limit.file.max_lines"],
    );
  });

  describe("a change that could not be measured", () => {
    const LINES = LIMIT_BOUNDS["pr.max_changed_lines"].ceiling;
    const FILES = LIMIT_BOUNDS["pr.max_files"].ceiling;
    const unread = (
      changedLines: number | null,
      files: number | null,
      unmeasured: UnmeasuredSize["unmeasured"] = "file-list-unreadable",
    ) => ({ unmeasured, totals: { changedLines, files } }) as const;
    const warnOnly = { action: "warn" } as const;
    const pr = {
      maxChangedLines: { max: LINES, ...warnOnly },
      maxFiles: { max: FILES, ...warnOnly },
    };
    const lenient = { ...CONFIG, size: { ...CONFIG.size, pr } };

    it("never continues below the hard ceiling, whatever the limits are set to", () => {
      for (const size of [unread(null, null), unread(1, 1), unread(LINES, FILES)]) {
        for (const config of [CONFIG, lenient]) {
          const { kind } = decide(state({ size }), config);
          assert.equal(kind, "unmeasured");
        }
      }
    });

    it("stops when the totals alone are past a hard ceiling, and no grant helps", () => {
      const grants = [grant({ limit: "pr.max_files", amount: 10 ** 6 })];
      for (const [size, limit] of [
        [unread(LINES + 1, 1), "pr.max_changed_lines"],
        [unread(null, FILES + 1), "pr.max_files"],
      ] as const) {
        const decision = decideLoop(state({ size, grants }), lenient);
        assert.equal(decision.kind, "stop");
        assert.equal(decision.limit, limit);
        assert.match(decision.notice.why, /own total is \d+/u);
        assert.doesNotMatch(decision.notice.actions.join(" "), /excluded_paths|bot:extend/u);
      }
    });

    it("stops at once when the code host lists only part of the files: trying again cannot help", () => {
      for (const size of [
        unread(null, null, "file-list-truncated"),
        unread(1, 1, "file-list-truncated"),
      ]) {
        const decision = decideLoop(state({ size }), lenient);
        assert.equal(decision.kind, "stop");
        assert.equal(decision.notice.reason, "size-unmeasurable");
        assert.match(decision.notice.why, /lists only part of the files/u);
        assert.match(decision.notice.actions.join(" "), /Split the change/u);
        assert.doesNotMatch(decision.notice.actions.join(" "), /bot:extend/u);
      }
    });

    it("stops at once when the code host and the checkout name different files", () => {
      const decision = decideLoop(state({ size: unread(null, null, "sources-disagree") }), lenient);
      assert.equal(decision.kind, "stop");
      assert.equal(decision.notice.reason, "size-unmeasurable");
      assert.match(decision.notice.actions.join(" "), /Merge the base branch/u);
    });

    it("another limit that is reached still stops the loop", () => {
      const at = { size: unread(null, null), roundsForPr: CONFIG.rounds.fix.perPr.max };
      assert.equal(decideLoop(state(at), CONFIG).kind, "park");
    });
  });

  it("parks when the loop is not converging", () => {
    const decision = decideLoop(state({ step: "review", history: stuck }), CONFIG);
    assert.equal(decision.kind, "park");
    assert.equal(decision.limit, "no_progress");
    assert.equal(decision.notice.reason, "no-progress-repeated-finding");
    assert.equal(decision.progress?.kind, "no-progress");
  });

  it("posts one notice about the first stop even when several limits are reached", () => {
    const decision = decideLoop(
      state({ roundsAtHead: 9, roundsForPr: 9, now: after(10 ** 6), history: stuck }),
      CONFIG,
    );
    assert.equal(decision.kind, "stop");
    assert.deepEqual(decision.reached, [
      "fix.max_rounds_per_head",
      "fix.max_rounds_per_pr",
      "max_elapsed",
      "no_progress",
    ]);
    const parkFirst: LoopLimitsConfig = {
      ...CONFIG,
      rounds: {
        ...CONFIG.rounds,
        fix: { ...CONFIG.rounds.fix, perPr: { max: 5, action: "park" } },
      },
    };
    const mixed = decideLoop(state({ roundsAtHead: 9, roundsForPr: 9 }), parkFirst);
    assert.ok(mixed.kind !== "continue");
    assert.equal(mixed.limit, "fix.max_rounds_per_head", "a stop outranks an earlier park");
  });

  describe("extend grants", () => {
    const atLimit = { roundsForPr: CONFIG.rounds.fix.perPr.max };

    it("a grant buys one round per unit and is consumed", () => {
      const first = decideLoop(state({ ...atLimit, grants: [grant({ amount: 2 })] }), CONFIG);
      assert.deepEqual(first, { ...CONTINUE, consume: [{ grantId: "g1", units: 1 }] });
      const next = { roundsForPr: atLimit.roundsForPr + 1 };
      const second = decideLoop(
        state({ ...next, grants: [grant({ amount: 2, used: 1 })] }),
        CONFIG,
      );
      assert.deepEqual(second.kind === "continue" && second.consume, [{ grantId: "g1", units: 1 }]);
      const spent = { roundsForPr: atLimit.roundsForPr + 2 };
      assert.equal(
        decideLoop(state({ ...spent, grants: [grant({ amount: 2, used: 2 })] }), CONFIG).kind,
        "park",
      );
    });

    it("a used unit stays in force and is not charged twice", () => {
      const decision = decideLoop(state({ ...atLimit, grants: [grant({ used: 1 })] }), CONFIG);
      assert.deepEqual(decision, CONTINUE);
    });

    it("an expired or foreign grant buys nothing", () => {
      const expired = grant({ expiresAt: after(5) });
      assert.equal(decideLoop(state({ ...atLimit, grants: [expired] }), CONFIG).kind, "park");
      const other = grant({ limit: "review.max_rounds_per_pr" });
      assert.equal(decideLoop(state({ ...atLimit, grants: [other] }), CONFIG).kind, "park");
    });

    it("a per-head grant applies only at the head it names", () => {
      const rounds = { roundsAtHead: CONFIG.rounds.fix.perHead.max };
      const perHead = grant({ limit: "fix.max_rounds_per_head", headSha: "h1" });
      assert.equal(decideLoop(state({ ...rounds, grants: [perHead] }), CONFIG).kind, "continue");
      const elsewhere = state({ ...rounds, headSha: "h2", grants: [perHead] });
      assert.equal(decideLoop(elsewhere, CONFIG).kind, "stop");
      const unbound = grant({ limit: "fix.max_rounds_per_head" });
      assert.equal(decideLoop(state({ ...rounds, grants: [unbound] }), CONFIG).kind, "stop");
    });

    it("no grant lifts a limit past its hard ceiling", () => {
      const ceiling = LIMIT_BOUNDS["fix.max_rounds_per_pr"].ceiling;
      const huge = grant({ amount: 10 ** 6, used: 10 ** 6 });
      const decision = decideLoop(
        state({ roundsForPr: ceiling, grants: [huge, grant({ id: "g2" })] }),
        CONFIG,
      );
      assert.equal(decision.kind, "stop");
      assert.match(decision.notice.actions.join(" "), /hard ceiling and cannot be extended/u);
      const config: LoopLimitsConfig = {
        ...CONFIG,
        rounds: {
          ...CONFIG.rounds,
          fix: { ...CONFIG.rounds.fix, perPr: { max: Infinity, action: "stop" } },
        },
      };
      assert.equal(decideLoop(state({ roundsForPr: 10 ** 9 }), config).kind, "stop");
      assert.equal(decideLoop(state({ roundsForPr: Number.NaN }), CONFIG).kind, "stop");
    });

    it("a size grant is used whole, and a time grant is in minutes", () => {
      const size = grant({ limit: "pr.max_changed_lines", amount: 500 });
      const limit = CONFIG.size.pr.maxChangedLines.max;
      const at = (changed: number) =>
        decideLoop(state({ size: { pr: lines(changed) }, grants: [size] }), CONFIG);
      const consume = [{ grantId: "g1", units: 500 }];
      assert.deepEqual(at(limit + 400), { ...CONTINUE, lineAllowance: 100, consume });
      assert.equal(at(limit + 501).kind, "stop");
    });

    it("a time extension counts working time from when it was given", () => {
      const DAY = 24 * 60;
      const kind = (at: number, over: Partial<LoopState>) =>
        decideLoop(state({ now: after(at), ...over }), CONFIG).kind;
      // The loop had worked three days, far more than allowed, when the extension came.
      const time = { limit: "max_elapsed", amount: 60, grantedAt: after(3 * DAY) } as const;
      const fresh = [grant({ ...time, expiresAt: after(10 * DAY) })];
      assert.equal(kind(3 * DAY + 60, { grants: fresh }), "continue");
      assert.equal(kind(3 * DAY + 61, { grants: fresh }), "park");
      // Once used it stays in force after its expiry, and time without work does not use it up.
      const used = [grant({ ...time, used: 60, expiresAt: after(0) })];
      const work = [
        { from: T0, to: after(3 * DAY + 10) },
        { from: after(5 * DAY), to: null },
      ];
      assert.equal(kind(3 * DAY + 60, { grants: used }), "continue");
      assert.equal(kind(5 * DAY + 50, { grants: used, work }), "continue");
      assert.equal(kind(5 * DAY + 51, { grants: used, work }), "park");
    });

    it("a no-progress grant allows one more round, and a halt uses no grant", () => {
      const one = grant({ limit: "no_progress" });
      const decision = decideLoop(state({ step: "review", history: stuck, grants: [one] }), CONFIG);
      assert.deepEqual(decision, {
        kind: "continue",
        warnings: [],
        consume: [{ grantId: "g1", units: 1 }],
      });
      const halted = decideLoop(state({ history: stuck, roundsForPr: 99, grants: [one] }), CONFIG);
      assert.equal(halted.kind, "stop");
      assert.ok(!("consume" in halted));
    });
  });

  it("at a hard ceiling it stops: never parks, never continues on a warning", () => {
    const park = { max: 10 ** 9, action: "park" } as const;
    const config: LoopLimitsConfig = {
      ...CONFIG,
      rounds: { ...CONFIG.rounds, fix: { perHead: park, perPr: park } },
      maxElapsedMs: { max: 10 ** 12, action: "park" },
      size: {
        ...CONFIG.size,
        pr: {
          maxChangedLines: { max: 10 ** 9, action: "warn" },
          maxFiles: { max: 10 ** 9, action: "warn" },
        },
      },
    };
    const perPr = decideLoop(
      state({ roundsForPr: LIMIT_BOUNDS["fix.max_rounds_per_pr"].ceiling }),
      config,
    );
    assert.equal(perPr.kind, "stop");
    const below = decideLoop(
      state({ roundsForPr: LIMIT_BOUNDS["fix.max_rounds_per_pr"].ceiling - 1 }),
      config,
    );
    assert.equal(below.kind, "continue");
    const perHead = decideLoop(
      state({ roundsAtHead: LIMIT_BOUNDS["fix.max_rounds_per_head"].ceiling }),
      config,
    );
    assert.equal(perHead.kind, "stop");
    const late = decideLoop(state({ now: after(31 * 24 * 60) }), config);
    assert.equal(late.kind, "stop");
    const huge = decideLoop(
      state({ size: { pr: lines(LIMIT_BOUNDS["pr.max_changed_lines"].ceiling + 1) } }),
      config,
    );
    assert.equal(huge.kind, "stop");
    const big = decideLoop(
      state({ step: "review", size: { pr: lines(LIMIT_BOUNDS["pr.max_changed_lines"].ceiling) } }),
      config,
    );
    assert.equal(big.kind, "continue");
  });

  it("past a hard ceiling it stops even when the configured limit is far below it", () => {
    const { ceiling } = LIMIT_BOUNDS["pr.max_changed_lines"];
    const park = { max: 5, action: "park" } as const;
    const config: LoopLimitsConfig = {
      ...CONFIG,
      rounds: { ...CONFIG.rounds, fix: { perHead: park, perPr: park } },
      size: {
        ...CONFIG.size,
        pr: { ...CONFIG.size.pr, maxChangedLines: { max: 100, action: "park" } },
      },
    };
    const rounds = LIMIT_BOUNDS["fix.max_rounds_per_pr"].ceiling;
    const past: [string, Partial<LoopState>, Partial<LoopState>][] = [
      ["rounds", { roundsForPr: rounds - 1 }, { roundsForPr: rounds }],
      ["time", { now: after(30 * 24 * 60) }, { now: after(30 * 24 * 60 + 1) }],
      ["size", { size: { pr: lines(ceiling) } }, { size: { pr: lines(ceiling + 1) } }],
    ];
    for (const [name, below, above] of past) {
      assert.equal(decideLoop(state(below), config).kind, "park", name);
      const decision = decideLoop(state(above), config);
      assert.equal(decision.kind, "stop", name);
      assert.match(decision.notice.actions.join(" "), /cannot be extended/u, name);
    }
  });

  it("a finding that came back as often as the ceiling allows stops, whatever was granted", () => {
    const { ceiling } = LIMIT_BOUNDS["no_progress.max_repeated_findings"];
    const round = (n: number): ReviewRound => ({
      headSha: `h${n}`,
      source: "internal",
      findings: [A],
      attempted: [A],
      untestable: [],
    });
    const history = Array.from({ length: ceiling + 1 }, (_, n) => round(n));
    const grants = [grant({ limit: "no_progress", amount: 99 })];
    const step = "review";
    assert.equal(
      decideLoop(state({ step, history: history.slice(1), grants }), CONFIG).kind,
      "continue",
    );
    assert.equal(decideLoop(state({ step, history, grants }), CONFIG).kind, "stop");
  });

  it("claims nobody can test get a notice about the missing checks, which an extension always answers", () => {
    const untested = stuck.map((round) => ({ ...round, attempted: [], untestable: [A] }));
    const decision = decideLoop(state({ history: untested }), CONFIG);
    assert.equal(decision.kind, "park");
    assert.equal(decision.notice.reason, "checks-not-configured");
    assert.match(decision.notice.why, /checks\.commands/u);
    assert.doesNotMatch(JSON.stringify(decision.notice), /converg/u);
    assert.match(decision.notice.actions.join(" "), /Configure checks\.commands.*bot:extend/u);
    const long = Array.from({ length: 6 }, (_, n) => ({ ...untested[0], headSha: `u${n}` }));
    const later = decideLoop(state({ step: "review", history: long as ReviewRound[] }), CONFIG);
    assert.equal(later.kind, "park");
  });

  it("every reason is one the notice builder accepts", () => {
    const reached: Partial<LoopState>[] = [
      ...(["review", "fix", "external"] as const).flatMap((step) => [
        { step, roundsAtHead: 99 },
        { step, roundsForPr: 99 },
      ]),
      { now: after(10 ** 6) },
      { size: { pr: lines(10 ** 6) } },
      { history: stuck },
    ];
    for (const over of reached) {
      const decision = decideLoop(state(over), CONFIG);
      assert.ok(decision.kind !== "continue");
      const input = { kind: "limit-reached", threadKey: "octo-org/widgets#1", head: "h1" } as const;
      const notice = buildNotice({ ...input, ...decision.notice });
      assert.equal(notice.reason, decision.notice.reason);
    }
  });

  it("a limit is announced as a limit, never as a failed fix", () => {
    assert.equal(limitNoticeKind("stop"), "limit-reached");
    assert.equal(limitNoticeKind("park"), "limit-parked");
  });

  it("the verdict's detail carries what a person can do", () => {
    const atLimit = state({ roundsAtHead: CONFIG.rounds.fix.perHead.max });
    const verdict = toLoopVerdict(decideLoop(atLimit, CONFIG), T0, 1000);
    assert.ok(verdict.action === "stop");
    assert.match(verdict.detail, /Push a commit.*bot:extend/u);
    assert.equal(verdict.atCeiling, undefined);
    const over = toLoopVerdict(decideLoop(state({ roundsAtHead: 99 }), CONFIG), T0, 1000);
    assert.ok(over.action === "stop");
    assert.equal(over.atCeiling, true, "no extension lifts it");
  });

  it("a passed limit that only warns gives one text, without files that were too long before", () => {
    const long = (path: string, linesBefore: number, linesAfter: number) => {
      const addedLines = Math.max(0, linesAfter - linesBefore);
      return { path, addedLines, deletedLines: 1, linesBefore, linesAfter };
    };
    const text = (files: ReturnType<typeof long>[]) => {
      const pr = measureChange(files, NONE, TREE);
      const verdict = toLoopVerdict(decideLoop(state({ size: { pr } }), CONFIG), T0, 1000);
      assert.ok(verdict.action === "continue");
      return verdict.warning;
    };
    assert.equal(text([long("src/old.ts", 1500, 1500)]), undefined);
    assert.equal(
      text([long("src/a.ts", 990, 1001), long("src/old.ts", 1500, 1500)]),
      '1001 against a limit of 1000 (limits.file.max_lines) in "src/a.ts".',
    );
    const many = Array.from({ length: 7 }, (_, i) => long(`src/${i}.ts`, 999, 1001));
    assert.match(text(many) ?? "", /; and 2 more\.$/u);
  });

  it("maps to the handler kit's verdict, and a park always has a bounded expiry", () => {
    assert.deepEqual(toLoopVerdict(decideLoop(state(), CONFIG), T0, 1000), {
      action: "continue",
      ...ROOM,
    });
    const stop = toLoopVerdict(decideLoop(state({ roundsForPr: 99 }), CONFIG), T0, 1000);
    assert.equal(stop.action, "stop");
    assert.equal(stop.action === "stop" && stop.reason, "limit-fix-max-rounds-per-pr");
    const park = toLoopVerdict(decideLoop(state({ history: stuck }), CONFIG), T0, 60_000);
    assert.deepEqual(park.action === "park" && park.until, after(1));
    const forever = toLoopVerdict(decideLoop(state({ history: stuck }), CONFIG), T0, Infinity);
    assert.deepEqual(
      forever.action === "park" && forever.until,
      new Date(T0.getTime() + LIMIT_BOUNDS.park_timeout.default),
    );
    const long = toLoopVerdict(decideLoop(state({ history: stuck }), CONFIG), T0, 10 ** 15);
    assert.deepEqual(
      long.action === "park" && long.until,
      new Date(T0.getTime() + LIMIT_BOUNDS.park_timeout.ceiling),
    );
  });

  it("terminates: with any grants, rounds end at or before the hard ceiling", () => {
    let roundsForPr = 0;
    const endless = grant({ amount: 10 ** 9, expiresAt: after(10 ** 9) });
    let used = 0;
    for (;;) {
      const decision = decideLoop(state({ roundsForPr, grants: [{ ...endless, used }] }), CONFIG);
      if (decision.kind !== "continue") break;
      used += decision.consume.reduce((sum, use) => sum + use.units, 0);
      roundsForPr += 1;
      assert.ok(roundsForPr <= LIMIT_BOUNDS["fix.max_rounds_per_pr"].ceiling);
    }
    assert.equal(roundsForPr, LIMIT_BOUNDS["fix.max_rounds_per_pr"].ceiling);
  });
});
