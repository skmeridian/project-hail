import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type {
  MergeAfter,
  MergeAttempt,
  MergeCallOutcome,
  MergeOutcome,
} from "../../../src/pipeline/merge/index.js";
import { interpretMergeResult, resumeMerge } from "../../../src/pipeline/merge/index.js";
import { HEAD, ok, OTHER_HEAD, RATE_LIMITED, UNREADABLE } from "./fixtures.js";

const direct: MergeAttempt = { expectedHead: HEAD, mode: "direct", readsDone: 0, maxReads: 3 };
const last: MergeAttempt = { ...direct, readsDone: 2 };
const OK: MergeCallOutcome = { kind: "ok", mergeCommit: "c".repeat(40) };
const UNKNOWN: MergeCallOutcome = { kind: "unknown" };
const rej = (code: Extract<MergeCallOutcome, { kind: "rejected" }>["code"]): MergeCallOutcome => ({
  kind: "rejected",
  code,
});
const open: MergeAfter = { state: "open", headSha: HEAD };
const merged: MergeAfter = { state: "merged", headSha: HEAD, mergeCommit: "d".repeat(40) };
const CALLS: readonly MergeCallOutcome[] = [
  OK,
  UNKNOWN,
  { kind: "rate-limited" },
  rej("head-mismatch"),
  rej("conflict"),
  rej("not-mergeable"),
  rej("protected-branch-refused"),
  rej("forbidden"),
  rej("not-found"),
  rej("other"),
];

function kindOf(o: MergeOutcome): string {
  return o.kind === "not-merged" ? `not-merged:${o.reason}:${o.stop}` : o.kind;
}

describe("interpretMergeResult (direct)", () => {
  const rows: readonly (readonly [string, MergeAttempt, MergeCallOutcome, MergeAfter, string])[] = [
    ["ok and read as merged", direct, OK, merged, "merged"],
    ["no answer, but read as merged: the read decides", direct, UNKNOWN, merged, "merged"],
    [
      "rejected, but read as merged at the expected head: the read decides",
      direct,
      rej("other"),
      merged,
      "merged",
    ],
    [
      "ok, but read as merged at another head",
      direct,
      OK,
      { ...merged, headSha: OTHER_HEAD },
      "merged-other-head",
    ],
    [
      "no answer, merged at another head",
      direct,
      UNKNOWN,
      { ...merged, headSha: OTHER_HEAD },
      "merged-other-head",
    ],
    ["ok, still open: not believed yet", direct, OK, open, "unconfirmed"],
    ["ok, still open after the last read", last, OK, open, "not-merged:merge-unconfirmed:refuse"],
    ["no answer, still open: read again, do not call again", direct, UNKNOWN, open, "unconfirmed"],
    [
      "no answer, still open after the last read",
      last,
      UNKNOWN,
      open,
      // Not a retry: a few quiet reads do not prove the call will never apply.
      "not-merged:merge-outcome-unknown:refuse",
    ],
    [
      "closed without merging",
      direct,
      OK,
      { state: "closed", headSha: HEAD },
      "not-merged:closed:skip",
    ],
    [
      "head moved while open",
      direct,
      OK,
      { ...open, headSha: OTHER_HEAD },
      "not-merged:head-moved:skip",
    ],
    [
      "no answer and the head moved",
      direct,
      UNKNOWN,
      { ...open, headSha: OTHER_HEAD },
      "not-merged:head-moved:skip",
    ],
    ["rejected: head mismatch", direct, rej("head-mismatch"), open, "not-merged:head-moved:skip"],
    ["rejected: conflict", direct, rej("conflict"), open, "not-merged:conflict:route"],
    [
      "rejected: not mergeable",
      direct,
      rej("not-mergeable"),
      open,
      "not-merged:forge-not-mergeable:refuse",
    ],
    [
      "rejected: branch protection",
      direct,
      rej("protected-branch-refused"),
      open,
      "not-merged:forge-protection-refused:refuse",
    ],
    ["rejected: forbidden", direct, rej("forbidden"), open, "not-merged:forge-forbidden:refuse"],
    ["rejected: not found", direct, rej("not-found"), open, "not-merged:forge-not-found:refuse"],
    ["rejected: other", direct, rej("other"), open, "not-merged:merge-rejected:refuse"],
    ["rate limited", direct, { kind: "rate-limited" }, open, "not-merged:rate-limited:retry"],
  ];
  for (const [title, before, call, after, expected] of rows) {
    it(title, () => {
      assert.equal(kindOf(interpretMergeResult(before, call, ok(after))), expected);
    });
  }

  it("takes the merge commit from the read, then from the call", () => {
    assert.deepEqual(interpretMergeResult(direct, OK, ok(merged)), {
      kind: "merged",
      mergeCommit: "d".repeat(40),
    });
    const bare: MergeAfter = { state: "merged", headSha: HEAD };
    assert.deepEqual(interpretMergeResult(direct, OK, ok(bare)), {
      kind: "merged",
      mergeCommit: "c".repeat(40),
    });
    assert.deepEqual(interpretMergeResult(direct, UNKNOWN, ok(bare)), {
      kind: "merged",
      mergeCommit: null,
    });
  });

  it("a conflict rejection routes to conflict resolution; refusals notify a person", () => {
    const conflict = interpretMergeResult(direct, rej("conflict"), ok(open));
    assert.ok(conflict.kind === "not-merged");
    assert.equal(conflict.routeTo, "run.resolve-conflict");
    for (const call of CALLS) {
      const o = interpretMergeResult(last, call, ok(open));
      if (o.kind === "not-merged")
        assert.equal(o.notify, o.stop === "refuse", JSON.stringify(call));
    }
  });
});

describe("interpretMergeResult when the re-read fails", () => {
  for (const after of [UNREADABLE, RATE_LIMITED]) {
    it(`never claims success or failure for a call that may have been applied (${after.ok ? "" : after.why})`, () => {
      assert.deepEqual(interpretMergeResult(direct, OK, after), {
        kind: "unconfirmed",
        reason: "re-read-failed",
      });
      assert.deepEqual(interpretMergeResult(direct, UNKNOWN, after), {
        kind: "unconfirmed",
        reason: "re-read-failed",
      });
      assert.deepEqual(interpretMergeResult(last, UNKNOWN, after), {
        kind: "unconfirmed",
        reason: "re-read-failed",
      });
    });
  }

  it("a definite rejection needs no confirmation", () => {
    assert.equal(
      kindOf(interpretMergeResult(direct, rej("conflict"), UNREADABLE)),
      "not-merged:conflict:route",
    );
    assert.equal(
      kindOf(interpretMergeResult(direct, { kind: "rate-limited" }, UNREADABLE)),
      "not-merged:rate-limited:retry",
    );
  });
});

describe("interpretMergeResult: invariants over every combination", () => {
  const afters: readonly MergeAfter[] = [
    open,
    { ...open, headSha: OTHER_HEAD },
    { ...open, inQueue: true },
    { ...open, autoMergeArmed: true },
    merged,
    { ...merged, headSha: OTHER_HEAD },
    { state: "closed", headSha: HEAD },
  ];
  const modes = ["direct", "auto-merge", "queue", "manual"] as const;

  it("reports merged exactly when the read shows merged at the expected head", () => {
    for (const mode of modes) {
      for (const readsDone of [0, 2]) {
        for (const call of CALLS) {
          for (const after of afters) {
            const o = interpretMergeResult({ ...direct, mode, readsDone }, call, ok(after));
            const label = `${mode} ${JSON.stringify(call)} ${JSON.stringify(after)}`;
            if (call.kind === "rate-limited") {
              assert.equal(o.kind, "not-merged", label);
              continue;
            }
            assert.equal(
              o.kind === "merged",
              after.state === "merged" && after.headSha === HEAD,
              label,
            );
            if (after.state === "merged" && after.headSha !== HEAD)
              assert.equal(o.kind, "merged-other-head", label);
          }
        }
      }
    }
  });

  it("an unknown outcome never yields a blind retry while reads remain", () => {
    for (const mode of modes) {
      const o = interpretMergeResult({ ...direct, mode }, UNKNOWN, ok(open));
      assert.equal(o.kind, "unconfirmed", mode);
    }
  });
});

describe("interpretMergeResult (other modes)", () => {
  it("auto-merge is confirmed by the armed flag, whatever the call said", () => {
    const before: MergeAttempt = { ...direct, mode: "auto-merge" };
    const armed = ok<MergeAfter>({ ...open, autoMergeArmed: true });
    assert.deepEqual(interpretMergeResult(before, OK, armed), { kind: "requested", what: "armed" });
    assert.deepEqual(interpretMergeResult(before, UNKNOWN, armed), {
      kind: "requested",
      what: "armed",
    });
    assert.equal(interpretMergeResult(before, OK, ok(open)).kind, "unconfirmed");
    assert.equal(interpretMergeResult(before, OK, ok(merged)).kind, "merged");
  });

  it("the queue is confirmed by the queue flag", () => {
    const before: MergeAttempt = { ...direct, mode: "queue" };
    const queued = ok<MergeAfter>({ ...open, inQueue: true });
    assert.deepEqual(interpretMergeResult(before, UNKNOWN, queued), {
      kind: "requested",
      what: "enqueued",
    });
    assert.equal(
      kindOf(interpretMergeResult({ ...before, readsDone: 2 }, UNKNOWN, ok(open))),
      "not-merged:merge-outcome-unknown:refuse",
    );
  });

  it("the flags of another mode do not confirm", () => {
    const queued = ok<MergeAfter>({ ...open, inQueue: true, autoMergeArmed: true });
    assert.equal(interpretMergeResult(direct, OK, queued).kind, "unconfirmed");
  });

  it("manual mode is done when the marking call succeeded", () => {
    const before: MergeAttempt = { ...direct, mode: "manual" };
    assert.deepEqual(interpretMergeResult(before, OK, ok(open)), {
      kind: "requested",
      what: "marked-ready",
    });
    assert.equal(interpretMergeResult(before, UNKNOWN, ok(open)).kind, "unconfirmed");
  });
});

describe("resumeMerge", () => {
  it("never plans again once a call was sent", () => {
    assert.equal(resumeMerge("absent"), "plan");
    assert.equal(resumeMerge("reserved"), "plan");
    assert.equal(resumeMerge("attempted"), "confirm-by-read");
    assert.equal(resumeMerge("confirmed"), "done");
  });
});
