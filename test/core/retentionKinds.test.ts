// Every kind of effect is either kept for good or listed here as one that may go.
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { it } from "node:test";
import { fileURLToPath } from "node:url";

import { ANSWERED_KINDS } from "../../src/core/retention.js";

const SRC = fileURLToPath(new URL("../../src", import.meta.url));
/** How the source names a kind of effect: `…_EFFECT`, `…_EFFECT_KIND`, and the two times in `ANSWERED_AT`. */
const NAMED = /\bconst \w*EFFECT(?:_KIND)?\s*=\s*"([^"]+)"/gu;
const TIMES = /\bconst ANSWERED_AT\s*=\s*\{([^}]*)\}/gu;

function kindsInSource(): string[] {
  const kinds = new Set<string>();
  for (const file of readdirSync(SRC, { recursive: true, encoding: "utf8" })) {
    if (!file.endsWith(".ts")) continue;
    const text = readFileSync(join(SRC, file), "utf8");
    for (const [, kind = ""] of text.matchAll(NAMED)) kinds.add(kind);
    for (const [, times = ""] of text.matchAll(TIMES)) {
      for (const [, kind = ""] of times.matchAll(/"([^"]+)"/gu)) kinds.add(kind);
    }
  }
  return [...kinds].sort();
}

/**
 * Kinds that go with a closed pull request. Before you add one: would an old
 * comment or review of a person count as new without its row? Then it belongs
 * in `ANSWERED_KINDS`, and its row must name no person.
 */
const GOES: readonly string[] = [
  "approval",
  "approval-asked",
  "authz.denial-notice",
  "base-loss-accepted",
  "base-loss-told",
  "base-seen",
  "build.left-branch",
  "build.pull",
  "build.pull-changed",
  "build.pull-label",
  "build.pull-told",
  "clear-conflict",
  "command.base-loss-refused",
  "command.clear-review",
  "command.fix-answer",
  "command.head-not-shown",
  "command.hold-stays",
  "command.merge-not-retried",
  "command.nothing-cleared",
  "command.off-answer",
  "command.off-answer-due",
  "command.off-answer-void",
  "command.on-refused",
  "command.stage-off",
  "comment-wait",
  "external-advisory-answered",
  "external-advisory-fix",
  "external-agent-review",
  "external-agent-review-post",
  "external-agent-wait",
  "external-retry",
  "external-seat",
  "external-summon",
  "external-summon-absent",
  "external-summon-comment",
  "fix-answer",
  "fix-answer-ended",
  "fix-author",
  "fix-claims",
  "fix-decision-unanswered",
  "fix-dequeue",
  "fix-external-declined",
  "fix-left-open",
  "fix-left-queue",
  "fix-left-queue-told",
  "fix-no-work",
  "fix-post",
  "fix-push",
  "fix-push-outcome",
  "fix-shadowed",
  "fix-size",
  "fix-turn",
  "fix-verified",
  "gate-advisory",
  "gate-threads-first",
  "gate-wait",
  "head-at",
  "head-seen",
  "hold.reminder",
  "issue.notice",
  "loop-finished",
  "merge",
  "merge-branch-delete",
  "merge-changed",
  "merge-dequeue",
  "merge-dequeue-stop",
  "merge-line",
  "merge-queue-base",
  "merge-queue-failure",
  "merge-read",
  "merge-ready",
  "merge-waited",
  "notice",
  "notice.mention",
  "notice.terminal",
  "post-absent",
  "queue-conflict",
  "queue-failure-elsewhere",
  "queue-removal-handled",
  "queue-repair",
  "queue-rerun",
  "queue-rerun-round",
  "queue-reviewer-role",
  "reconcile-planned",
  "request-not-counted",
  "resolve-ended",
  "resolve-push",
  "review-again",
  "review-check",
  "review-cleared",
  "review-post",
  "scan-ended",
  "scan-try",
  "scan-wait",
  "shadow-fix-summary",
  "shadow-scan",
  "shadow-vulns",
  "size-measure",
  "thread-reopen",
  "thread-reply",
  "thread-resolve",
  "thread-settled",
  "thread-stranger",
  "thread-would-resolve",
  "update-ended",
  "update-push",
  "update-shadowed",
];

it("asks for a decision about every kind of effect: kept for good, or gone with the pull request", () => {
  assert.deepEqual(kindsInSource(), [...ANSWERED_KINDS, ...GOES].sort());
});
