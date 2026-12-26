import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { RERUN_SETTLES_MS, decideRerun } from "../../../src/pipeline/merge/rerun.js";
import type { RerunInput, RerunStep } from "../../../src/pipeline/merge/rerun.js";

const NOW = new Date("2026-01-02T12:00:00Z");
const ago = (ms: number): Date => new Date(NOW.getTime() - ms);
const WAIT = 60 * 60_000;
const noise = { pipelineId: "77", outsideCode: true };
const real = { pipelineId: "78", outsideCode: false };
const first: RerunInput = {
  ...{ reason: "checks-failed", failed: [noise], running: false },
  ...{ rounds: 0, lastAt: null, since: null, now: NOW },
  settings: { maxRounds: 2, waitMs: WAIT, possible: true },
};
const second = { rounds: 1, lastAt: ago(10 * 60_000), since: ago(20 * 60_000) };
const tell = (note: Extract<RerunStep, { kind: "tell" }>["note"]): RerunStep => ({
  kind: "tell",
  note,
});
const wait: RerunStep = { kind: "wait" };

describe("decideRerun", () => {
  const rows: readonly (readonly [string, Partial<RerunInput>, RerunStep])[] = [
    ["noise: run it again", {}, { kind: "rerun", runs: ["77"] }],
    [
      "each run once",
      { failed: [noise, { ...noise }, { ...noise, pipelineId: "76" }] },
      { kind: "rerun", runs: ["76", "77"] },
    ],
    ["one real failure among noise: told at once", { failed: [noise, real] }, tell("none")],
    ["an unknown reason starts nothing", { reason: "unknown" }, tell("none")],
    ["a conflict starts nothing", { reason: "conflict" }, tell("none")],
    ["unreadable checks start nothing", { failed: null }, tell("none")],
    ["no failed check starts nothing", { failed: [] }, tell("none")],
    ["no permission", { settings: { ...first.settings, possible: false } }, tell("unavailable")],
    ["a check without a run", { failed: [noise, { outsideCode: true }] }, tell("unavailable")],
    ["a limit of none", { settings: { ...first.settings, maxRounds: 0 } }, tell("none")],
    ["the run is still going: not yet", { running: true }, wait],
    ["asked, not finished", { ...second, failed: [], running: true }, wait],
    ["asked, unreadable for the moment", { ...second, failed: null }, wait],
    ["asked, passed", { ...second, failed: [] }, tell("passed")],
    ["asked, a real failure now", { ...second, failed: [real] }, tell("again")],
    ["asked, noise again: a second round", second, { kind: "rerun", runs: ["77"] }],
    ["the limit is used up", { ...second, rounds: 2 }, tell("again")],
    [
      "right after asking, the old results prove nothing",
      { ...second, lastAt: ago(RERUN_SETTLES_MS - 1), failed: [real] },
      wait,
    ],
    [
      "right after asking, an empty list is no pass",
      { ...second, lastAt: ago(RERUN_SETTLES_MS - 1), failed: [] },
      wait,
    ],
    [
      "the wait ends",
      { ...second, since: ago(WAIT), failed: [], running: true },
      tell("unfinished"),
    ],
    ["the wait ends before a new round", { ...second, since: ago(WAIT) }, tell("again")],
    [
      "asked, and not even the reason can be read",
      { ...second, reason: "unknown", failed: null },
      wait,
    ],
    [
      "used up on an earlier commit of the queue: nothing is said of a re-run",
      { rounds: 2 },
      tell("none"),
    ],
    [
      "asked for an earlier commit only: nothing passed here",
      { rounds: 1, failed: [] },
      tell("none"),
    ],
    ["the wait ends unread", { ...second, since: ago(WAIT), failed: null }, tell("unfinished")],
  ];
  for (const [title, change, expected] of rows) {
    it(title, () => {
      assert.deepEqual(decideRerun({ ...first, ...change }), expected);
    });
  }
});
