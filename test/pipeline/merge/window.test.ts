import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { MergeWindow } from "../../../src/pipeline/merge/index.js";
import { evaluateMergeWindow } from "../../../src/pipeline/merge/index.js";

const at = (iso: string): Date => new Date(iso);
const weekdays: MergeWindow = {
  days: [1, 2, 3, 4, 5],
  start: "09:00",
  end: "17:00",
  utcOffsetMinutes: 0,
};
const state = (
  now: string,
  windows: MergeWindow[],
  freezes: Parameters<typeof evaluateMergeWindow>[1]["freezes"] = [],
) => evaluateMergeWindow(at(now), { windows, freezes });

describe("evaluateMergeWindow", () => {
  it("is always open with no windows and no freezes", () => {
    assert.deepEqual(state("2026-03-07T03:00:00Z", []), { open: true });
  });

  const rows: readonly (readonly [string, string, boolean, string | null])[] = [
    // 2026-03-04 is a Wednesday.
    ["inside", "2026-03-04T12:00:00Z", true, null],
    ["at the start", "2026-03-04T09:00:00Z", true, null],
    ["at the end (exclusive)", "2026-03-04T17:00:00Z", false, "2026-03-05T09:00:00.000Z"],
    ["before the start", "2026-03-04T08:59:59Z", false, "2026-03-04T09:00:00.000Z"],
    ["Friday evening waits for Monday", "2026-03-06T18:00:00Z", false, "2026-03-09T09:00:00.000Z"],
    ["Sunday waits for Monday", "2026-03-08T12:00:00Z", false, "2026-03-09T09:00:00.000Z"],
  ];
  for (const [title, now, open, until] of rows) {
    it(title, () => {
      const result = state(now, [weekdays]);
      assert.equal(result.open, open);
      if (!result.open) {
        assert.equal(result.reason, "outside-window");
        assert.equal(result.until?.toISOString() ?? null, until);
      }
    });
  }

  it("applies the UTC offset to days and times", () => {
    const east: MergeWindow = { days: [1], start: "09:00", end: "17:00", utcOffsetMinutes: 600 };
    // Monday 09:00 at +10:00 is Sunday 23:00 UTC.
    assert.equal(state("2026-03-08T23:00:00Z", [east]).open, true);
    assert.equal(state("2026-03-08T22:59:00Z", [east]).open, false);
    assert.equal(state("2026-03-09T07:00:00Z", [east]).open, false);
    const west: MergeWindow = { days: [1], start: "09:00", end: "17:00", utcOffsetMinutes: -300 };
    assert.equal(state("2026-03-09T14:00:00Z", [west]).open, true);
    assert.equal(state("2026-03-09T13:59:00Z", [west]).open, false);
  });

  it("supports a window that runs past midnight", () => {
    const night: MergeWindow = { days: [5], start: "22:00", end: "02:00", utcOffsetMinutes: 0 };
    assert.equal(state("2026-03-06T23:00:00Z", [night]).open, true);
    assert.equal(
      state("2026-03-07T01:59:00Z", [night]).open,
      true,
      "Saturday morning belongs to Friday's window",
    );
    assert.equal(state("2026-03-07T02:00:00Z", [night]).open, false);
    assert.equal(state("2026-03-06T01:00:00Z", [night]).open, false, "Friday morning does not");
  });

  it("is open when any window is open, and reports the earliest next opening", () => {
    const sat: MergeWindow = { days: [6], start: "10:00", end: "11:00", utcOffsetMinutes: 0 };
    assert.equal(state("2026-03-07T10:30:00Z", [weekdays, sat]).open, true);
    const closed = state("2026-03-06T18:00:00Z", [weekdays, sat]);
    assert.equal(closed.open ? null : closed.until?.toISOString(), "2026-03-07T10:00:00.000Z");
  });

  it("a freeze wins over an open window and names its end", () => {
    const freeze = {
      from: at("2026-03-04T00:00:00Z"),
      to: at("2026-03-05T00:00:00Z"),
      label: "release",
    };
    assert.deepEqual(state("2026-03-04T12:00:00Z", [weekdays], [freeze]), {
      open: false,
      reason: "freeze",
      until: freeze.to,
      label: "release",
    });
    assert.equal(
      state("2026-03-05T12:00:00Z", [weekdays], [freeze]).open,
      true,
      "the end is exclusive",
    );
    assert.equal(state("2026-03-03T23:59:59Z", [], [freeze]).open, true);
    assert.equal(state("2026-03-04T00:00:00Z", [], [freeze]).open, false);
  });

  it("a freeze with an invalid date is in force", () => {
    const freeze = { from: new Date(Number.NaN), to: at("2026-03-05T00:00:00Z"), label: "x" };
    const result = state("2026-01-01T00:00:00Z", [], [freeze]);
    assert.equal(result.open, false);
  });

  const bad: readonly (readonly [string, MergeWindow])[] = [
    ["a malformed start", { ...weekdays, start: "9:00" }],
    ["an impossible end", { ...weekdays, end: "24:00" }],
    ["no days", { ...weekdays, days: [] }],
    ["a day out of range", { ...weekdays, days: [7] }],
    ["a fractional day", { ...weekdays, days: [1.5] }],
    ["an absurd offset", { ...weekdays, utcOffsetMinutes: 5000 }],
    ["a non-numeric offset", { ...weekdays, utcOffsetMinutes: Number.NaN }],
  ];
  for (const [title, window] of bad) {
    it(`${title} closes merging instead of being ignored`, () => {
      assert.deepEqual(
        state("2026-03-04T12:00:00Z", [weekdays, window]).open,
        true,
        "an earlier valid window that is open still decides",
      );
      assert.deepEqual(state("2026-03-04T12:00:00Z", [window]), {
        open: false,
        reason: "window-invalid",
        until: null,
      });
    });
  }
});
