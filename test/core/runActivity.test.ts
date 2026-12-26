import assert from "node:assert/strict";
import { test } from "node:test";

import { describeRun, span } from "../../src/core/runActivity.js";
import type { RunFacts } from "../../src/core/runActivity.js";

const START = Date.UTC(2031, 2, 4, 12);
const at = (minutes: number): Date => new Date(START + minutes * 60_000);
const facts = (extra: Partial<RunFacts>): RunFacts => ({
  ...{ startedAt: at(0), lastActivityAt: at(0), finishedAt: null, tool: null, ended: null },
  ...{ idleLimitMs: 20 * 60_000, state: "running", failure: null, supervised: true },
  ...{ readAt: at(0) },
  ...extra,
});

test("a run in words tells a busy agent from a silent one and says how it ended", () => {
  const bash = { name: "Bash", since: at(1) };
  const said: readonly (readonly [string, Partial<RunFacts>])[] = [
    ["working", { lastActivityAt: at(9), readAt: at(9.5) }],
    ["running Bash for 8 min", { tool: bash, lastActivityAt: at(9), readAt: at(9) }],
    [
      "running Bash for 8 min; no sign for 8 min, is ended after 20 min",
      { tool: bash, lastActivityAt: at(1), readAt: at(9) },
    ],
    ["no sign for 9 min, is ended after 20 min", { readAt: at(9) }],
    ["no sign for 9 min", { lastActivityAt: null, idleLimitMs: null, readAt: at(9) }],
    ["its worker is gone; what it wrote so far is in its log", { supervised: false }],
    ["ended after 6 min: exited", { finishedAt: at(6), ended: "exited", state: "exited" }],
    [
      "ended after 6 min: lost (host-gone)",
      { finishedAt: at(6), state: "lost", failure: "host-gone" },
    ],
  ];
  for (const [words, extra] of said) assert.equal(describeRun(facts(extra)), words);
});

test("a span has at most two units", () => {
  const spans = [-5, 59_999, 60_000, 3_600_000, 7_500_000].map(span);
  assert.deepEqual(spans, ["0 s", "59 s", "1 min", "1 h", "2 h 5 min"]);
});
