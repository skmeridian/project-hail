import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { TransientError } from "../../../src/core/types.js";
import { stopJob } from "../../../src/pipeline/handlers/common.js";
import type { LoopQuestion, LoopStep, LoopVerdict } from "../../../src/pipeline/handlers/deps.js";
import { SHADOW_FLAG } from "../../../src/pipeline/handlers/effect.js";
import { FIX_SHADOWED_EFFECT } from "../../../src/pipeline/handlers/shadowLoop.js";
import { stopNotice } from "../../../src/pipeline/handlers/shared.js";
import { noticeFor } from "../../../src/pipeline/limits/loopNotice.js";
import type { LimitId } from "../../../src/pipeline/limits/loopTypes.js";
import { fixRejectedNotice, usualActions, withoutRetry } from "../../../src/pipeline/notices.js";
import type { NoticeKind } from "../../../src/pipeline/types.js";
import { createHarness } from "./harness.js";

const REPAIR = "Repair the widget press.";

/** The governor's own answer at a used-up limit. */
function used(limit: LimitId, step: LoopStep, atCeiling = false): LoopVerdict {
  const halt = { limit, step, action: "stop", actual: 2, max: 2, atCeiling } as const;
  const { reason, what, why, actions, atCeiling: ceiling } = noticeFor(halt, "bot:extend");
  const detail = [what, why, ...actions].join(" ");
  return { action: "stop", reason, detail, ...(ceiling === true ? { atCeiling: true } : {}) };
}

function setup() {
  const harness = createHarness();
  const pr = harness.addOptedInPr();
  const threadKey = harness.threadKey(pr.ref);
  const at = { threadKey, head: pr.headSha, retryTag: "bot:retry" };
  const asked: LoopQuestion[] = [];
  const stopAt = (step: LoopStep, limit: LimitId, atCeiling?: boolean) => {
    harness.governor = (question) => {
      asked.push(question);
      return question.step === step ? used(limit, step, atCeiling) : { action: "continue" };
    };
  };
  const posted = async (kind: NoticeKind, extra: Record<string, string> = {}): Promise<string> => {
    const text = { reason: "invented", what: "It stopped.", why: "Something went wrong." };
    const job = stopJob(stopNotice(kind, at, text, [REPAIR]));
    await harness.run({ ...job, payload: { ...job.payload, ...extra } });
    return harness.host.peekComments({ kind: "pr", ...pr.ref }).at(-1)?.body ?? "";
  };
  return { harness, pr, threadKey, at, asked, stopAt, posted };
}

describe("the advice to try again", () => {
  it("a refused fix after the last round at this commit names the extension, not a retry that stops at once", async () => {
    const s = setup();
    s.stopAt("fix", "fix.max_rounds_per_head");
    await s.harness.run(
      stopJob(fixRejectedNotice(s.at, "path-not-allowed", "A file may not be changed.")),
    );
    const [body = "", ...others] = s.harness.host
      .peekComments({ kind: "pr", ...s.pr.ref })
      .map((comment) => comment.body);
    assert.deepEqual(others, []);
    assert.doesNotMatch(body, /bot:retry/u);
    assert.match(body, /limits\.fix\.max_rounds_per_head/u);
    assert.match(body, /comment bot:extend/u);
    assert.match(body, /Push a commit: a new head has its own count/u);
    assert.match(body, /- Make the change yourself and push it\./u, "the other advice stays");
  });

  const STOPS: readonly (readonly [NoticeKind, LoopStep, LimitId, Record<string, string>?])[] = [
    ["fix-failed", "fix", "fix.max_rounds_per_head"],
    ["fix-rejected", "fix", "fix.max_rounds_per_pr"],
    ["review-unusable", "review", "review.max_rounds_per_head"],
    ["external-review-stalled", "external", "external.max_unanswered_per_head"],
    ["conflict-unresolved", "update", "update.max_rounds_per_pr"],
    ["job-failed", "fix", "max_elapsed", { failedKind: "run.fixer" }],
    // The command starts the loop at its first step, whatever stopped.
    ["gate-blocked", "review", "review.max_rounds_per_pr"],
    ["config-invalid", "review", "max_elapsed"],
    ["runner-unavailable", "review", "no_progress"],
    ["budget-exhausted", "review", "pr.max_changed_lines"],
  ];
  for (const [kind, step, limit, extra] of STOPS) {
    it(`stands only where the loop may go on (${kind}, ${limit})`, async () => {
      const free = await setup().posted(kind, extra);
      assert.match(free, /`bot:retry`/u);

      for (const atCeiling of [false, true]) {
        const s = setup();
        s.stopAt(step, limit, atCeiling);
        const body = await s.posted(kind, extra);
        assert.doesNotMatch(body, /bot:retry/u);
        assert.ok(body.includes(`limits.${limit}`), body);
        assert.equal(/bot:extend/u.test(body), !atCeiling, body);
        assert.ok(body.split("\n").includes(`- ${REPAIR}`));
        const kept = await s.harness.effects.get(s.threadKey, "notice.terminal", s.pr.headSha);
        assert.equal(kept?.detail?.["retryLimit"], `limit-${limit.replace(/[._]/gu, "-")}`);
        assert.equal(kept?.detail?.["retryAtCeiling"], atCeiling ? true : undefined);
        assert.ok(s.asked.every(({ planning, onlyAsking }) => planning && onlyAsking));
      }
    });
  }

  it("in shadow mode the count is read where a repeated fix goes on: at the last commit it kept", async () => {
    const s = setup();
    s.harness.mode = "shadow";
    const [first, second] = ["1".repeat(40), "2".repeat(40)];
    for (const [head, commit] of [
      [s.pr.headSha, first],
      [first, second],
    ] as const) {
      const row = { commit, [SHADOW_FLAG]: true };
      await s.harness.effects.reserve(s.threadKey, FIX_SHADOWED_EFFECT, head, head);
      await s.harness.effects.confirm(s.threadKey, FIX_SHADOWED_EFFECT, head, row);
    }
    s.stopAt("fix", "fix.max_rounds_per_head");
    await s.posted("fix-failed");
    const fix = s.asked.find(({ step }) => step === "fix");
    assert.deepEqual([fix?.headSha, fix?.unpushedSha], [s.pr.headSha, second]);
    const kept = await s.harness.shadowDecisions.read(s.threadKey, s.pr.headSha);
    assert.doesNotMatch(JSON.stringify(kept?.notice), /bot:retry/u);
  });

  it("a governor that cannot answer never keeps a notice from being posted", async () => {
    const s = setup();
    s.harness.governor = () => Promise.reject(new TransientError("no opt-in is recorded"));
    assert.match(await s.posted("fix-failed"), /`bot:retry`/u);
    const [event] = s.harness.log.events.filter(({ name }) => name === "notice.limits-unread");
    assert.equal(event?.fields?.["error"], "TransientError");
  });

  it("nobody asks about a notice that recommends no retry", async () => {
    const s = setup();
    s.stopAt("fix", "fix.max_rounds_per_head");
    await s.posted("limit-reached");
    assert.deepEqual(s.asked, []);
  });

  it("only the sentence about the retry goes, and a budget is told in the right order", () => {
    const hold = "The merge is held on line 3. Remove it there. Then comment `bot:retry`.";
    assert.deepEqual(withoutRetry([hold, "Ask."], "bot:retry", "Extend."), [
      "The merge is held on line 3. Remove it there.",
      "Ask.",
      "Extend.",
    ]);
    const [budget] = usualActions("budget-exhausted", "bot:retry");
    assert.match(budget ?? "", /^Once the budget allows it, comment `bot:retry`/u);
  });
});
