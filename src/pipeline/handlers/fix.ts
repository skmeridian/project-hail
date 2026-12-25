/**
 * The fix handler (`run.fixer`): a thin shell around the pure fix decisions.
 * An agent with the write profile commits locally; the host commits what was
 * left in the tree, scans and checks the diff, pushes with a head guard,
 * verifies the fixer's claims and only then answers and resolves threads.
 */
import type { OutcomeWithFollowUps } from "../../core/followUps.js";
import { writeModeOf } from "../../forge/writeGuard.js";
import { aiSkippedEvent } from "../aiSkip.js";
import { fixRejectedNotice } from "../notices.js";
import { dispositionCoverage } from "../protocol/coverage.js";
import { parseResult } from "../protocol/parse.js";
import type { CheckedFixResult } from "../protocol/parse.js";
import type { ParsedResult } from "../types.js";
import { openTicket, runTurn } from "./agentTurn.js";
import type { TurnInput } from "./agentTurn.js";
import { answerThreads, postFixSummary, renderFixSummary } from "./fixAfter.js";
import { readPr, TERMINAL_NOTICE_EFFECT } from "./common.js";
import type { HandlerDeps } from "./deps.js";
import { markDone, SHADOW_FLAG } from "./effect.js";
import type { FixCheckout } from "./fixPorts.js";
import { renderFixPrompt } from "./fixPrompt.js";
import { answerable, finishInCheckout, FIX_STEP } from "./fixPush.js";
import type { FixScene, Pushed } from "./fixPush.js";
import { agentStepDeps } from "./ports.js";
import type { StepHandler } from "./ports.js";
import { readConsentOrRetry } from "./post.js";
import { FIX_RUN_STEP } from "./review.js";
import { DECLINE_SOURCE, newestReviewAt } from "./reviewAtHead.js";
import { repairPrompt, storedFindings } from "./reviewPrompt.js";
import {
  enterStep,
  governRound,
  internalAt,
  isSizeFinding,
  nextStageKind,
  refusalStop,
  stopNotice,
  stopWith,
  withoutConsent,
} from "./shared.js";
import { stepJob } from "./stages.js";

/** The reason a shadow round ends with, in the outcome and in its terminal record. */
const SHADOWED = "fix-shadowed";

/**
 * Builds the handler for `run.fixer`.
 *
 * Invariants (each has a test):
 * - Consent is read fresh first, again before the push and again before the
 *   replies; absent or unreadable consent means no push and no post.
 * - The findings come from the internal verdict recorded for the current
 *   head. No verdict, nothing blocking, or only size findings: no model call.
 *   A size finding is never handed to the fixer.
 * - Hail never pushes to a fork, and the round governor is asked before
 *   every round.
 * - The agent never pushes. The host commits leftovers, scans the diff for
 *   secrets, applies its push policy and pushes with a head guard.
 * - Threads are answered by the host and resolved only on verified claims.
 * - A head whose blocking findings were all declined on a trusted
 *   instruction is recorded as passed (source `decline`), and is not handed
 *   to a model again. A deferred finding stays open and is a human's to decide.
 * - Shadow mode counts and records what live does. The head never moves
 *   there, so the round ends in a recorded terminal state at that head and
 *   the next event plans nothing.
 * - Work is preserved when a run ends without a push, except work the host
 *   refused for a secret or found in a tampered workspace.
 * - Every stop returns exactly one notice job.
 */
export function createFixHandler(kit: HandlerDeps): StepHandler {
  const deps = agentStepDeps(kit);
  return async (ctx): Promise<OutcomeWithFollowUps> => {
    const { job, log, clock } = ctx;
    const entry = await enterStep(deps, ctx, "fix.skipped");
    if (!("scope" in entry)) return entry;
    const { scope, threadKey, settings, consent } = entry;
    const { host, pr } = scope;
    const fix = deps.fixSettingsFor(scope.repo);
    if (fix === null) {
      log.event("fix.skipped", { reason: "repo-not-configured" });
      return { kind: "ignored", reason: "repo-not-configured", summary: "no fixer is configured" };
    }
    const pull = await readPr(scope);
    if (pull?.state !== "open") {
      return { kind: "ignored", reason: "pr-not-open", summary: "the pull request is not open" };
    }
    const headSha = pull.headSha;
    const at = { threadKey, head: headSha };
    const skipped = (reason: string): void => {
      const event = aiSkippedEvent(FIX_STEP, threadKey, { run: false, reason });
      if (event !== null) log.event(event.name, event.fields);
    };

    const history = await deps.verdicts.history(threadKey);
    const recorded = internalAt(history, headSha).at(-1);
    if (recorded === undefined) {
      // Nothing was found at this head yet: the thread goes to its first enabled stage.
      skipped("no-verdict-at-head");
      return {
        kind: "ignored",
        reason: "no-verdict-at-head",
        summary: "this head has no review to answer",
        followUps: [stepJob(nextStageKind("fix", settings.stages), threadKey, headSha)],
      };
    }
    const shadow = writeModeOf(host, scope.repo) === "shadow";
    const onward = stepJob(nextStageKind("internal", settings.stages), threadKey, headSha);
    if (newestReviewAt(history, headSha, shadow)?.source === DECLINE_SOURCE) {
      skipped("already-answered");
      return {
        kind: "ignored",
        reason: "already-answered",
        summary: "every blocking finding of this head was declined on a trusted instruction",
        followUps: [onward],
      };
    }
    const terminal = { threadKey, kind: TERMINAL_NOTICE_EFFECT, key: headSha, head: headSha };
    if (shadow) {
      const ended = await kit.effects.get(threadKey, terminal.kind, terminal.key);
      if (ended?.state === "confirmed" && ended.detail?.["reason"] === SHADOWED) {
        skipped("already-shadowed");
        return {
          kind: "ignored",
          reason: "already-shadowed",
          summary: "shadow mode already ran the fix of this head",
        };
      }
    }
    const blocking =
      recorded.verdict === "changes"
        ? storedFindings(recorded).filter((finding) => finding.severity !== "MINOR")
        : [];
    const findings = blocking.filter((finding) => !isSizeFinding(finding));
    if (findings.length === 0) {
      skipped("nothing-to-fix");
      return {
        kind: "ignored",
        reason: "nothing-to-fix",
        summary: "no fixable finding is open at this head",
        followUps: recorded.verdict === "pass" ? [onward] : [],
      };
    }
    if (pull.headIsFork) {
      skipped("fork-head");
      return stopWith(
        fixRejectedNotice(
          { ...at, retryTag: settings.retryTag },
          "fork-head",
          "The head of this pull request is in a fork, and the host never pushes to a fork.",
        ),
        "the head lives in a fork; nothing was run",
      );
    }

    const files = await host.prs.files(pr);
    const diff = await host.prs.diff(pr);
    const fixRuns = await deps.steps.byHead(threadKey, FIX_RUN_STEP);
    const governed = await governRound(deps, { threadKey, head: headSha, step: "fix" }, log);
    if (governed !== null) {
      skipped("loop-governor");
      return governed;
    }
    if ((await deps.steps.read({ threadKey, headSha, step: FIX_STEP })) > settings.maxAutoRetries) {
      skipped("retry-brake");
      const notice = stopNotice("fix-failed", at, {
        reason: "no-result",
        what: "The fixer produced no usable result.",
        why: "Earlier fix runs for this commit handed back no usable result.",
      });
      return stopWith(notice, "the fix retry brake is spent");
    }

    const nonce = deps.newNonce();
    const instructions = await deps.instructionsFor(pull);
    const threads = (await host.threads.list(pr)).filter((thread) => !thread.resolved);
    const prompt = renderFixPrompt({
      pull,
      headSha,
      files,
      diff,
      findings,
      threads,
      instructions,
      settings: fix.fix,
      nonce,
    });
    const turn: TurnInput = {
      jobId: job.id,
      threadKey,
      repo: pr.repo.slug,
      role: fix.fix.assignment.role,
      profile: "workspace-write",
      settings: fix.fix,
      round: Object.keys(fixRuns).length + 1,
      repoConfigTrusted: consent.authorTrusted,
      now: clock.now(),
      log,
    };
    const ticket = await openTicket(deps, turn);
    if ("kind" in ticket) {
      skipped(ticket.kind === "halt" ? "no-usable-runner" : "budget-exhausted");
      return refusalStop(ticket, at);
    }
    let checkout: FixCheckout;
    try {
      checkout = await deps.fixCheckouts.acquire({
        pull,
        headSha,
        threadKey,
        jobId: job.id,
        profile: "workspace-write",
        signal: ctx.signal,
      });
    } catch (error) {
      await deps.budget.release(ticket.reservationId);
      await deps.runs.finish(ticket.runId, { state: "exited", exitCode: null, failure: "launch" });
      throw error;
    }

    const scene: FixScene = {
      ...{ ctx, scope, threadKey, settings, fix, pull, findings },
      specLines: instructions.specLines,
      threadIds: threads.map((thread) => thread.id),
    };
    const keep = { work: true };
    let ended: OutcomeWithFollowUps | Pushed;
    try {
      await ctx.heartbeat();
      const run = {
        prompt: prompt.text,
        nonce,
        cwd: checkout.cwd,
        scratchDir: checkout.scratchDir,
        headSha,
        signal: ctx.signal,
        onActivity: () => ctx.activity(),
      };
      const first = await runTurn(deps, turn, run, ticket);
      if (first.kind !== "ran") return refusalStop(first, at);
      const unfinished: ParsedResult<CheckedFixResult> = {
        ok: false,
        why: "missing",
        detail: "the run did not reach a final answer",
      };
      let answer = first.result;
      let parsed = answer.ok ? parseResult("fix", answer.finalMessage, { nonce }) : unfinished;
      if (!parsed.ok && answer.ok) {
        log.event("fix.repair", { why: parsed.why });
        const repair = await runTurn(deps, turn, {
          ...run,
          prompt: repairPrompt(parsed, nonce, answer.finalMessage),
        });
        if (repair.kind === "ran") {
          answer = repair.result;
          parsed = answer.ok ? parseResult("fix", answer.finalMessage, { nonce }) : unfinished;
        }
      }
      ended = await finishInCheckout(deps, scene, checkout, parsed, keep);
    } finally {
      if (keep.work) {
        try {
          const saved = await checkout.preserve("no-push");
          if (saved.kind !== "nothing-to-save") {
            log.event("fix.work-preserved", { outcome: saved.kind, head: headSha });
          }
        } catch {
          log.event("fix.preserve-failed", { head: headSha });
        }
      }
      await checkout.release();
    }
    if (!("newHead" in ended)) return ended;

    // The round ended. What follows is outward text: consent is read once more.
    const { newHead, result, judged, mode } = ended;
    const coverage = dispositionCoverage(answerable(scene), result);
    log.event("fix.claims", {
      head: newHead,
      mode,
      verified: judged.filter((claim) => claim.judgement === "verified").length,
      refuted: judged.filter((claim) => claim.judgement === "refuted").length,
      unanswered: coverage.unanswered.length,
    });
    // The run handed back a result: a round, counted by compare-and-set and the same way in shadow.
    const thread = await kit.threads.get(threadKey);
    if (thread !== null) await kit.threads.beginCycle(threadKey, thread.cycle);
    const again = await readConsentOrRetry(kit, pr);
    if (!again.granted) return withoutConsent(again);
    const audience = { ctx, scope, threadKey, newHead };
    const pushed = mode !== "answered";
    const resolvedThreads = await answerThreads(
      deps,
      audience,
      result,
      findings.map((finding) => finding.id),
      judged,
      settings,
      fix,
    );
    await postFixSummary(
      deps,
      audience,
      renderFixSummary(newHead, result.summary, judged, coverage.unanswered, settings, pushed),
      pushed,
    );
    const tally = `${String(resolvedThreads)} thread(s) resolved`;
    if (mode === "shadow") {
      // The remote head never moved: nothing is queued at a head that does not exist there, and the
      // thread ends here in a recorded state, so the next event does not run the same round again.
      await markDone(kit, scope, terminal, { reason: SHADOWED });
      return {
        kind: "done",
        reason: SHADOWED,
        summary: "shadow mode: the fix passed every check and nothing was pushed or posted",
      };
    }
    if (mode === "answered") {
      const accepted = judged.filter((claim) => claim.judgement === "accepted");
      const open = blocking.filter(({ id }) => !accepted.some((claim) => claim.finding === id));
      if (open.length === 0) {
        // The gate reads this pass, so it does not send the same head back to the fixer.
        await deps.verdicts.record({
          threadKey,
          headSha,
          source: DECLINE_SOURCE,
          verdict: "pass",
          cycle: recorded.cycle,
          detail: {
            declined: accepted.map((claim) => ({
              finding: claim.finding,
              answer: claim.answer ?? "",
            })),
            ...(shadow ? { [SHADOW_FLAG]: true } : {}),
          },
          specLines: [...instructions.specLines],
        });
      } else if (settings.stages.internal === "required") {
        const notice = stopNotice(
          "gate-blocked",
          at,
          {
            reason: "findings-open",
            what: "The fixer answered every finding without changing the code, and some stay open.",
            why: `${String(open.length)} blocking finding(s) were deferred or cannot be fixed by an agent; only a person can accept that.`,
          },
          ["Decide the open findings yourself."],
        );
        return stopWith(notice, `the round is finished and findings stay open; ${tally}`);
      }
      return {
        kind: "done",
        reason: "fix-answered",
        summary: `every finding was answered; nothing to push; ${tally}`,
        followUps: [onward],
      };
    }
    return {
      kind: "done",
      reason: "fix-pushed",
      summary: `fix pushed as ${newHead.slice(0, 12)}; ${tally}`,
      followUps: [stepJob(nextStageKind("fix", settings.stages), threadKey, newHead)],
    };
  };
}
