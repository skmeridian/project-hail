import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { BuildFacts } from "../../../src/pipeline/build/mayBuild.js";
import {
  decideLook,
  placesOf,
  UNREAD_LOOK_MS,
  wantsSlot,
} from "../../../src/pipeline/build/decideLook.js";
import type {
  DecideLookInput,
  LookDecision,
  LookRow,
} from "../../../src/pipeline/build/decideLook.js";
import type { RankItem } from "../../../src/pipeline/build/rankBuilds.js";
import type { BuildItem } from "../../../src/core/buildItems.js";

const DIGEST = "a".repeat(64);
const yes = <T>(value: T) => ({ ok: true as const, value });
const facts: BuildFacts = {
  enabled: true,
  open: yes(true),
  labelOn: yes(true),
  appliedBy: yes({ accountId: "17", role: "maintainer" }),
  digest: yes(DIGEST),
  optInHistory: yes({ state: "stands", digest: DIGEST }),
  plannedDigest: yes(null),
  parentConsent: yes(null),
  openPullRequest: yes("none"),
};
const row = (state: BuildItem["state"] = "waiting", over: Partial<BuildItem> = {}): BuildItem => ({
  forge: "github",
  repoId: "42",
  repo: "octo-org/widgets",
  issue: 7,
  state,
  reason: null,
  optedBy: "17",
  optedAt: new Date("2026-01-01T00:00:00Z"),
  textHash: null,
  textHashAt: null,
  plan: null,
  planNumber: 0,
  planDigest: null,
  planBase: null,
  ruling: null,
  acceptedCommentId: null,
  acceptedTextDigest: null,
  parts: [],
  unreadWaitAt: null,
  pullNumber: null,
  branch: null,
  marker: null,
  attempts: 0,
  parentIssue: null,
  part: null,
  waitsFor: null,
  order: null,
  held: null,
  failure: null,
  completion: null,
  pullState: null,
  result: null,
  resultAt: null,
  resultFacts: null,
  placeWaitAt: null,
  place: null,
  badAnswers: 0,
  planTurn: null,
  turnsBegun: 0,
  runsLost: 0,
  replans: 0,
  buildTurn: null,
  buildBase: null,
  uncheckedSince: null,
  uncheckedTries: 0,
  round: 1,
  pullHistory: [],
  questionCommentId: null,
  questionAt: null,
  notices: [],
  nextTryAt: null,
  issueState: "open",
  issueReadAt: null,
  revision: 0,
  createdAt: new Date(0),
  updatedAt: new Date(0),
  ...over,
});
const place = (number: number, at = "2026-01-01T00:00:00Z"): RankItem => ({
  number,
  optedInAt: yes(at),
  labels: yes([]),
});
const NOW = new Date("2026-01-02T00:00:00Z");
const LATER = yes("2026-01-01T12:00:00Z");

/** Looks at issue 7. `row: null` is an issue Hail has not stored. */
function look(over: Partial<DecideLookInput> = {}, others: readonly LookRow[] = []) {
  const mine = over.row === undefined ? row() : over.row;
  return decideLook({
    enabled: true,
    issue: { kind: "issue", number: 7, state: "open" },
    facts,
    optedInAt: yes("2026-01-01T00:00:00Z"),
    row: mine,
    rows: [...(mine === null ? [] : [{ row: mine, rank: place(7) }]), ...others],
    order: { priorityLabels: [], bugLabel: "bug" },
    maxOpenPrs: 3,
    openCount: yes(0),
    slotTaken: yes(false),
    maxAttempts: 2,
    now: NOW,
    ...{ closedIssues: new Set(), unreadIssues: new Set() },
    ...over,
  });
}
const kindAndCode = (decided: LookDecision) => [decided.kind, decided.code];
const other = (over: Partial<BuildItem> = {}, rank: RankItem | null = place(3)): LookRow => ({
  row: row("waiting", { issue: 3, ...over }),
  rank,
});
const planned = { ...facts, plannedDigest: yes("b".repeat(64)) };
const STATES: Record<BuildItem["state"], true> = {
  waiting: true,
  planning: true,
  question: true,
  ready: true,
  split: true,
  building: true,
  opening: true,
  open: true,
  done: true,
  stopped: true,
};

describe("a row whose pull request is open", () => {
  it("is followed in every look, whatever became of the issue or the settings", () => {
    const open = row("open", { nextTryAt: new Date(NOW.getTime() + 1) });
    const cases = [
      {},
      { enabled: false },
      { issue: { kind: "issue", number: 7, state: "closed" } as const },
      { issue: { kind: "unread" } as const },
      { issue: { kind: "absent", repositoryReadable: yes(true) } as const },
      { facts: { ...facts, labelOn: yes(false) } },
    ];
    for (const over of cases)
      assert.deepEqual(kindAndCode(look({ row: open, ...over })), ["follow", "build-follow"]);
  });
});

describe("decideLook", () => {
  it("reports the same startable order, leaves held issues out, and says nothing with an unread rank", () => {
    const input: DecideLookInput = {
      enabled: true,
      issue: { kind: "issue", number: 7, state: "open" },
      facts,
      optedInAt: yes("2026-01-01T00:00:00Z"),
      row: row("waiting"),
      rows: [{ row: row("waiting"), rank: place(7) }],
      order: { priorityLabels: [], bugLabel: "bug" },
      maxOpenPrs: 3,
      openCount: yes(0),
      slotTaken: yes(false),
      maxAttempts: 2,
      now: NOW,
      closedIssues: new Set(),
      unreadIssues: new Set(),
    };
    const waiting = { row: row("waiting", { issue: 8 }), rank: place(8, "2026-01-01T01:00:00Z") };
    const held = { row: row("waiting", { issue: 9, held: "held" }), rank: place(9) };
    assert.deepEqual(
      [...(placesOf({ ...input, rows: [...input.rows, waiting, held] }, null) ?? [])],
      [
        [7, 1],
        [8, 2],
      ],
    );
    assert.deepEqual(
      [...(placesOf({ ...input, rows: [...input.rows, waiting] }, 7) ?? [])],
      [[8, 1]],
    );
    const unknown = { ...input, rows: [...input.rows, { ...waiting, rank: null }] };
    assert.equal(placesOf(unknown, null), null);
  });

  it("rechecks every current fact for ready and interrupted building rows", () => {
    const building = row("building");
    const ready = row("ready");
    const cases: readonly [string, Partial<DecideLookInput>, string][] = [
      ["closed", { issue: { kind: "issue", number: 7, state: "closed" } }, "issue-closed"],
      ["label", { facts: { ...facts, labelOn: yes(false) } }, "build-label-gone"],
      ["parent", { facts: { ...facts, parentConsent: { ok: false } } }, "issue-facts-unread"],
      ["hold", { row: { ...ready, held: "needs-person" } }, "build-held"],
      [
        "unread pull facts",
        { facts: { ...facts, openPullRequest: { ok: false } } },
        "issue-facts-unread",
      ],
      ["outdated text", { facts: { ...facts, plannedDigest: yes("b".repeat(64)) } }, "build-plan"],
      [
        "existing pull",
        { facts: { ...facts, openPullRequest: yes({ state: "open", number: 19 }) } },
        "build-has-pull-request",
      ],
    ];
    for (const [name, over, code] of cases) {
      assert.equal(look({ row: ready, ...over }).code, code, `ready: ${name}`);
      assert.equal(look({ row: building, ...over }).code, code, `building: ${name}`);
    }
    assert.equal(look({ row: ready }).kind, "build");
    assert.deepEqual(look({ row: building }), {
      ...{ kind: "build", code: "build-start", cause: "interrupted" },
      sentence: "It is this issue's turn to be built.",
    });
    assert.equal(
      look({
        row: {
          ...building,
          result: { commit: "a".repeat(40), base: "b".repeat(40), planDigest: DIGEST },
        },
      }).kind,
      "keep",
    );
  });
  it("stores nothing for an issue nobody opted in", () => {
    const at = (over: Partial<DecideLookInput>) => look({ row: null, ...over }).kind;
    assert.equal(at({ enabled: false }), "ignore");
    assert.equal(at({ issue: { kind: "pull" } }), "ignore");
    assert.equal(at({ issue: { kind: "issue", number: 7, state: "closed" } }), "ignore");
    assert.equal(at({ facts: { ...facts, labelOn: yes(false) } }), "ignore");
    const stranger = yes({ accountId: "23", role: "contributor" as const });
    assert.equal(at({ facts: { ...facts, appliedBy: stranger } }), "ignore");
    assert.equal(at({}), "insert");
  });

  it("stops work whose issue or consent is gone", () => {
    const stops = (over: Partial<DecideLookInput>) => kindAndCode(look(over));
    const absent = (repositoryReadable: { ok: true; value: boolean } | { ok: false }) =>
      kindAndCode(look({ issue: { kind: "absent", repositoryReadable } }));
    assert.deepEqual(stops({ issue: { kind: "issue", number: 7, state: "closed" } }), [
      "stop",
      "issue-closed",
    ]);
    assert.deepEqual(stops({ facts: { ...facts, labelOn: yes(false) } }), [
      "stop",
      "build-label-gone",
    ]);
    const stranger = yes({ accountId: "23", role: "contributor" as const });
    assert.deepEqual(stops({ facts: { ...facts, appliedBy: stranger } }), [
      "stop",
      "build-not-opted-in",
    ]);
    const edited = yes({ state: "needs-label" as const });
    assert.deepEqual(stops({ facts: { ...facts, optInHistory: edited } }), [
      "stop",
      "build-text-changed",
    ]);
    assert.deepEqual(absent(yes(true)), ["stop", "issue-absent"]);
    assert.deepEqual(absent(yes(false)), ["wait", "issue-unreadable"]);
    assert.deepEqual(absent({ ok: false }), ["wait", "issue-unreadable"]);
  });

  it("maps parent closure and an unmaintained parent label to their own stops", () => {
    const parent = {
      open: false,
      labelOn: true,
      appliedBy: { accountId: "17", role: "maintainer" as const },
      childCreatorId: "hail",
      hailAccountIds: ["hail"],
      childMarker: "parent-marker",
      parentMarker: "parent-marker",
    };
    assert.deepEqual(kindAndCode(look({ facts: { ...facts, parentConsent: yes(parent) } })), [
      "stop",
      "build-parent-closed",
    ]);
    assert.deepEqual(
      kindAndCode(
        look({
          facts: {
            ...facts,
            parentConsent: yes({
              ...parent,
              open: true,
              appliedBy: { accountId: "23", role: "contributor" as const },
            }),
          },
        }),
      ),
      ["stop", "build-parent-not-opted-in"],
    );
  });

  it("waits for an unread fact, whatever it is", () => {
    const unread = { ok: false } as const;
    const facts7 = ["labelOn", "appliedBy", "optInHistory", "openPullRequest"] as const;
    for (const name of facts7) {
      const decided = look({ facts: { ...facts, [name]: unread } });
      assert.deepEqual(kindAndCode(decided), ["wait", "issue-facts-unread"], name);
    }
    assert.equal(look({ issue: { kind: "unread" } }).kind, "wait");
    assert.equal(look({ openCount: unread }).kind, "wait");
    assert.equal(look({ slotTaken: unread }).kind, "wait");
  });

  it("leaves finished work finished, and an open pull request to its own steps", () => {
    const closed = { kind: "issue", number: 7, state: "closed" } as const;
    for (const state of ["done", "stopped", "opening", "open"] as const) {
      const expected = state === "opening" ? "open" : state === "open" ? "follow" : "keep";
      assert.equal(look({ row: row(state), issue: closed }).kind, expected, state);
      const noLabel = { ...facts, labelOn: yes(false) };
      assert.equal(look({ row: row(state), facts: noLabel }).kind, expected, state);
    }
  });

  it("starts a new round for a later label of a maintainer only", () => {
    const again = (over: Partial<DecideLookInput> = {}, others: readonly LookRow[] = []) =>
      look({ row: row("done", { round: 2 }), optedInAt: LATER, facts: planned, ...over }, others);
    const started = again();
    assert.ok(started.kind === "new round");
    assert.equal(started.round, 3);
    const unreadTime = again({ optedInAt: { ok: false } });
    assert.deepEqual([unreadTime.kind, unreadTime.code], ["wait", "issue-facts-unread"]);
    assert.equal(again({ optedInAt: yes("2026-01-01T00:00:00Z") }).kind, "keep");
    const stranger = yes({ accountId: "23", role: "contributor" as const });
    assert.equal(again({ facts: { ...planned, appliedBy: stranger } }).kind, "keep");
    assert.equal(again({ facts: { ...planned, appliedBy: { ok: false } } }).kind, "wait");

    const part = { number: 1, round: 1, issue: 3, created: true, linked: true, done: false };
    const parent = row("stopped", { parts: [part] });
    const working = again({ row: parent }, [other({ state: "building" })]);
    assert.deepEqual([working.kind, working.code], ["wait", "build-parts-at-work"]);
    assert.ok(working.kind === "wait" && working.at !== undefined && working.at > NOW);
    const unreadPart = again({ row: parent, unreadIssues: new Set([3]) });
    assert.deepEqual([unreadPart.kind, unreadPart.code], ["wait", "issue-facts-unread"]);
    assert.equal(again({ row: parent }, [other({ state: "stopped" })]).kind, "new round");
    const never = { ...part, issue: null, created: false, linked: false };
    assert.equal(again({ row: row("stopped", { parts: [never] }) }).kind, "new round");
    const unknownCreated = { ...part, issue: null };
    assert.equal(again({ row: row("stopped", { parts: [unknownCreated] }) }).kind, "wait");
    assert.equal(
      again({ row: row("stopped", { parts: [part] }), closedIssues: new Set([3]) }).kind,
      "new round",
      "a created child with no row counts as finished when the host read it closed",
    );
  });

  it("plans what needs a plan, and says why", () => {
    const cause = (over: Partial<DecideLookInput>) => {
      const decided = look(over);
      return decided.kind === "plan" ? decided.cause : decided.kind;
    };
    assert.equal(cause({}), "first");
    assert.equal(cause({ row: row("waiting", { planNumber: 1 }) }), "again");
    assert.equal(cause({ row: row("question") }), "keep");
    assert.equal(cause({ row: row("question", { acceptedCommentId: "99" }) }), "answered");
    assert.equal(cause({ row: row("ready") }), "build");
    assert.equal(cause({ row: row("ready"), facts: planned }), "text changed");
    assert.equal(cause({ row: row("split"), facts: planned }), "keep");
    assert.equal(cause({ row: row("building"), facts: planned }), "text changed");
    // The run that held the slot is gone; its own row must not lock it out.
    assert.equal(cause({ row: row("planning"), slotTaken: yes(true) }), "interrupted");
  });

  it("gives an answered question no way around the limits", () => {
    const answered = (over: Partial<BuildItem> = {}) =>
      row("question", { acceptedCommentId: "99", ...over });
    assert.equal(look({ row: answered({ held: "Wait for the design." }) }).kind, "wait");
    assert.equal(look({ row: answered(), slotTaken: yes(true) }).kind, "wait");
    assert.equal(look({ row: answered(), openCount: yes(3) }).kind, "wait");
    assert.equal(look({ row: answered({ attempts: 2 }) }).kind, "stop");
  });

  it("counts attempts, repeated failures and the time to wait", () => {
    assert.equal(look({ row: row("waiting", { attempts: 2 }) }).code, "build-attempts-used");
    const failure = { reason: "no-answer", run: 2 };
    assert.equal(look({ row: row("waiting", { failure }) }).code, "build-failure-repeated");
    const soon = new Date(NOW.getTime() + 60_000);
    const waits = look({ row: row("waiting", { nextTryAt: soon }) });
    assert.deepEqual(waits.kind === "wait" && waits.at, soon);
    assert.equal(look({ row: row("waiting", { nextTryAt: NOW }) }).kind, "plan");
  });

  it("gives a row that has the slot no place in the line", () => {
    for (const state of ["planning", "building"] as const)
      assert.equal(wantsSlot({ row: row(state) }, NOW), false, state);
    assert.equal(wantsSlot({ row: row("ready") }, NOW), true);
  });

  it("publishes a matching saved result without spending build attempts or a planning slot", () => {
    const saved = row("building", {
      attempts: 99,
      runsLost: 99,
      turnsBegun: 99,
      planDigest: DIGEST,
      result: { commit: "c".repeat(40), planDigest: DIGEST, base: "b".repeat(40) },
    });
    assert.equal(look({ row: saved }).kind, "publish");
    assert.equal(wantsSlot({ row: saved }, NOW), false);
    assert.equal(look({ row: { ...saved, held: "needs-person" } }).code, "build-held");
    const order = { kind: "not-now", position: null, by: "1001", at: NOW } as const;
    const later = look({ row: { ...saved, order } });
    assert.deepEqual([later.kind, later.code], ["wait", "build-not-startable"]);
    const full = look({ row: saved, openCount: yes(3) });
    assert.equal(full.code, "build-no-place");
    assert.deepEqual(full.kind === "wait" && full.at, new Date(NOW.getTime() + 10 * 60_000));
    assert.equal(
      look({
        row: {
          ...saved,
          result: { commit: "c".repeat(40), planDigest: "d".repeat(64), base: "b".repeat(40) },
        },
      }).kind,
      "keep",
    );
  });

  it("counts a saved result only while its pull request is still to come", () => {
    const result = { commit: "c".repeat(40), planDigest: DIGEST, base: "b".repeat(40) };
    const others = (state: BuildItem["state"]) =>
      [3, 4, 5].map((issue) => other({ issue, state, planDigest: DIGEST, result }, null));
    assert.equal(look({}, others("ready")).code, "build-no-room");
    for (const state of ["done", "stopped", "open"] as const)
      assert.equal(look({}, others(state)).kind, "plan", state);
  });

  it("does not open a pull request for a text that has changed since", () => {
    const decided = look({ row: row("opening"), facts: planned });
    assert.equal(decided.kind === "open" && decided.stop?.code, "build-plan-outdated");
  });

  it("asks the open step to finish an opening row with its current stop attached", () => {
    const opening = row("opening");
    assert.deepEqual(look({ row: opening }), {
      kind: "open",
      code: "build-opening",
      sentence: "The saved result is ready to open.",
      stop: null,
    });
    assert.equal(look({ row: opening, facts: { ...facts, labelOn: yes(false) } }).kind, "open");
    assert.equal(look({ row: { ...opening, held: "needs-person" } }).code, "build-held");
    assert.equal(look({ row: opening, enabled: false }).kind, "open");
    assert.equal(look({ row: opening, issue: { kind: "pull" } }).kind, "open");
    const result = look({ row: opening, facts: { ...facts, labelOn: yes(false) } });
    assert.equal(result.kind, "open");
    if (result.kind === "open") assert.equal(result.stop?.code, "build-label-gone");
  });

  it("asks after three lost runs or begun turns, but not when the text changed", () => {
    assert.deepEqual(kindAndCode(look({ row: row("ready", { runsLost: 3 }) })), [
      "ask",
      "build-runs-lost",
    ]);
    assert.deepEqual(kindAndCode(look({ row: row("ready", { turnsBegun: 3 }) })), [
      "ask",
      "build-turns-spent",
    ]);
    const changed = { ...facts, plannedDigest: yes("b".repeat(64)) };
    const spent = row("ready", { runsLost: 3, turnsBegun: 3 });
    assert.equal(look({ row: spent, facts: changed }).kind, "plan");
  });

  it("goes by the order, and one unreadable issue does not hold up the rest", () => {
    const ahead = other({}, place(3, "2025-12-01T00:00:00Z"));
    const decided = look({}, [ahead]);
    assert.ok(decided.kind === "look at another");
    assert.equal(decided.issue, 3);
    assert.equal(look({}, [other({}, place(3, "2026-01-01T06:00:00Z"))]).kind, "plan");
    assert.equal(look({}, [other({}, null)]).kind, "plan");
    assert.equal(look({ rows: [{ row: row(), rank: null }] }).code, "build-rank-unread");
  });

  it("gives a place only to rows that could take the slot now", () => {
    const old = place(3, "2025-12-01T00:00:00Z");
    for (const state of Object.keys(STATES) as BuildItem["state"][]) {
      const decided = look({}, [other({ state }, old)]);
      assert.equal(
        decided.kind,
        state === "waiting" || state === "ready" ? "look at another" : "plan",
        state,
      );
    }
    const kind = (over: Partial<BuildItem>) => look({}, [other(over, old)]).kind;
    assert.equal(kind({ state: "question", acceptedCommentId: "99" }), "look at another");
    assert.equal(kind({ held: "Wait." }), "plan");
    assert.equal(kind({ nextTryAt: new Date(NOW.getTime() + 1) }), "plan");
    assert.equal(kind({ nextTryAt: NOW }), "look at another");
  });

  it("sets the next look after an unread fact, and never shortens a wait", () => {
    const facts7 = { ...facts, optInHistory: { ok: false } as const };
    const at = (nextTryAt: Date | null) => {
      const decided = look({ row: row("waiting", { nextTryAt }), facts: facts7 });
      return decided.kind === "wait" ? decided.at?.getTime() : null;
    };
    assert.equal(at(null), NOW.getTime() + UNREAD_LOOK_MS);
    const far = NOW.getTime() + 10 * UNREAD_LOOK_MS;
    assert.equal(at(new Date(far)), far);
  });

  it("counts the coming pull requests of other issues, not its own", () => {
    const ready = { row: row("ready"), facts: planned, maxOpenPrs: 1 };
    assert.equal(look(ready).kind, "plan");
    assert.equal(look(ready, [other({ state: "ready" })]).kind, "look at another");
    assert.equal(look(ready, [other({ state: "building" })]).kind, "wait");
    assert.equal(look({ ...ready, openCount: yes(1) }).kind, "wait");
    // Two that are ready do not lock each other out.
    const behind = other({ state: "ready" }, place(9));
    assert.equal(look({ ...ready, maxOpenPrs: 1 }, [behind]).kind, "plan");
    assert.equal(look({ row: row("waiting"), maxOpenPrs: 1 }, [behind]).code, "build-no-room");
  });

  it("lets a ready issue go before a waiting one that has no place", () => {
    const first = place(3);
    const last = place(9);
    const both = (maxOpenPrs: number, open: number) => {
      const more = { maxOpenPrs, openCount: yes(open), facts: planned };
      const waiting = look({ row: row("waiting"), ...more }, [other({ state: "ready" }, last)]);
      const ready = look({ row: row("ready"), ...more }, [other({ state: "waiting" }, first)]);
      return [waiting.code, ready.kind];
    };
    assert.deepEqual(both(1, 0), ["build-no-room", "plan"]);
    assert.deepEqual(both(2, 1), ["build-no-room", "plan"]);
    // With a place for both the order decides.
    const [waiting, ready] = both(2, 0);
    assert.notEqual(waiting, "build-no-room");
    assert.equal(ready, "look at another");
  });

  it("does not plan a changed issue that has an open pull request", () => {
    const openPullRequest = yes({ state: "open" as const, number: 12 });
    const decided = look({ row: row("ready"), facts: { ...planned, openPullRequest } });
    assert.deepEqual(kindAndCode(decided), ["stop", "build-has-pull-request"]);
  });

  it("has an answer for every state of a row", () => {
    for (const state of Object.keys(STATES) as BuildItem["state"][]) {
      assert.ok(
        ["keep", "plan", "build", "open", "follow"].includes(look({ row: row(state) }).kind),
        state,
      );
    }
  });
});
