import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { noticeFor } from "../../../src/pipeline/limits/loopNotice.js";
import type { Halt } from "../../../src/pipeline/limits/loopNotice.js";
import type { LimitId } from "../../../src/pipeline/limits/loopTypes.js";
import { limitNoticeKind, toLoopVerdict } from "../../../src/pipeline/limits/verdict.js";
import {
  MAX_NOTICE_FIELD_CHARS,
  renderNotice,
  roundBrakeNotice,
} from "../../../src/pipeline/notices.js";

/**
 * What ends a stop at a limit: the `extend` command, a push, or nothing on
 * this pull request. Time lifts none: when a parked pull request has waited
 * for `park_timeout`, the wait ends and the limit is still reached.
 */
type Lift = "command" | "push" | "nothing";

interface Expected {
  /** Below the hard ceiling, where an extension helps. */
  readonly below: readonly Lift[];
  readonly atCeiling: readonly Lift[];
  /** What the governor knows about this halt besides the limit and its figures. */
  readonly more: readonly Partial<Halt>[];
}

const EITHER = { below: ["command", "push"], atCeiling: ["push"] } as const;
const COMMAND = { below: ["command"], atCeiling: ["nothing"] } as const;

/** The longest path a notice quotes, of characters that are each written as an escape. */
const LONG = "\u0001".repeat(4096);

const sizeHalts = (limit: "pr.max_changed_lines" | "pr.max_files" | "file.max_lines") => {
  const finding = { limit, action: "stop", fixable: false, actual: 9, max: 5 } as const;
  const named = limit === "file.max_lines" ? { ...finding, path: LONG } : finding;
  return [{ finding: named }, { finding: named, refusedPush: true }] as const;
};
const fixHalts = (limit: "fix.max_changed_lines_per_round" | "fix.max_growth") => {
  const finding = { limit, action: "stop", fixable: false, actual: 9, max: 5 } as const;
  return [
    { finding: { ...finding, beforeUnknown: true }, refusedPush: true },
    { finding: { ...finding, beforeUnknown: true }, noRoom: true },
  ] as const;
};

/** Every limit there is: a new one does not compile until it is written down here. */
const LIMITS: Readonly<Record<LimitId, Expected>> = {
  "review.max_rounds_per_head": { ...EITHER, more: [{ step: "review" }] },
  "fix.max_rounds_per_head": { ...EITHER, more: [{ step: "fix" }] },
  "external.max_rounds_per_head": { ...EITHER, more: [{ step: "external" }] },
  "review.max_rounds_per_pr": { ...COMMAND, more: [{ step: "review" }, { step: "fix" }] },
  // Only the fixer is held back: what a person pushes is reviewed.
  "fix.max_rounds_per_pr": { ...EITHER, more: [{ step: "fix" }] },
  "external.max_rounds_per_pr": { ...COMMAND, more: [{ step: "external" }, { step: "fix" }] },
  "external.max_unanswered_per_head": { ...EITHER, more: [{ step: "external" }] },
  "external.max_unanswered_per_pr": { ...COMMAND, more: [{ step: "external" }] },
  // Nothing has to be updated any more once somebody has done it by hand.
  "update.max_rounds_per_pr": { ...EITHER, more: [{ step: "update" }] },
  "update.max_attempts_per_file": {
    ...EITHER,
    more: [
      { step: "update", files: [{ path: "src/a.ts" }] },
      { step: "update", files: [{ path: LONG, otherPr: 123456 }, { path: "b" }, { path: "c" }] },
    ],
  },
  max_elapsed: { ...COMMAND, more: [{}, { actual: Infinity }] },
  no_progress: {
    ...COMMAND,
    more: (
      [
        "oscillation",
        "repeated-finding",
        "reviewer-flip-flop",
        "only-minor-findings",
        "findings-not-decreasing",
        "claims-untestable",
      ] as const
    ).map((reason) => ({
      progress: { kind: "no-progress", reason, times: 3 } as NonNullable<Halt["progress"]>,
    })),
  },
  "pr.max_changed_lines": { ...EITHER, more: sizeHalts("pr.max_changed_lines") },
  "pr.max_files": { ...EITHER, more: sizeHalts("pr.max_files") },
  "file.max_lines": { ...EITHER, more: sizeHalts("file.max_lines") },
  "fix.max_changed_lines_per_round": {
    ...EITHER,
    more: fixHalts("fix.max_changed_lines_per_round"),
  },
  "fix.max_growth": { ...EITHER, more: fixHalts("fix.max_growth") },
};

/** The comment a person reads for this halt. */
function posted(halt: Halt): string {
  const now = new Date("2026-03-01T00:00:00Z");
  const notice = noticeFor(halt, "bot:extend");
  const { action: kind, limit } = halt;
  const verdict = toLoopVerdict({ kind, limit, reached: [limit], notice, warnings: [] }, now, 1000);
  assert.ok(verdict.action !== "continue");
  // Together the fields share one line of the comment, and a step may put a sentence before them.
  assert.ok(verdict.detail.length <= MAX_NOTICE_FIELD_CHARS - 150, String(verdict.detail.length));
  const at = { threadKey: "octo-org/widgets#1", head: "a".repeat(40), retryTag: "bot:retry" };
  return renderNotice(
    roundBrakeNotice(at, verdict.reason, verdict.detail, limitNoticeKind(verdict.action)),
    { commandTags: ["bot:extend", "bot:retry"], markerNamespace: null },
  );
}

/** What the text says lifts the limit. A sentence that says what does not help names nothing. */
function lifts(text: string): Lift[] {
  const said = text.split(/(?<=[.:])\s+/u).filter((s) => !/\b(does not|no command)\b/iu.test(s));
  const names = (pattern: RegExp): boolean => said.some((sentence) => pattern.test(sentence));
  return [
    ...(names(/\bcomments? bot:extend\b/u) ? (["command"] as const) : []),
    ...(names(/\bpush\b/iu) ? (["push"] as const) : []),
    ...(names(/^Nothing resumes the loop on this pull request/u) ? (["nothing"] as const) : []),
  ];
}

describe("the notice about a limit", () => {
  for (const [limit, { below, atCeiling, more }] of Object.entries(LIMITS)) {
    it(`names what lifts limits.${limit}, and nothing that does not`, () => {
      for (const extra of more) {
        const halt = { limit: limit as LimitId, actual: 9, max: 5, ...extra };
        for (const action of ["stop", "park"] as const) {
          const text = posted({ ...halt, action, atCeiling: false });
          assert.deepEqual(lifts(text), below, text);
        }
        const text = posted({ ...halt, action: "stop", atCeiling: true });
        assert.deepEqual(lifts(text), atCeiling, text);
      }
    });
  }

  it("names a push for a change nobody can measure: no command can skip that check", () => {
    const halt = { limit: "pr.max_files", action: "stop", actual: 9, max: 5 } as const;
    for (const unmeasured of ["total", "file-list-truncated", "sources-disagree"] as const) {
      const text = posted({ ...halt, atCeiling: true, unmeasured });
      assert.deepEqual(lifts(text), ["push"], text);
    }
  });
});
