/**
 * The half of the fix step that happens inside the checkout after the agent
 * answered: the host commits, checks, and pushes or refuses.
 */
import type { OutcomeWithFollowUps } from "../../core/followUps.js";
import type { HandlerContext } from "../../core/types.js";
import { TransientError } from "../../core/types.js";
import type { PullRequest } from "../../forge/types.js";
import { writeModeOf } from "../../forge/writeGuard.js";
import { fixRejectedNotice } from "../notices.js";
import { dispositionCoverage } from "../protocol/coverage.js";
import type { CheckedFixResult } from "../protocol/parse.js";
import { decideRetry } from "../stepBudget.js";
import type { ParsedResult } from "../types.js";
import { judgeClaims } from "./fixAfter.js";
import type { JudgedClaim } from "./fixAfter.js";
import { ownership } from "./common.js";
import type { Scope } from "./common.js";
import type { FixCheckout, FixSettings } from "./fixPorts.js";
import type { AgentStepDeps, AgentStepSettings } from "./ports.js";
import { readConsentOrRetry } from "./post.js";
import { FIX_RUN_STEP } from "./review.js";
import type { StoredFinding } from "./reviewPrompt.js";
import { nextStageKind, stopNotice, stopWith, withoutConsent } from "./shared.js";
import { stepJob } from "./stages.js";

/** The step name under which unusable fix results are counted per head. */
export const FIX_STEP = "fix";

/** What a pushed fix leaves for the outward writes that follow the checkout. */
export interface Pushed {
  /** The head the round ended at: the pushed head, the local head of a dry run, or the unchanged head. */
  readonly newHead: string;
  readonly result: CheckedFixResult;
  readonly judged: readonly JudgedClaim[];
  /**
   * `pushed`: commits left the host. `shadow`: a dry run passed every check
   * and nothing left. `answered`: the fixer changed nothing and answered
   * every finding by declining or deferring it, which is a finished round.
   */
  readonly mode: "pushed" | "shadow" | "answered";
}

/** What the fix handler knows about the job it runs for. */
export interface FixScene {
  readonly ctx: HandlerContext;
  readonly scope: Scope;
  readonly threadKey: string;
  readonly settings: AgentStepSettings;
  readonly fix: FixSettings;
  readonly pull: PullRequest;
  readonly findings: readonly StoredFinding[];
  readonly specLines: readonly string[];
}

/**
 * Everything between the agent's answer and the push, inside the checkout.
 *
 * Invariants:
 * - No usable result block means the step did not happen: nothing is
 *   committed by the host and nothing is pushed.
 * - Consent, ownership and the head are read again before the push. Without
 *   consent, under another ownership epoch or on a moved head, nothing
 *   leaves the host.
 * - Before every push the diff that would leave is scanned for secrets, and
 *   the host's diff policy runs inside `push`. A hit refuses the push.
 * - A push is sent only when the repository's write mode is `live`. In
 *   shadow mode the same checks run as a dry run, `effect.would` is logged
 *   and the step goes on against the local head, so what follows a push is
 *   exercised as held-back effects too.
 * - A fix round is counted after the push, or when the fixer validly
 *   answered every finding without a change. A run that pushed nothing else
 *   is not a round.
 * - Every push outcome is answered; none is treated as success by default.
 *
 * `keep.work` says whether the work in the tree should be preserved when
 * the checkout is given back.
 */
export async function finishInCheckout(
  deps: AgentStepDeps,
  scene: FixScene,
  checkout: FixCheckout,
  parsed: ParsedResult<CheckedFixResult>,
  keep: { work: boolean },
): Promise<OutcomeWithFollowUps | Pushed> {
  const { ctx, scope, threadKey, settings, fix, pull } = scene;
  const { host, pr } = scope;
  const headSha = pull.headSha;
  const at = { threadKey, head: headSha };
  const context = { ...at, retryTag: settings.retryTag };
  const usable = parsed.ok && parsed.value.startHead === headSha;
  if (!parsed.ok || !usable) {
    const key = { threadKey, headSha, step: FIX_STEP };
    const reason = parsed.ok ? "wrong-start-head" : "no-result";
    ctx.log.event("fix.unusable", { reason, head: headSha });
    const spent = await deps.steps.spend(key);
    if (decideRetry(key, spent, settings.maxAutoRetries).kind === "retry") {
      return {
        kind: "done",
        reason: "fix-unusable-retry",
        summary: "the fixer handed back no usable result; it runs once more",
        followUps: [stepJob("run.fixer", threadKey, headSha)],
      };
    }
    const notice = stopNotice("fix-failed", at, {
      reason,
      what: "The fixer produced no usable result.",
      why: "The fixer's answers for this commit held no valid result block, so nothing was pushed.",
    });
    return stopWith(notice, "the fixer produced no usable result within its retries");
  }
  const result = parsed.value;
  const judge = (): Promise<JudgedClaim[]> => judgeClaims(checkout, result, scene.specLines, fix);
  // An agent may be unable to commit in its sandbox: the host commits what it left in the tree.
  await checkout.commitLeftovers();

  const consent = await readConsentOrRetry(deps.kit, pr);
  if (!consent.granted) return withoutConsent(consent);
  // A push is a write: it is sent only under the ownership epoch the job started with.
  const grant = await ownership(deps.kit, scope.repo);
  if (!grant.allowed || grant.epoch !== scope.epoch) {
    return {
      kind: "ignored",
      reason: "not-owned",
      summary: "the repository is no longer this installation's; nothing was pushed",
    };
  }
  const fresh = await host.prs.get(pr);
  const replan = (head: string | null): OutcomeWithFollowUps => ({
    kind: "superseded",
    reason: "head-moved",
    summary: "the head moved during the fix; nothing was pushed",
    followUps:
      head === null ? [] : [stepJob(nextStageKind("fix", settings.stages), threadKey, head)],
  });
  if (fresh.state !== "open") return replan(null);
  if (fresh.headSha !== headSha) return replan(fresh.headSha);

  const secrets = fix.scanPush(await checkout.pendingDiff());
  if (!secrets.push) {
    keep.work = false; // The commits hold a secret: they are discarded, not stored.
    ctx.log.event("fix.push.refused", { reason: secrets.reason, head: headSha });
    const notice = stopNotice(
      "fix-rejected",
      at,
      { reason: secrets.reason, what: secrets.what, why: secrets.why },
      secrets.actions,
    );
    return stopWith(notice, "the secret scan refused the push");
  }

  // A push is not a code-host call, so the write guard cannot hold it back: ask it first.
  const live = writeModeOf(host, pr.repo) === "live";
  const push = await checkout.push(live ? "send" : "dry-run");
  ctx.log.event("fix.push", { outcome: push.kind, head: headSha });
  switch (push.kind) {
    case "would-push": {
      keep.work = false;
      if (live) throw new Error("a push that was asked to send reported a dry run");
      ctx.log.event("effect.would", {
        op: "git.push",
        repo: pr.repo.slug,
        target: threadKey,
        detail: { startHead: headSha, files: push.files },
      });
      // Shadow goes on against the local head, so the claim checks, replies and resolves are exercised too.
      return { newHead: push.head, result, judged: await judge(), mode: "shadow" };
    }
    case "pushed": {
      keep.work = false;
      if (!live) throw new Error("a dry-run push reported that it sent commits");
      // Counted only now: a run that pushed nothing is not a fix round.
      await deps.steps.spend({ threadKey, headSha, step: FIX_RUN_STEP });
      return { newHead: push.head, result, judged: await judge(), mode: "pushed" };
    }
    case "nothing-to-push": {
      keep.work = false;
      const answered =
        result.dispositions.length > 0 &&
        result.dispositions.every((item) => item.kind !== "fixed") &&
        dispositionCoverage(scene.findings, result).complete;
      if (answered) {
        // Every finding was declined or deferred: a finished round, not a failure.
        await deps.steps.spend({ threadKey, headSha, step: FIX_RUN_STEP });
        return { newHead: headSha, result, judged: await judge(), mode: "answered" };
      }
      const notice = stopNotice("fix-failed", at, {
        reason: "no-change",
        what: "The fixer changed nothing.",
        why: "The fixer's run ended without a commit and without answering every finding, so the findings of this commit are still open.",
      });
      return stopWith(notice, "the fixer made no change");
    }
    case "refused": {
      const rules = [...new Set(push.violations.map((violation) => violation.rule))];
      keep.work = !rules.includes("secret-literal");
      const cleanRules = rules.map((rule) => rule.replace(/[^a-z-]/gu, "")).join(", ");
      const notice = fixRejectedNotice(
        context,
        "push-refused",
        `The host's push policy refused the change (${cleanRules}).`,
      );
      return stopWith(notice, "the push policy refused the change");
    }
    case "head-moved":
      return replan(push.remoteHead);
    case "unknown":
      // Whether the commits arrived is not known: the retry reads the head first and never guesses.
      throw new TransientError("the outcome of the push is unknown");
    case "tampered": {
      keep.work = false; // Nothing in an untrusted git directory is read again.
      const notice = fixRejectedNotice(
        context,
        "workspace-tampered",
        "The host's git directory changed during the run, so nothing in it was used or pushed.",
      );
      return stopWith(notice, "the workspace was tampered with; nothing was pushed");
    }
  }
}
