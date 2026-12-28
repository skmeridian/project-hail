/**
 * The fix handler (`run.fixer`): a thin shell around the pure fix decisions.
 * An agent with the write profile commits locally; the host commits what was
 * left in the tree, scans and checks the diff, pushes with a head guard,
 * verifies the fixer's claims and only then answers and resolves threads.
 */
import type { OutcomeWithFollowUps } from "../../core/followUps.js";
import type { HandlerContext } from "../../core/types.js";
import { writeModeOf } from "../../forge/writeGuard.js";
import { aiSkippedEvent } from "../aiSkip.js";
import { repoContentTrusted } from "../consent/types.js";
import { buildNotice, fixRejectedNotice, tagHint } from "../notices.js";
import type { Notice } from "../types.js";
import { advisoryRoundOpen, endAdvisoryRound } from "./advisoryFix.js";
import { openTicket } from "./agentTurn.js";
import type { TurnInput } from "./agentTurn.js";
import { readCheckLogs } from "./checkLogs.js";
import { decideFirst, decisionEngages } from "./decideFirst.js";
import {
  claimDecisionSkip,
  decisionStands,
  latestDecisionEpoch,
  namesTold,
} from "./decisionCut.js";
import {
  acceptedNoChangeFacts,
  answerThreads,
  attachNoChangeNotice,
  blocksAsNoChange,
  everyBlockingTold,
  leftOpenDetail,
  leftOpenKey,
  noChangeNoticeWhy,
  noChangeWhat,
  openAnswerFacts,
  postFixSummary,
  renderFixSummary,
  stillOpenFacts,
  storedLeftOpen,
} from "./fixAfter.js";
import type { AnswerFact, NamedRef, NoChangeFact, StoredLeftOpen } from "./fixAfter.js";
import { readPr, TERMINAL_NOTICE_EFFECT } from "./common.js";
import type { HandlerDeps } from "./deps.js";
import { describeEffect, isDone, markDone, standingRow } from "./effect.js";
import { answerFixCommand, answerIsAsked } from "./fixAnswer.js";
import { fixTrust, readableThreads } from "./fixThreads.js";
import { checkOutputRoom } from "./fixPrompt.js";
import type { FixCheckout } from "./fixPorts.js";
import type { FixPromptInput } from "./fixPrompt.js";
import { holdBackForFix } from "./clearCheck.js";
import { lookAtClearNow } from "./reviewCheck.js";
import { FIX_STEP, leaveMergeQueue } from "./fixPush.js";
import type { FixScene } from "./fixPush.js";
import { answeredAt } from "./fixClaims.js";
import { fixTurn, runFixRound } from "./fixRound.js";
import { finishLostRound } from "./fixRecovery.js";
import { leftQueueSentence, tellLeftQueue, toldLeftQueue } from "./leftQueue.js";
import type { LeftQueue } from "./leftQueue.js";
import { logIgnoredSpec } from "./ignoredSpec.js";
import { logRepoInstructions } from "./repoInstructions.js";
import { waitNotices } from "./pausedNotice.js";
import type { StoredFinding } from "./reviewPrompt.js";
import { agentStepDeps } from "./ports.js";
import type { StepHandler } from "./ports.js";
import { readConsentOrRetry } from "./post.js";
import { ROUND_STEPS } from "../limits/roundSteps.js";
import { readRequestedWork, recordRequestsAnswered } from "./fixRequests.js";
import { EXTERNAL_DECLINED_EFFECT, LEFT_OPEN_EFFECT, objectorsAt, readFixWork } from "./fixWork.js";
import { endQueueRound, queueFailingChecks } from "./queueElsewhere.js";
import type { QueueRoundBase } from "./queueElsewhereDecide.js";
import { checkoutOnNewestBase, countRepair, mayRepair } from "./queueRound.js";
import {
  CHANGES_REQUESTED,
  recordHandedOn,
  requestsThatStart,
  stillRequested,
} from "./requestStart.js";
import { diffHash, presentBase } from "./reviewedBase.js";
import type { Scene } from "./reviewPost.js";
import { unpushedCommitOf } from "./reviewSubject.js";
import {
  enterStep,
  governRound,
  heldStop,
  internalAt,
  nextStageKind,
  ownershipLost,
  refusalReason,
  refusalStop,
  stopNotice,
  stopWith,
  withoutConsent,
} from "./shared.js";
import { SHARED_BRANCH, sharedHead } from "./sharedHead.js";
import { stepJob } from "./stages.js";
import { reviewersAt } from "./turns.js";
import { runShadowFix } from "./shadowFix.js";
import { endShadowRound, resumeShadowedFix } from "./shadowLoop.js";

/** The reason a shadow round ends with, in the outcome and in its terminal record. */
const SHADOWED = "fix-shadowed";
/** The record that a fix job from the gate found nothing to do at a head, keyed by that head. */
const NO_WORK_EFFECT = "fix-no-work";
/** What a fix job leaves behind that its end has to see to. */
interface QueueWork {
  /** The head, as soon as it is known: from then on the merge queue may have been left. */
  at?: LeftQueue;
  /** A checkout that was made before the round and that the round has not taken over. */
  checkout?: FixCheckout;
  /** Where a round on the queue's own failure stood. */
  base?: QueueRoundBase;
}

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
 * - With `distinctFromReviewer: require`, no agent answers findings it raised,
 *   on failover and repair turns included; with `prefer` it does so only when
 *   no other agent can run now.
 * - A failing required check is work too, when no review finding is open. Its
 *   log is redacted and quoted as data; without a log the prompt says so.
 * - Without a fixer, open blocking findings end in one notice to a person;
 *   advisory ones move on.
 * - A gate that keeps sending a head the fixer finds nothing at is stopped
 *   with one notice, never answered for ever.
 * - A person whose command finds nothing to fix gets one answer, per comment.
 * - Hail never pushes to a fork or to a branch others work from
 *   (`sharedBranch`), and the round governor is asked before
 *   every round.
 * - A pull request on hold is not worked on: the holds are read before the
 *   round and again before the push.
 * - A queued pull request leaves the merge queue before a run is paid for,
 *   and people are told once, in the comment the round posts anyway if there
 *   is one (`tellLeftQueue`).
 * - The agent never pushes. The host commits leftovers, scans the diff for
 *   secrets, applies its push policy and pushes with a head guard.
 * - Review text reaches the fixer only from an account that may use the fix
 *   command, or as a configured external reviewer's finding. A thread with
 *   text withheld is never resolved by the host.
 * - While a trusted person's request for changes stands, every round is
 *   handed its text and open comments as findings to answer
 *   (`readRequestedWork`). They never block here: the gate holds the merge.
 * - With `fix.on_change_request` such a request starts one round by itself,
 *   once per review (`requestsThatStart`), inside the same limits. It is read
 *   again directly before the run and before the push.
 * - Threads are answered by the host and resolved only on verified claims, and
 *   never over a comment the fixer was not shown (`saysMoreThanShown`).
 * - The fixer never answers for the review: a blocking finding it declined,
 *   deferred or left unchanged stays open, no pass is recorded, and one
 *   notice asks a person to decide. An advisory finding left unchanged is
 *   named in the summary and the pull request goes on. The same findings are
 *   not handed to a model again at this head unless a person asks (`fix` or
 *   `retry`). One row for the commit stores every finding left open and the
 *   facts of the notice, so a later job posts that same notice once. Only a
 *   blocking no-change stops the pull request, and the notice also names the
 *   other blocking findings left open.
 * - When `fix.decide_first` is on, one read-only call on the fixer's agent
 *   can withhold a blocking finding. When that call will ask, carry or stop,
 *   the pull request leaves the merge queue first. It is not a fix round and
 *   not a fixer retry. An answer that cannot be read is asked once more;
 *   still unreadable, or out of time, it stops in one notice and the fixer
 *   does not run. A person's `bot:fix` or `bot:retry` skips that round,
 *   and a decision stored before the request is not used again.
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
 * - A job that names a commit of shadow mode answers the review of that
 *   commit (`runShadowFix`) and touches nothing at the pull request's head.
 * - Work is preserved when a run ends without a push, except work the host
 *   refused for a secret or found in a tampered workspace.
 * - Every stop returns exactly one notice job.
 */
export function createFixHandler(kit: HandlerDeps): StepHandler {
  const deps = agentStepDeps(kit);
  const work = async (ctx: HandlerContext, queue: QueueWork): Promise<OutcomeWithFollowUps> => {
    const { job, log, clock } = ctx;
    const entry = await enterStep(deps, ctx, "fix.skipped");
    if (!("scope" in entry)) return entry;
    const { scope, threadKey, settings, consent } = entry;
    const { host, pr } = scope;
    const pull = await readPr(scope);
    if (pull?.state !== "open") {
      return { kind: "ignored", reason: "pr-not-open", summary: "the pull request is not open" };
    }
    const scoped: Scene = { ctx, scope, threadKey, settings };
    const unpushed = unpushedCommitOf(scoped, pull);
    if (typeof unpushed === "object" && unpushed !== null) return unpushed;
    const fix = deps.fixSettingsFor(scope.repo);
    if (unpushed !== null) return runShadowFix(deps, scoped, entry, pull, unpushed, fix);
    const headSha = pull.headSha;
    const at = { threadKey, head: headSha, retryTag: scope.settings.tags.retry };
    const left: LeftQueue = { kit, ctx, scope, threadKey, head: headSha };
    queue.at = left;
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
    const present = await presentBase(scope, pull, history);
    const recorded = internalAt(history, headSha, present).at(-1);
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
      if (await isDone(kit, scope, terminal)) {
        const resumed = await resumeShadowedFix(deps, scoped, pull, headSha);
        if (resumed !== null) {
          skipped("already-shadowed");
          return resumed;
        }
      }
    }
    const declinedRow = (id: string) => ({
      ...{ threadKey, kind: EXTERNAL_DECLINED_EFFECT, head: headSha },
      key: `${headSha}:${id}`,
    });
    // By its text too: another review at this head may give the same id to another finding.
    const leftOpenRow = (finding: StoredFinding) => ({
      ...{ threadKey, kind: LEFT_OPEN_EFFECT, head: headSha },
      key: leftOpenKey(headSha, finding),
    });
    // One row for the head. Its key is the head, so it is not a per-finding row.
    const roundRow = { threadKey, kind: LEFT_OPEN_EFFECT, head: headSha, key: headSha };
    const remembered = async (): Promise<StoredLeftOpen | null> => {
      const row = await standingRow(kit, scope, roundRow);
      if (row?.state !== "confirmed") return null;
      return storedLeftOpen(row.detail);
    };
    const notLeftOpen = async (open: readonly StoredFinding[]): Promise<StoredFinding[]> => {
      const covered = new Set((await remembered())?.keys ?? []);
      const left: StoredFinding[] = [];
      for (const finding of open) {
        const row = leftOpenRow(finding);
        if (covered.has(row.key)) continue;
        // A row from before the one-row record: still left open, still not asked again.
        if (!(await isDone(kit, scope, row))) left.push(finding);
      }
      return left;
    };
    /** Every finding this round leaves open, in the one row, before the notice. */
    const rememberLeftOpen = async (
      facts: readonly NoChangeFact[],
      answers: readonly AnswerFact[],
      except: readonly string[],
      judgedKeys: readonly string[],
    ): Promise<void> => {
      const stamp = <T extends { readonly finding: string; readonly key?: string }>(
        items: readonly T[],
      ): (T & { readonly key: string })[] =>
        items.flatMap((item) => {
          if (item.key !== undefined) return [{ ...item, key: item.key }];
          const matches = work.findings.filter((one) => one.id === item.finding);
          const finding = matches.length === 1 ? matches[0] : undefined;
          return finding === undefined ? [] : [{ ...item, key: leftOpenRow(finding).key }];
        });
      const keys = work.findings
        .filter((finding) => !except.includes(finding.id))
        .map((finding) => leftOpenRow(finding).key);
      if (keys.length === 0) return;
      const standing = await standingRow(kit, scope, roundRow);
      const previous = standing?.state === "confirmed" ? storedLeftOpen(standing.detail) : null;
      const detail = leftOpenDetail(previous, keys, judgedKeys, stamp(facts), stamp(answers));
      if (standing?.state === "confirmed") {
        await describeEffect(kit, scope, roundRow, detail);
        return;
      }
      await markDone(kit, scope, roundRow, detail);
    };
    const reviewAgain = [
      "If a finding contradicts something you have decided, write the decision as a `Spec:` line",
      `in the description and comment ${tagHint(scope.settings.tags.review)}.`,
      "Hail then reviews this commit again, and that review counts.",
    ].join(" ");
    const openNotice = (count?: number): Notice =>
      stopNotice(
        "gate-blocked",
        at,
        {
          reason: "findings-open",
          what: "The fixer answered every finding without changing the code, and some stay open.",
          why: `${count === undefined ? "Some" : String(count)} blocking finding(s) were declined, deferred or cannot be fixed by an agent; only a person can accept that.`,
        },
        [
          "Decide the open findings: change the code, or merge the pull request yourself.",
          reviewAgain,
        ],
      );
    const trust = fixTrust(kit, scope);
    const forExternal = await advisoryRoundOpen(kit, scope, threadKey, headSha);
    const work = await readFixWork({
      trust,
      ...{ scope, pull, history, present },
      stages: settings.stages,
      fixSeverities: settings.fixSeverities,
      answeredBefore: await answeredAt(deps, scope, threadKey, headSha),
      forExternal,
      declinedAt: (id) => isDone(kit, scope, declinedRow(id)),
      failingChecks:
        fix === null
          ? null
          : async () => {
              // Its own checks win. Those of the merge queue's commit count only when they pass.
              const own = await fix.failingChecks(pull);
              const at = { deps: kit, scope, threadKey, head: headSha };
              return own.length > 0 ? own : queueFailingChecks(at);
            },
    });
    const asking = { jobId: job.id, steps: deps.steps };
    // Only a job the gate sent for a request may be started by one, and only when nothing else is open.
    const startedBy =
      fix !== null &&
      work.findings.length === 0 &&
      job.payload["reason"] === CHANGES_REQUESTED &&
      repoContentTrusted(consent, pull.headIsFork)
        ? await requestsThatStart(kit, scope, threadKey, pull, asking)
        : [];
    const wanted = (): Promise<boolean> => stillRequested(kit, scope, threadKey, startedBy);
    const requestGone: OutcomeWithFollowUps = {
      kind: "done",
      reason: "request-gone",
      summary: "the request for changes that started the fixer does not stand any more",
      followUps: [onward],
    };
    const requested =
      fix === null
        ? []
        : await readRequestedWork({
            ...{ deps: kit, scope, threadKey, job, trust },
            findings: work.findings,
            starts: startedBy.length > 0,
          });
    const all = [...work.findings, ...requested.map(({ finding }) => finding)];
    const unchangedNotice = async (
      facts: readonly NoChangeFact[],
      answers: readonly AnswerFact[] = [],
      except: readonly string[] = [],
    ): Promise<Notice> => {
      const latest = await latestDecisionEpoch(kit, scope, threadKey);
      const told = await namesTold(kit, scope, threadKey, latest);
      const pool = [...all, ...work.declinedFindings];
      const nameOf = (id: string, key: string | undefined): NamedRef | undefined => {
        const byKey =
          key === undefined ? undefined : pool.find((item) => leftOpenKey(headSha, item) === key);
        if (byKey !== undefined) {
          return { key: leftOpenKey(headSha, byKey), print: byKey.fingerprint };
        }
        const matches = pool.filter((item) => item.id === id);
        const finding = matches.length === 1 ? matches[0] : undefined;
        if (finding === undefined) return undefined;
        return { key: leftOpenKey(headSha, finding), print: finding.fingerprint };
      };
      const namedFacts = facts.map((fact): NoChangeFact & { readonly name?: NamedRef } => {
        const name = nameOf(fact.finding, fact.key);
        return name === undefined ? fact : { ...fact, name };
      });
      const namedAnswers = answers.map((item): AnswerFact & { readonly name?: NamedRef } => {
        const name = nameOf(item.finding, undefined);
        return name === undefined ? item : { ...item, name };
      });
      const covered = new Set<string>();
      for (const fact of namedFacts) {
        if (fact.name !== undefined) covered.add(fact.name.key);
      }
      for (const item of namedAnswers) {
        if (item.name !== undefined) covered.add(item.name.key);
      }
      const blocking = all.filter(
        (finding) => work.blockingIds.includes(finding.id) && !except.includes(finding.id),
      );
      const open = [...blocking, ...work.declinedFindings]
        .filter(
          (finding) => !except.includes(finding.id) && !covered.has(leftOpenKey(headSha, finding)),
        )
        .map((finding) => ({
          id: finding.id,
          name: { key: leftOpenKey(headSha, finding), print: finding.fingerprint },
        }));
      const { why, named } = noChangeNoticeWhy(namedFacts, namedAnswers, settings.commandTags, {
        open,
        unreadable: work.unreadable,
        told,
      });
      return attachNoChangeNotice(
        stopNotice(
          "gate-blocked",
          at,
          { reason: "fixer-no-change", what: noChangeWhat(facts), why },
          ["Make the change where it belongs.", reviewAgain],
        ),
        named,
        latest,
      );
    };
    // What an earlier round left open is a person's now. Beside new findings it is not asked again.
    const asksAgain = requested.length > 0 || answerIsAsked(job);
    const fresh = asksAgain ? all : await notLeftOpen(all);
    // These come only when nothing else is open. The look at the clear check knows the queue's commit
    // and its base, so it tells the person (`onQueueRemoval`), and the check stops saying "fixing".
    const ofQueue = work.checks.some(({ queueRemoval }) => queueRemoval !== undefined);
    const look =
      ofQueue && requested.length === 0
        ? lookAtClearNow(scope.settings, threadKey, `queue-round:${headSha}`)
        : [];
    const leftOpen = (summary: string, count?: number): OutcomeWithFollowUps =>
      look.length > 0
        ? { kind: "done", reason: "findings-open", summary, followUps: look }
        : stopWith(openNotice(count), summary);
    let findings: readonly StoredFinding[] = fresh.length === 0 ? all : fresh;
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
    if (findings.length === 0) {
      // Without a fixer the checks were not read, so this is not "nothing is open".
      const reason = fix === null ? "no-fixer" : "nothing-to-fix";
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
        summary:
          fix === null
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
      const objectors =
        settings.stages.external === "required" ? objectorsAt(history, headSha) : [];
      const from =
        objectors.length === 0 ? "" : ` Changes were asked for by: ${objectors.join(", ")}.`;
      const notice = buildNotice({
        kind: "gate-blocked",
        ...at,
        reason: "no-fixer",
        what: "The findings at this commit are waiting for a person.",
        why: `${String(work.blockingIds.length)} blocking finding(s) are open, and this repository has no fixer.${from}`,
        actions: ["Answer the findings and push a new commit."],
      });
      return stopWith(notice, "this repository has no fixer; a person answers the findings");
    }
    if (pull.headIsFork) {
      skipped("fork-head");
      return stopWith(
        fixRejectedNotice(
          at,
          "fork-head",
          "The head of this pull request is in a fork, and the host never pushes to a fork.",
        ),
        "the head lives in a fork; nothing was run",
      );
    }
    const shared = await sharedHead(scope, pull);
    if (shared !== null) {
      skipped(SHARED_BRANCH);
      return stopWith(
        fixRejectedNotice(at, SHARED_BRANCH, shared),
        "the head is a branch others work from; nothing was run",
      );
    }

    const held = await heldStop(kit, scope, at, log, "start", pull);
    if (held !== null) {
      skipped("hold");
      return held;
    }
    if (!asksAgain && fresh.length === 0) {
      const stored = await remembered();
      const specNow = diffHash((await deps.instructionsFor(pull)).specLines.join("\n"));
      const latestCut = await latestDecisionEpoch(kit, scope, threadKey);
      const stale = all.filter((finding) => {
        const key = leftOpenRow(finding).key;
        const withheldFact = (stored?.noChange ?? []).find(
          (fact) => fact.key === key && fact.byDecision === true,
        );
        const decided = (stored?.decided ?? []).find((item) => item.key === key);
        if (withheldFact === undefined && decided === undefined) return false;
        const stands =
          (withheldFact !== undefined &&
            decisionStands(withheldFact.spec, withheldFact.epoch, specNow, latestCut)) ||
          (decided !== undefined &&
            decisionStands(decided.spec, decided.epoch, specNow, latestCut));
        return !stands;
      });
      // A decision whose Spec hash no longer matches is asked again. Everything else keeps the old stop.
      if (stale.length === 0) {
        // When all findings were already withheld at this head, a person may
        // re-enter the head in the merge queue after the notice. Keep that
        // deliberate entry; this no-work return does not dequeue it.
        if (stored?.noChange != null) {
          const openKeys = new Set<string>();
          for (const finding of all) {
            if (work.blockingIds.includes(finding.id)) openKeys.add(leftOpenRow(finding).key);
          }
          for (const finding of work.declinedFindings) openKeys.add(leftOpenRow(finding).key);
          const picked = stillOpenFacts(stored, openKeys);
          // No fact still names a blocking finding that is open: the ordinary notice.
          if (picked.noChange.length > 0) {
            const told = await namesTold(kit, scope, threadKey, latestCut);
            const blocking = all.filter((finding) => work.blockingIds.includes(finding.id));
            if (
              everyBlockingTold(
                {
                  findings: blocking,
                  declined: work.declinedFindings,
                  unreadable: work.unreadable,
                },
                told,
                headSha,
              )
            ) {
              await markDone(kit, scope, terminal, { reason: "fixer-no-change" });
              return {
                kind: "done",
                reason: "fixer-no-change",
                summary: "stopped: fixer-no-change, already told",
                followUps: [],
              };
            }
            skipped("fixer-no-change");
            return stopWith(
              await unchangedNotice(picked.noChange, picked.answered),
              "an earlier round left these findings unchanged; nothing was run",
            );
          }
        }
        skipped("findings-open");
        return leftOpen("an earlier round answered these findings; nothing was run");
      }
      findings = stale;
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
    logRepoInstructions(log, instructions, headSha);
    const threads = await readableThreads(
      (await host.threads.list(pr)).filter((thread) => !thread.resolved),
      kit.self(scope.repo.forgeId).accountIds,
      trust,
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
    // Once more, directly before the run: what follows is paid for.
    if (startedBy.length > 0 && !(await wanted())) {
      skipped("request-gone");
      return requestGone;
    }
    // A queued pull request could merge with the findings still open, and its branch takes no push.
    // Once, before a decision that will ask, carry or stop, and otherwise before the fixer's ticket.
    // When this fails, no run and no budget has to be given back.
    let leftForWork = false;
    const leaveQueueForWork = async (): Promise<void> => {
      if (leftForWork || writeModeOf(host, pr.repo) !== "live") return;
      leftForWork = true;
      await holdBackForFix(kit, ctx, scope, threadKey, headSha);
      await leaveMergeQueue(deps, { ctx, scope, threadKey, pull });
    };
    const skipForRequest = await claimDecisionSkip(kit, scope, threadKey, job.id);
    const willDecide =
      decisionEngages(fix.decideFirst.enabled, findings, work.blockingIds, asksAgain) &&
      !skipForRequest;
    if (willDecide) await leaveQueueForWork();
    const looked = await decideFirst(deps, {
      ...{ ctx, scope, threadKey, pull, headSha, fix, findings, files, asksAgain, at },
      open: all,
      blockingIds: work.blockingIds,
      specLines: instructions.specLines,
      commandTags: settings.commandTags,
      actions: ["Make the change where it belongs.", reviewAgain],
      fixRuns,
      authorTrusted: repoContentTrusted(consent, pull.headIsFork),
      raisedBy: () => reviewersAt(history, headSha),
      skipForRequest,
      declined: work.declinedFindings,
      unreadable: work.unreadable,
    });
    if (looked.kind === "stop") return looked.outcome;
    findings = looked.findings;
    const withheldFacts = looked.withheld;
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
    await leaveQueueForWork();
    const acquire = (onNewestBase: boolean): Promise<FixCheckout> =>
      deps.fixCheckouts.acquire({
        ...{ pull, headSha, threadKey, jobId: job.id },
        ...{ profile: "workspace-write", signal: ctx.signal },
        ...(onNewestBase ? { onNewestBase } : {}),
        onActivity: () => {
          ctx.activity();
        },
      });
    // Before the ticket too: a round that cannot show the failure costs nothing.
    const queueLive = ofQueue && writeModeOf(host, pr.repo) === "live";
    const newest = queueLive && fix.mergesBase;
    const bound = { deps: kit, scope, threadKey, head: headSha };
    if (queueLive && !(await mayRepair(bound, fix.maxQueueRepairs))) {
      skipped("queue-repair-limit");
      queue.base = "limit";
      return leftOpen("the limit of repairs for the merge queue is reached; nothing was run");
    }
    if (newest) {
      const placed = await checkoutOnNewestBase(bound, ctx, () => acquire(true));
      if ("outcome" in placed) return placed.outcome;
      queue.base = "gone" in placed ? placed.gone : "newest";
      if ("gone" in placed) return leftOpen("the failure cannot be seen here; nothing was run");
      queue.checkout = placed.checkout;
    }
    const turn: TurnInput = {
      ...(await fixTurn(
        deps,
        scoped,
        fix,
        fixRuns,
        repoContentTrusted(consent, pull.headIsFork),
        () => reviewersAt(history, headSha),
      )),
      look: deps.readingLook(),
      ...waitNotices(kit, ctx, scope, at),
    };
    const ticket = await openTicket(deps, turn);
    if ("kind" in ticket) {
      skipped(refusalReason(ticket));
      return refusalStop(ticket, at);
    }
    // Only now: a round that a budget refused is no repair.
    if (queueLive) await countRepair(bound);
    const scene: FixScene = {
      ...{ ctx, scope, threadKey, settings, fix, pull, findings, startSha: headSha },
      specLines: instructions.specLines,
      internalIds: work.internalIds,
      threadIds: readable.map((thread) => thread.id),
      shown: Object.fromEntries(readable.map(({ id, shown }) => [id, shown])),
      lineAllowance: governed.lineAllowance,
      stopBeforePush: async () => (startedBy.length === 0 || (await wanted()) ? null : requestGone),
    };
    await recordHandedOn(
      kit,
      scope,
      threadKey,
      new Set([...startedBy, ...requested.map((item) => item.reviewId)]),
      headSha,
      asking,
    );
    const ended = await runFixRound(deps, scene, promptInput, turn, ticket, () => {
      const ready = queue.checkout;
      delete queue.checkout;
      return ready === undefined ? acquire(newest) : Promise.resolve(ready);
    });
    if (!("newHead" in ended)) return ended;

    // The round ended. What follows is outward text: consent is read once more.
    const { newHead, result, judged, mode, unanswered, checks } = ended;
    await recordRequestsAnswered(kit, scope, threadKey, requested, judged);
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
    const tally = `${String(resolvedThreads)} thread(s) resolved`;
    // An external reviewer still has its own say, so a decline hands its finding back to that stage.
    const handedBack =
      mode === "answered"
        ? judged
            .filter(({ judgement, finding }) => {
              const external = !work.internalIds.includes(finding);
              return (
                judgement === "accepted" && external && findings.some(({ id }) => id === finding)
              );
            })
            .map(({ finding }) => finding)
        : [];
    const open = work.blockingIds.filter((id) => !handedBack.includes(id)).length + work.unreadable;
    // Only a blocking finding left unchanged stops the pull request. An advisory one is named
    // in the summary and the round goes on. A finding the decision withheld counts the same.
    const stopForNoChange =
      mode === "answered" &&
      (withheldFacts.some((fact) => work.blockingIds.includes(fact.finding)) ||
        judged.some((claim) => blocksAsNoChange(claim, work.blockingIds, handedBack)));
    // The summary goes out before any declined or left-open row. A failed post then retries the
    // round; rows written first would make the retry stop as external-declined and skip the summary.
    if (!stopForNoChange) {
      const leftQueue = await leftQueueSentence(left, pushed);
      const summary = renderFixSummary(
        newHead,
        result.summary,
        judged,
        unanswered,
        settings,
        pushed,
        checks,
        withheldFacts,
      );
      const posted = await postFixSummary(
        deps,
        audience,
        leftQueue === null ? summary : `${summary}\n\n${leftQueue}`,
        pushed,
      );
      if (leftQueue !== null && (posted === "posted" || posted === "already")) {
        await toldLeftQueue(left);
      }
    }
    if (mode === "shadow") {
      // The remote head never moved: nothing is queued at a head that does not exist there, and the
      // thread ends here in a recorded state, so the next event does not run the same round again.
      // The round has a record of its own: another notice may already stand at this head.
      const after = await endShadowRound(deps, scoped, pull, headSha, ended);
      await markDone(kit, scope, terminal, { reason: SHADOWED });
      return after;
    }
    if (mode === "answered") {
      if (forExternal) await endAdvisoryRound(kit, scope, threadKey, headSha);
      for (const finding of handedBack) await markDone(kit, scope, declinedRow(finding));
      const facts = [...withheldFacts, ...acceptedNoChangeFacts(judged)];
      const answers = openAnswerFacts(judged, work.blockingIds, handedBack);
      const judgedKeys = judged.flatMap((claim) => {
        const finding = work.findings.find((item) => item.id === claim.finding);
        return finding === undefined ? [] : [leftOpenRow(finding).key];
      });
      // A blocking finding left open is stored, as before. A decision's facts are stored too.
      // An advisory round with neither is not, so a later round at this head is not stopped.
      const prior = await remembered();
      const decisionFacts =
        withheldFacts.length > 0 ||
        (prior?.decided?.length ?? 0) > 0 ||
        (prior?.noChange ?? []).some((fact) => fact.byDecision === true);
      if (stopForNoChange || open > 0 || decisionFacts) {
        await rememberLeftOpen(facts, answers, handedBack, judgedKeys);
      }
      if (stopForNoChange) {
        const latestCut = await latestDecisionEpoch(kit, scope, threadKey);
        const told = await namesTold(kit, scope, threadKey, latestCut);
        const blocking = all.filter(
          (finding) => work.blockingIds.includes(finding.id) && !handedBack.includes(finding.id),
        );
        if (
          everyBlockingTold(
            { findings: blocking, declined: work.declinedFindings, unreadable: work.unreadable },
            told,
            headSha,
          )
        ) {
          await markDone(kit, scope, terminal, { reason: "fixer-no-change" });
          return {
            kind: "done",
            reason: "fixer-no-change",
            summary: "stopped: fixer-no-change, already told",
            followUps: [],
          };
        }
        return stopWith(
          await unchangedNotice(facts, answers, handedBack),
          `the fixer left a finding unchanged; ${tally}`,
        );
      }
      if (open > 0) {
        return leftOpen(`the round is finished and findings stay open; ${tally}`, open);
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
  return async (ctx) => {
    const queue: QueueWork = {};
    let outcome: OutcomeWithFollowUps;
    try {
      outcome = await work(ctx, queue);
    } finally {
      await queue.checkout?.release();
    }
    const told = queue.at === undefined ? outcome : await tellLeftQueue(queue.at, outcome);
    // Without a next step the round is not over: consent is absent, or the pull request is closed.
    const next = (told.followUps ?? []).map(({ kind }) => kind);
    const end = next.includes("run.notice") ? "told" : "tried";
    // Nor with a fixer still to come: one that waits for the base, or runs once more.
    const goesOn = end === "tried" && next.includes("run.fixer");
    if (queue.at !== undefined && next.length > 0 && !goesOn) {
      const { scope, threadKey, head } = queue.at;
      // To count: `findings-open` on the `newest` base is a failure that did not show again.
      const { base } = queue;
      if (base !== undefined) {
        ctx.log.event("fix.queue-round", { head, base, reason: told.reason ?? null });
      }
      await endQueueRound({ deps: kit, scope, threadKey, head }, end, queue.base);
    }
    return told;
  };
}
