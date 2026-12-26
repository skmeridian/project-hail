import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  columnsOf,
  countsOf,
  jsonOf,
  leftOut,
  parseSince,
  pausesOf,
} from "../../src/cli/commands/decisions.js";
import { EXIT_USAGE, runCli } from "../../src/cli/run.js";
import { storyText } from "../../src/cli/shadowStoryText.js";
import { openLine } from "../../src/cli/shadowWords.js";
import type { ShadowListEntry } from "../../src/core/shadowDecisionList.js";
import type { StoredShadowDecision } from "../../src/core/shadowDecisions.js";
import { testContext } from "./support.js";

const NOW = new Date("2031-03-04T12:00:00Z");
const AT = new Date("2031-03-04T07:50:30Z");
const HEAD = "3f".repeat(20);

function entry(
  over: Partial<ShadowListEntry> = {},
  decision: Partial<StoredShadowDecision> = {},
): ShadowListEntry {
  return {
    ...{ threadKey: "octo-org/widgets#12", repo: "octo-org/widgets", number: 12 },
    ...{ currentHead: HEAD, closedAt: null, outdated: null, due: null },
    decision: {
      ...{ threadKey: "octo-org/widgets#12", headSha: HEAD, commitSha: HEAD },
      ...{ outcome: "would-merge-if", because: [], resolvedByFix: 0, notice: null },
      onlyIf: [
        { condition: "checks-green", reason: "checks-pending" },
        { condition: "external-review", reason: "external-pending", names: ["second-reader"] },
      ],
      ...{ review: null, external: null, firstAt: AT, decidedAt: AT, decisions: 1 },
      ...decision,
    },
    ...over,
  };
}

describe("hail decisions", () => {
  it("reads days, hours and a UTC date, and nothing else", () => {
    assert.equal(parseSince("7d", NOW)?.toISOString(), "2031-02-25T12:00:00.000Z");
    assert.equal(parseSince("24h", NOW)?.toISOString(), "2031-03-03T12:00:00.000Z");
    assert.equal(parseSince("2031-03-01", NOW)?.toISOString(), "2031-03-01T00:00:00.000Z");
    for (const text of ["7", "d", "7w", "-1d", "2031-02-30", "2031-13-01", "yesterday", ""]) {
      assert.equal(parseSince(text, NOW), null, text);
    }
  });

  it("refuses options that contradict each other or cannot be read, without a database", async () => {
    const cases: [string[], RegExp][] = [
      [["--missing", "--outcome", "undecided"], /--missing .* cannot be used with --outcome/u],
      [["--since", "soon"], /--since takes days/u],
      [["--limit", "0"], /--limit takes a number/u],
      [["--limit", "many"], /--limit takes a number/u],
    ];
    for (const [argv, says] of cases) {
      const { context, err } = testContext();
      assert.equal(await runCli(["decisions", ...argv], context), EXIT_USAGE);
      assert.match(err(), says);
    }
  });

  it("names the outcome, its conditions, who would be asked, and the time in UTC", () => {
    assert.deepEqual(columnsOf(entry()), [
      ...["octo-org/widgets#12", "3f3f3f3f3f3f", "pushed head", "would-merge-if (not a yes)"],
      "open: checks-green: checks-pending, external-review: external-pending (second-reader)",
      "2031-03-04 07:50 UTC",
    ]);
  });

  it("says of a wait for approvals how many are missing and who can give them", () => {
    const { decision } = entry();
    assert.ok(decision);
    const reason = "rule-human-approvals";
    const missing = "0 of 2 required approval(s) by people who may approve merges.";
    const waits = entry({
      decision: { ...decision, onlyIf: [{ condition: reason, reason, missing }] },
    });
    assert.equal(columnsOf(waits)[4], `open: ${reason} (${missing})`);
    assert.equal(
      openLine({ condition: reason, reason, missing }),
      `- one more condition of this repository holds (${missing.slice(0, -1)}) [${reason}]`,
    );
  });

  it("tells a stored fix from the pushed head, in the line and in JSON", () => {
    const { decision } = entry();
    assert.ok(decision);
    const fix = entry({ decision: { ...decision, commitSha: "c1".repeat(20) } });
    assert.deepEqual(columnsOf(fix).slice(1, 3), ["3f3f3f3f3f3f", "stored fix c1c1c1c1c1c1"]);
    assert.equal(jsonOf(fix)["judged"], "stored-fix");
    assert.equal(jsonOf(entry())["judged"], "pushed-head");
    const older = entry({ decision: null, outdated: fix.decision });
    assert.match(columnsOf(older).join("|"), /for 3f3f3f3f3f3f \(stored fix c1c1c1c1c1c1\)/u);
  });

  it("says what is due when the current head has no decision, and stands out when nothing is", () => {
    const text = (due: ShadowListEntry["due"], decision: ShadowListEntry["decision"] = null) =>
      columnsOf(entry({ decision, due })).join("|");
    assert.match(
      text({ kind: "job", job: "run.merge", at: AT }),
      /next is run\.merge, due .* UTC/u,
    );
    assert.match(
      text({ kind: "job", job: "run.internal-review", at: AT, paused: true }),
      /next is run\.internal-review, agents are paused, looks again .* UTC/u,
    );
    assert.match(text({ kind: "wait", reason: "external-pending", until: AT }), /waits: .* UTC/u);
    assert.match(text({ kind: "ended", reason: "no-consent" }), /left: no-consent/u);
    assert.match(text({ kind: "nothing", lastJob: "run.fixer" }), /NOTHING IS DUE .*run\.fixer/u);
  });

  it("names a foreign commit on a listed bot, and keeps the old words when the label is absent", () => {
    const line = (due: ShadowListEntry["due"]) =>
      columnsOf(entry({ decision: null, due })).join("|");
    const foreign = {
      kind: "ended" as const,
      reason: "no-consent",
      detail: "foreign-commit",
    };
    const show = (due: ShadowListEntry["due"]) =>
      storyText(entry({ decision: null, due }), [], false);
    assert.match(line(foreign), /left: the pull request is by a listed bot/u);
    assert.match(line(foreign), /Take that commit out, or go on without Hail/u);
    assert.doesNotMatch(line(foreign), /opt-in label again/u);
    assert.match(line({ kind: "ended", reason: "no-consent" }), /left: no-consent/u);
    assert.doesNotMatch(line({ kind: "ended", reason: "no-consent" }), /listed bot/u);
    assert.match(
      line({ kind: "ended", reason: "no-consent", detail: "not-opted-in" }),
      /left: no-consent/u,
    );
    assert.match(show(foreign), /The pull request is by a listed bot/u);
    assert.match(show(foreign), /Take that commit out, or go on without Hail/u);
    assert.doesNotMatch(show(foreign), /opt-in label again/u);
    const absent = { kind: "ended" as const, reason: "no-consent" };
    assert.match(show(absent), /not opted in, so Hail left it alone/u);
    assert.match(show(absent), /Give it the opt-in label again and Hail goes on/u);
    assert.match(
      show({ kind: "ended", reason: "no-consent", detail: "not-opted-in" }),
      /Give it the opt-in label again and Hail goes on/u,
    );
    assert.deepEqual(jsonOf(entry({ decision: null, due: foreign }))["due"], foreign);
    assert.deepEqual(jsonOf(entry({ decision: null, due: absent }))["due"], absent);
  });

  it("names every pause that can hold up what it lists, and until when", () => {
    const pause = { openedAt: NOW, nextProbeAt: null, detail: {}, reason: "budget" };
    const open = [
      { ...pause, scope: "global", scopeId: "", until: AT },
      { ...pause, scope: "repo", scopeId: "octo-org/other", until: null },
    ] as const;
    const all = pausesOf(open).split("\n");
    assert.match(all[0] ?? "", /^paused: global \(budget\) until 2031-03-04 07:50 UTC; /u);
    assert.match(
      all[1] ?? "",
      /^paused: repo:octo-org\/other \(budget\) until a person clears it; /u,
    );
    assert.equal(pausesOf(open, "octo-org/widgets").trim().split("\n").length, 1);
    assert.equal(pausesOf([]), "");
  });

  it("a decision at an earlier head is never shown as the outcome of the current one", () => {
    const { decision } = entry();
    const older = entry({
      ...{ currentHead: "9a".repeat(20), decision: null, outdated: decision },
      due: { kind: "nothing", lastJob: null },
    });
    assert.deepEqual(columnsOf(older), [
      ...["octo-org/widgets#12", "9a9a9a9a9a9a", "-", "outdated"],
      "NOTHING IS DUE (last job none); would-merge-if was for 3f3f3f3f3f3f (pushed head)",
      "2031-03-04 07:50 UTC",
    ]);
    const json = jsonOf(older);
    assert.deepEqual([json["head"], json["outcome"]], ["9a".repeat(20), null]);
    assert.equal((json["outdated"] as { outcome: string }).outcome, "would-merge-if");
    assert.equal(jsonOf(entry())["outdated"], null);
  });

  it("says that a person merges when that is all that is open", () => {
    const manual = { condition: "merge-mode", reason: "manual" };
    const checks = { condition: "checks-green", reason: "not-available" };
    const cells = (onlyIf: StoredShadowDecision["onlyIf"]) =>
      columnsOf(entry({}, { outcome: "would-merge-if", because: [], onlyIf })).slice(3, 5);
    assert.deepEqual(cells([manual]), [
      "would-merge-if (a person merges)",
      "everything passed; merge.mode is manual",
    ]);
    assert.deepEqual(cells([checks, manual]), [
      "would-merge-if (not a yes)",
      "open: checks-green: not-available, merge-mode: manual",
    ]);
  });

  it("marks a closed pull request with the time, whether it has a decision or not", () => {
    const closedAt = new Date("2031-03-04T09:00:00Z");
    const closed = entry({ closedAt });
    assert.equal(columnsOf(closed).at(-1), "2031-03-04 07:50 UTC, closed 2031-03-04 09:00 UTC");
    assert.equal(jsonOf(closed)["closedAt"], closedAt);
    const due = { kind: "ended", reason: "closed" } as const;
    const never = columnsOf(entry({ closedAt, decision: null, due }));
    assert.deepEqual(never.slice(-2), ["left: closed", "closed 2031-03-04 09:00 UTC"]);
  });

  it("a decision whose pull request has no known head is not shown as the current outcome", () => {
    const { decision } = entry();
    const due = { kind: "nothing", lastJob: null } as const;
    const unknown = entry({ currentHead: null, decision: null, outdated: decision, due });
    assert.deepEqual(columnsOf(unknown).slice(1, 4), ["-", "-", "head unknown"]);
    assert.match(columnsOf(unknown)[4] ?? "", /would-merge-if was for 3f3f3f3f3f3f/u);
    assert.deepEqual([jsonOf(unknown)["head"], jsonOf(unknown)["outcome"]], [null, null]);
  });

  it("the last line counts all; a line before it says how many the limit left out", () => {
    const list = {
      ...{
        entries: [entry()],
        total: 9,
        matching: 9,
        outdated: 2,
        headUnknown: 0,
        undecidedYet: 1,
        stuck: 1,
      },
      outcomes: { "would-merge": 3, "would-merge-if": 1, "would-not-merge": 2, undecided: 0 },
    };
    assert.equal(
      countsOf(list),
      "9 pull request(s), 3 would-merge, 1 would-merge-if (not a yes), 2 would-not-merge, 0 undecided, 2 outdated, 0 with an unknown head, 1 without a decision, 1 stuck",
    );
    assert.match(leftOut(list), /^8 older one\(s\) not shown; use --limit/u);
    assert.equal(leftOut({ ...list, matching: 1 }), "");
  });
});
