import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { columnsOf, countsOf, jsonOf, parseSince } from "../../src/cli/commands/decisions.js";
import { EXIT_USAGE, runCli } from "../../src/cli/run.js";
import type { ShadowListEntry } from "../../src/core/shadowDecisionList.js";
import { testContext } from "./support.js";

const NOW = new Date("2031-03-04T12:00:00Z");
const AT = new Date("2031-03-04T07:50:30Z");
const HEAD = "3f".repeat(20);

function entry(over: Partial<ShadowListEntry> = {}): ShadowListEntry {
  return {
    ...{ threadKey: "octo-org/widgets#12", repo: "octo-org/widgets", number: 12 },
    ...{ currentHead: HEAD, due: null },
    decision: {
      ...{ threadKey: "octo-org/widgets#12", headSha: HEAD, commitSha: HEAD },
      ...{ outcome: "would-merge-if", because: [], resolvedByFix: 0, notice: null },
      onlyIf: [
        { condition: "checks-green", reason: "checks-pending" },
        { condition: "external-review", reason: "external-pending", names: ["second-reader"] },
      ],
      ...{ review: null, external: null, firstAt: AT, decidedAt: AT, decisions: 1 },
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
    ];
    for (const [argv, says] of cases) {
      const { context, err } = testContext();
      assert.equal(await runCli(["decisions", ...argv], context), EXIT_USAGE);
      assert.match(err(), says);
    }
  });

  it("names the outcome, its conditions, who would be asked, and the time in UTC", () => {
    assert.deepEqual(columnsOf(entry()), [
      ...["octo-org/widgets#12", "3f3f3f3f3f3f", "would-merge-if"],
      "only if checks-green: checks-pending, external-review: external-pending (second-reader)",
      "2031-03-04 07:50 UTC",
    ]);
  });

  it("says what is due when the current head has no decision, and stands out when nothing is", () => {
    const text = (due: ShadowListEntry["due"], decision: ShadowListEntry["decision"] = null) =>
      columnsOf(entry({ decision, due })).join("|");
    assert.match(
      text({ kind: "job", job: "run.merge", at: AT }),
      /next is run\.merge, due .* UTC/u,
    );
    assert.match(text({ kind: "wait", reason: "external-pending", until: AT }), /waits: .* UTC/u);
    assert.match(text({ kind: "ended", reason: "no-consent" }), /left: no-consent/u);
    assert.match(text({ kind: "nothing", lastJob: "run.fixer" }), /NOTHING IS DUE .*run\.fixer/u);
    const older = entry({ currentHead: "9a".repeat(20), due: { kind: "nothing", lastJob: null } });
    assert.match(columnsOf(older).join("|"), /head is now 9a9a9a9a9a9a: NOTHING IS DUE/u);
  });

  it("counts the outcomes, those without one, and the stuck ones", () => {
    const stuck = entry({ decision: null, due: { kind: "nothing", lastJob: null } });
    assert.equal(
      countsOf([entry(), stuck]),
      "2 pull request(s), 0 would-merge, 1 would-merge-if, 0 would-not-merge, 0 undecided, 1 without a decision, 1 where nothing is due",
    );
    assert.deepEqual(jsonOf(stuck)["due"], { kind: "nothing", lastJob: null });
    assert.equal(jsonOf(stuck)["outcome"], null);
    assert.equal(jsonOf(entry())["due"], null);
  });
});
