/**
 * The fix handler (`run.fixer`): a thin shell around the pure fix decisions.
 * An agent with the write profile commits locally; the host commits what was
 * left in the tree, scans and checks the diff, pushes with a head guard,
 * verifies the fixer's claims and only then answers and resolves threads.
 */
import type { OutcomeWithFollowUps } from "../../core/followUps.js";
import { writeModeOf } from "../../forge/writeGuard.js";
import { aiSkippedEvent } from "../aiSkip.js";
import { buildNotice, fixRejectedNotice } from "../notices.js";
import { failureLogText } from "../checks/failureText.js";
import { dispositionCoverage } from "../protocol/coverage.js";
import { parseResult } from "../protocol/parse.js";
import type { CheckedFixResult } from "../protocol/parse.js";
import type { ClaimJudgement, ParsedResult } from "../types.js";
import { openTicket, runTurn } from "./agentTurn.js";
import type { Ticket, TurnInput } from "./agentTurn.js";
import { LOG_NOT_AVAILABLE, readCheckLogs } from "./checkLogs.js";
import { answerThreads, postFixSummary, renderFixSummary } from "./fixAfter.js";
import { readPr, TERMINAL_NOTICE_EFFECT } from "./common.js";
import type { HandlerDeps } from "./deps.js";
import { isDone, markDone, SHADOW_FLAG } from "./effect.js";
import { answerFixCommand } from "./fixAnswer.js";
import type { FixCheckout } from "./fixPorts.js";
import { checkOutputRoom, renderFixPrompt } from "./fixPrompt.js";
import { fixTrust, readableThreads } from "./fixThreads.js";
import type { FailedCheck, FixPromptInput } from "./fixPrompt.js";
import { finishLostRound } from "./fixRecovery.js";
import { answerable, finishInCheckout, FIX_STEP } from "./fixPush.js";
import type { ChecksFailed, FixScene, Pushed } from "./fixPush.js";
import { logIgnoredSpec } from "./ignoredSpec.js";
import { agentStepDeps } from "./ports.js";
import type { StepHandler } from "./ports.js";
import { readConsentOrRetry } from "./post.js";
import { ROUND_STEPS } from "../limits/roundSteps.js";
import { EXTERNAL_DECLINED_EFFECT, readFixWork } from "./fixWork.js";
import { DECLINE_SOURCE, newestReviewAt } from "./reviewAtHead.js";
import { repairPrompt } from "./reviewPrompt.js";
import {
  enterStep,
  governRound,
  heldStop,
  internalAt,
  nextStageKind,
  ownershipLost,
  refusalStop,
  stopNotice,
  stopWith,
  withoutConsent,
} from "./shared.js";
import { stepJob } from "./stages.js";

/** The reason a shadow round ends with, in the outcome and in its terminal record. */
const SHADOWED = "fix-shadowed";
/**
 * What the fixer claimed about each finding of a head, keyed by the head it
 * was given: `{ claims: [{ fingerprint, claimed, judged }] }`, host-computed
 * values only. The loop governor reads it to see a finding return after a
 * claimed fix. The first finished round of a head is the one recorded.
 */
export const FIX_CLAIMS_EFFECT = "fix-claims";
/** The record that a fix job from the gate found nothing to do at a head, keyed by that head. */
const NO_WORK_EFFECT = "fix-no-work";
/** The record that shadow mode finished the fix round of a head, keyed by that head. */
export const FIX_SHADOWED_EFFECT = "fix-shadowed";

/**
 * Builds the handler for `run.fixer`.
 *
 * Invariants (each has a test):
 * - Consent is read fresh first, again before the push and again before the
 *   replies; absent or unreadable consent means no push and no post.
 * - The findings are every open blocking finding recorded for the current
 *   head, from the internal review and the external reviewers
 *   (`readFixWork`). None, or only size findings: no model call. A size
 *   finding is never handed to the fixer.
 * - A failing required check is work too, when no review finding is open. Its
 *   log is redacted and quoted as data; without a log the prompt says so.
 * - Without a fixer, open blocking findings end in one notice to a person;
 *   advisory ones move on.
 * - A gate that keeps sending a head the fixer finds nothing at is stopped
 *   with one notice, never answered for ever.
 * - A person whose command finds nothing to fix gets one answer, per comment.
 * - Hail never pushes to a fork, and the round governor is asked before
 *   every round.
 * - A pull request on hold is not worked on: the holds are read before the
 *   round and again before the push.
 * - The agent never pushes. The host commits leftovers, scans the diff for
 *   secrets, applies its push policy and pushes with a head guard.
 * - Review text reaches the fixer only from an account that may use the fix
 *   command, or as a configured external reviewer's finding. A thread with
 *   text withheld is never resolved by the host.
 * - Threads are answered by the host and resolved only on verified claims.
 * - A head whose blocking findings were all declined on a trusted
 *   instruction is recorded as passed (source `decline`), and is not handed
 *   to a model again. A deferred finding stays open and is a human's to decide.
 * - A declined external finding is recorded as declined, not as that
 *   reviewer's approval. The external stage looks once more; when the
 *   reviewer still asks for changes the loop ends in one notice.
 * - The handler keeps no loop count of its own: a run that gave a final
 *   answer is spent once in the step ledger (`ROUND_STEPS.fix`), which the
 *   governor reads, whatever became of the answer. A run without one spends
 *   only the retry brake (`FIX_STEP`).
 * - A repository that changes hands during the job stops it before the next
 *   write, and the job comes back later (paused), without a verdict or a notice.
 * - When a configured check fails on the fixer's commits, nothing is pushed
 *   and the fixer corrects them in the same checkout. That is a round like
 *   any other: it is counted, and the governor is asked before it.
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

    const short = headSha.slice(0, 12);
    /** Ends a job with no work in it. A person who asked for the fix gets one answer. */
    const idle = async (
      sentence: string,
      outcome: OutcomeWithFollowUps,
    ): Promise<OutcomeWithFollowUps> => {
      const answer = await answerFixCommand(kit, ctx, scope, at, sentence);
      if (answer === "not-owned") throw ownershipLost();
      if (answer !== "no-consent") return outcome;
      return { kind: "ignored", reason: answer, summary: "consent is absent; nothing was queued" };
    };

    // A round that pushed this head and died before it posted its answer is finished first.
    await finishLostRound(deps, {
      ...{ ctx, scope, threadKey, head: headSha, settings },
      specLines: async () => (await deps.instructionsFor(pull)).specLines,
    });
    const history = await deps.verdicts.history(threadKey);
    const recorded = internalAt(history, headSha).at(-1);
    if (recorded === undefined && settings.stages.internal !== "off") {
      // Nothing was found at this head yet: the thread goes to its first enabled stage.
      skipped("no-verdict-at-head");
      return idle(`Commit ${short} has no review yet, so nothing is open to fix.`, {
        kind: "ignored",
        reason: "no-verdict-at-head",
        summary: "this head has no review to answer",
        followUps: [stepJob(nextStageKind("fix", settings.stages), threadKey, headSha)],
      });
    }
    const shadow = writeModeOf(host, scope.repo) === "shadow";
    const onward = stepJob(nextStageKind("internal", settings.stages), threadKey, headSha);
    const terminal = { threadKey, kind: TERMINAL_NOTICE_EFFECT, key: headSha, head: headSha };
    if (shadow) {
      // Both records: a trusted retry clears the terminal one, and then the head may run again.
      const ran = await isDone(kit, scope, { ...terminal, kind: FIX_SHADOWED_EFFECT });
      if (ran && (await isDone(kit, scope, terminal))) {
        skipped("already-shadowed");
        return {
          kind: "ignored",
          reason: "already-shadowed",
          summary: "shadow mode already ran the fix of this head",
        };
      }
    }
    const declinedRow = (id: string) => ({
      ...{ threadKey, kind: EXTERNAL_DECLINED_EFFECT, head: headSha },
      key: `${headSha}:${id}`,
    });
    const work = await readFixWork({
      ...{ scope, pull, history, shadow },
      stages: settings.stages,
      fixSeverities: settings.fixSeverities,
      answeredBefore: await isDone(kit, scope, { ...terminal, kind: FIX_CLAIMS_EFFECT }),
      declinedAt: (id) => isDone(kit, scope, declinedRow(id)),
      failingChecks: fix === null ? null : () => fix.failingChecks(pull),
    });
    const { findings } = work;
    if (findings.length === 0 && work.declined + work.unreadable > 0) {
      const unreadable = work.unreadable > 0;
      const reason = unreadable ? "external-unreadable" : "external-declined";
      skipped(reason);
      const notice = stopNotice(
        "gate-blocked",
        at,
        {
          reason,
          what: "An external reviewer asks for changes the fixer cannot settle.",
          why: unreadable
            ? `${String(work.unreadable)} external finding(s) have no text the host can read.`
            : `${String(work.declined)} external finding(s) were declined on a maintainer instruction, and the reviewer still raises them at this commit.`,
        },
        ["Resolve the external reviewer's findings yourself, or ask it to look again."],
      );
      return stopWith(notice, "external findings stay open; nothing was run");
    }
    if (work.declinedChecks > 0 && findings.length === 0) {
      skipped("check-declined");
      const notice = stopNotice(
        "gate-blocked",
        at,
        {
          reason: "check-declined",
          what: "A required check fails and the fixer was told to leave it.",
          why: `${String(work.declinedChecks)} failing check(s) were declined on a maintainer instruction and still fail at this commit.`,
        },
        ["Repair the check yourself, or run it again."],
      );
      return stopWith(notice, "a declined check still fails; nothing was run");
    }
    const newest = newestReviewAt(history, headSha, shadow);
    if (findings.length === 0) {
      const answered = settings.stages.internal !== "off" && newest?.source === DECLINE_SOURCE;
      // Without a fixer the checks were not read, so this is not "nothing is open".
      const reason = answered ? "already-answered" : fix === null ? "no-fixer" : "nothing-to-fix";
      skipped(reason);
      if (typeof job.payload["reason"] === "string") {
        // The gate sent this job. Once per head it may have changed its mind meanwhile; twice is a circle.
        const sent = { ...terminal, kind: NO_WORK_EFFECT };
        if (await isDone(kit, scope, sent)) {
          const notice = stopNotice("gate-blocked", at, {
            reason: "nothing-to-fix",
            what: "The merge gate asks for a fix, and the fixer finds nothing to work on.",
            why: "This happened twice at this commit, so asking again would not help.",
          });
          return stopWith(notice, "the gate and the fixer disagree; a person decides");
        }
        await markDone(kit, scope, sent);
      }
      const nothing =
        fix === null
          ? `This repository has no fixer, so nothing was run for commit ${short}. A person makes the change.`
          : `Nothing is open at commit ${short} that the fixer could work on.`;
      return idle(nothing, {
        kind: "ignored",
        reason,
        summary: answered
          ? "every blocking finding of this head was declined on a trusted instruction"
          : fix === null
            ? "this repository has no fixer, and no review finding is open"
            : "no fixable finding is open at this head",
        // Only an open size finding ends the thread here: its reviewer already told a human.
        followUps: work.internalBlockingIds.length === 0 ? [onward] : [],
      });
    }
    if (fix === null) {
      skipped("no-fixer");
      if (work.blockingIds.length === 0) {
        const summary = "advisory findings, and this repository has no fixer";
        return { kind: "ignored", reason: "no-fixer", summary, followUps: [onward] };
      }
      const notice = buildNotice({
        kind: "gate-blocked",
        ...at,
        reason: "no-fixer",
        what: "The findings at this commit are waiting for a person.",
        why: `${String(work.blockingIds.length)} blocking finding(s) are open, and this repository has no fixer.`,
        actions: ["Answer the findings and push a new commit."],
      });
      return stopWith(notice, "this repository has no fixer; a person answers the findings");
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

    const held = await heldStop(kit, scope, at, log, "start", pull);
    if (held !== null) {
      skipped("hold");
      return held;
    }
    const files = await host.prs.files(pr);
    const diff = await host.prs.diff(pr);
    const fixRuns = await deps.steps.byHead(threadKey, ROUND_STEPS.fix);
    const governed = await governRound(deps, { threadKey, headSha, step: "fix" }, log);
    if (governed.stopped !== null) {
      skipped("loop-governor");
      return governed.stopped;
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
    logIgnoredSpec(log, instructions, headSha);
    const threads = await readableThreads(
      (await host.threads.list(pr)).filter((thread) => !thread.resolved),
      kit.self(scope.repo.forgeId).accountIds,
      fixTrust(kit, scope),
    );
    const readable = threads.filter((thread) => thread.body !== null);
    const withheld = threads.filter(
      (thread) => thread.body === null || thread.withheldReplies > 0,
    ).length;
    if (withheld > 0) log.event("fix.text-withheld", { head: headSha, threads: withheld });
    const { checkLog } = fix;
    const checkOutput = await readCheckLogs({
      ...{ host, repo: pr.repo, clock, log, checks: work.checks, settings: checkLog },
      signal: ctx.signal,
      maxBytes: Math.min(checkLog.maxBytes, checkOutputRoom(fix.fix.maxDataChars)),
    });
    const promptInput: FixPromptInput = {
      checkOutput,
      pull,
      headSha,
      files,
      diff,
      findings,
      threads,
      instructions,
      settings: fix.fix,
      nonce,
      lineAllowance: governed.lineAllowance,
    };
    const turn: TurnInput = {
      jobId: job.id,
      threadKey,
      repo: pr.repo.slug,
      role: fix.fix.assignment.role,
      profile: "workspace-write",
      settings: fix.fix,
      round: Object.values(fixRuns).reduce((sum, runs) => sum + runs, 1),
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
        onActivity: () => {
          ctx.activity();
        },
      });
    } catch (error) {
      await deps.budget.release(ticket.reservationId);
      await deps.runs.finish(ticket.runId, { state: "exited", exitCode: null, failure: "launch" });
      throw error;
    }

    const scene: FixScene = {
      ...{ ctx, scope, threadKey, settings, fix, pull, findings },
      specLines: instructions.specLines,
      internalIds: work.internalIds,
      threadIds: readable.map((thread) => thread.id),
      lineAllowance: governed.lineAllowance,
    };
    const keep = { work: true };
    let ended: OutcomeWithFollowUps | Pushed;
    try {
      await ctx.heartbeat();
      const base = {
        nonce,
        cwd: checkout.cwd,
        scratchDir: checkout.scratchDir,
        headSha,
        signal: ctx.signal,
        onActivity: () => ctx.activity(),
      };
      const authors: string[] = [];
      /** The check's output goes to a model: redacted and cut like the log of a code host's check. */
      const shownCheck = ({ name, output }: FailedCheck): FailedCheck => {
        const maxBytes = Math.min(checkLog.maxBytes, checkOutputRoom(fix.fix.maxDataChars));
        const text = failureLogText(output, {
          ...{ check: name, maxBytes, locate: checkLog.locateSecrets },
        });
        return { name, output: text ?? LOG_NOT_AVAILABLE };
      };
      /** One round: the agent's turn, a repair of an unreadable answer, and the host's half. */
      const round = async (
        turn: TurnInput,
        failedCheck?: FailedCheck,
        ticket?: Ticket,
      ): Promise<OutcomeWithFollowUps | Pushed | ChecksFailed> => {
        const prompt = renderFixPrompt({
          ...promptInput,
          ...(failedCheck === undefined ? {} : { failedCheck: shownCheck(failedCheck) }),
        });
        const run = { ...base, prompt: prompt.text };
        const first = await runTurn(deps, turn, run, ticket);
        if (first.kind !== "ran") return refusalStop(first, at);
        const unfinished: ParsedResult<CheckedFixResult> = {
          ok: false,
          why: "missing",
          detail: "the run did not reach a final answer",
        };
        let answer = first.result;
        authors.push(...first.started);
        let parsed = answer.ok ? parseResult("fix", answer.finalMessage, { nonce }) : unfinished;
        if (!parsed.ok && answer.ok) {
          log.event("fix.repair", { why: parsed.why });
          const repair = await runTurn(deps, turn, {
            ...run,
            prompt: repairPrompt(parsed, nonce, answer.finalMessage),
          });
          if (repair.kind === "ran") {
            answer = repair.result;
            authors.push(...repair.started);
            parsed = answer.ok ? parseResult("fix", answer.finalMessage, { nonce }) : unfinished;
          }
        }
        if (first.result.ok) {
          // Before anything is judged: an answer that is refused later has cost its tokens all the same.
          await deps.steps.spend({ threadKey, headSha, step: ROUND_STEPS.fix });
        }
        return finishInCheckout(deps, scene, checkout, parsed, keep, authors);
      };
      let done = await round(turn, undefined, ticket);
      for (let more = 1; "failedCheck" in done; more += 1) {
        const { failedCheck } = done;
        const next = await governRound(
          deps,
          { threadKey, headSha, step: "fix" },
          log,
          `The check "${failedCheck.name}" failed on the fixer's last attempt, which was not pushed.`,
        );
        if (next.stopped !== null) {
          done = next.stopped;
          break;
        }
        await ctx.heartbeat();
        done = await round({ ...turn, round: turn.round + more, now: clock.now() }, failedCheck);
      }
      ended = done;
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
    const { newHead, result, judged, mode, kept } = ended;
    const coverage = dispositionCoverage(answerable(scene), result);
    log.event("fix.claims", {
      head: newHead,
      mode,
      verified: judged.filter((claim) => claim.judgement === "verified").length,
      refuted: judged.filter((claim) => claim.judgement === "refuted").length,
      unanswered: coverage.unanswered.length,
    });
    const claims = findings.map(({ id, fingerprint }) => {
      const claim = judged.find((item) => item.finding === id);
      const judgement: ClaimJudgement = claim?.judgement ?? "unanswered";
      return {
        fingerprint: { ...fingerprint },
        claimed: claim?.claimed ?? null,
        judged: judgement,
      };
    });
    await markDone(kit, scope, { ...terminal, kind: FIX_CLAIMS_EFFECT }, { claims });
    const again = await readConsentOrRetry(kit, pr);
    if (!again.granted) return withoutConsent(again);
    const audience = { ctx, scope, threadKey, newHead };
    const pushed = mode !== "answered";
    const resolvedThreads = await answerThreads(
      deps,
      audience,
      result,
      work.internalIds,
      judged,
      settings,
      fix,
      readable,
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
      // The round has a record of its own: another notice may already stand at this head.
      await markDone(kit, scope, { ...terminal, kind: FIX_SHADOWED_EFFECT });
      await markDone(kit, scope, terminal, { reason: SHADOWED });
      if (kept === "too-large") {
        const notice = stopNotice("fix-failed", at, {
          reason: "shadow-commit-too-large",
          what: "The fix of this shadow run is too large to keep.",
          why: "In shadow mode a fix is stored in place of a push. This one exceeds the size limit, so nothing was stored and no later step can look at it.",
        });
        return stopWith(notice, "shadow mode: the fix is too large to store");
      }
      return {
        kind: "done",
        reason: SHADOWED,
        summary: "shadow mode: the fix passed every check and nothing was pushed or posted",
      };
    }
    if (mode === "answered") {
      const accepted = judged.filter((claim) => claim.judgement === "accepted");
      const isOpen = (id: string): boolean => !accepted.some((claim) => claim.finding === id);
      for (const { finding } of accepted) {
        // The reviewer has not agreed: this says "answered", and only the external stage can say "approved".
        const external = !work.internalIds.includes(finding);
        if (external && findings.some(({ id }) => id === finding)) {
          await markDone(kit, scope, declinedRow(finding));
        }
      }
      const open = work.blockingIds.filter(isOpen).length + work.unreadable;
      const ownIds = work.internalBlockingIds;
      if (recorded !== undefined && ownIds.length > 0 && !ownIds.some(isOpen)) {
        // The gate reads this pass, so it does not send the same head back to the fixer.
        await deps.verdicts.record({
          threadKey,
          headSha,
          source: DECLINE_SOURCE,
          verdict: "pass",
          cycle: recorded.cycle,
          detail: {
            declined: accepted
              .filter((claim) => work.internalIds.includes(claim.finding))
              .map((claim) => ({ finding: claim.finding, answer: claim.answer ?? "" })),
            ...(shadow ? { [SHADOW_FLAG]: true } : {}),
          },
          specLines: [...instructions.specLines],
        });
      }
      if (open > 0) {
        const notice = stopNotice(
          "gate-blocked",
          at,
          {
            reason: "findings-open",
            what: "The fixer answered every finding without changing the code, and some stay open.",
            why: `${String(open)} blocking finding(s) were deferred or cannot be fixed by an agent; only a person can accept that.`,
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
