/**
 * The half of the fix step that happens inside the checkout after the agent
 * answered: the host commits, checks, and pushes or refuses.
 */
import type { OutcomeWithFollowUps } from "../../core/followUps.js";
import type { HandlerContext } from "../../core/types.js";
import { TransientError } from "../../core/types.js";
import type { PullRequest } from "../../forge/types.js";
import { writeModeOf } from "../../forge/writeGuard.js";
import type { FailureVerdict } from "../../runners/types.js";
import { beforePush } from "../merge/queue.js";
import { MAX_NOTICE_FIELD_CHARS, fixRejectedNotice } from "../notices.js";
import { dispositionCoverage } from "../protocol/coverage.js";
import type { CheckedFixResult } from "../protocol/parse.js";
import { decideRetry } from "../stepBudget.js";
import type { Finding, ParsedResult } from "../types.js";
import { acceptedNoChangeFacts, judgeClaims, noChangeWhy } from "./fixAfter.js";
import type { JudgedClaim } from "./fixAfter.js";
import { ownership } from "./common.js";
import type { Scope } from "./common.js";
import { defaultBranchText } from "./defaultBranchText.js";
import { effect, markDone } from "./effect.js";
import { FIX_PUSH_OUTCOME_EFFECT, recordAuthors } from "./fixAuthor.js";
import { isHostFault, noAnswerStop } from "./fixCheckStop.js";
import type { CheckNotes, FixCheckout, FixPushOutcome, FixSettings } from "./fixPorts.js";
import type { FailedCheck } from "./fixPrompt.js";
import { keepAnswer } from "./fixRecovery.js";
import type { ShownText } from "./threadVoices.js";
import { judgeFixSize, markUnjudged } from "./fixSize.js";
import type { AgentStepDeps, AgentStepSettings } from "./ports.js";
import { readConsentOrRetry } from "./post.js";
import { PUSH_NOT_SENT, notePushOutcome, pushUnlessStopped } from "./pushLeave.js";
import type { StoredFinding } from "./reviewPrompt.js";
import {
  heldStop,
  nextStageKind,
  ownershipLost,
  stopNotice,
  stopWith,
  withAdvice,
  withoutConsent,
} from "./shared.js";
import { SHARED_BRANCH, sharedHead } from "./sharedHead.js";
import { leftBehind, stillUnpushed } from "./reviewSubject.js";
import { endOnOff, watchRuns } from "./runWatch.js";
import { unpushedFixJob } from "./shadowLoop.js";
import { stepJob } from "./stages.js";
import { noteLeftQueue } from "./leftQueue.js";
import { refusedPush } from "./remoteRefused.js";

/** The step name under which unusable fix results are counted per head. */
export const FIX_STEP = "fix";
/** The effect that takes a pull request out of the merge queue before a push. */
export const DEQUEUE_EFFECT = "fix-dequeue";
/** The record that a fix was pushed (in shadow mode: would have been), keyed by the head it produced. */
export const FIX_PUSH_EFFECT = "fix-push";

/** The push rules that keep the tests out of the fixer's reach. */
const JUDGED_BY: ReadonlySet<string> = new Set([
  "harness-changed",
  "test-helper-changed",
  "test-deleted",
  "test-disabled",
  "test-expectation-changed",
]);

function named(error: unknown, name: string): boolean {
  return typeof error === "object" && error !== null && "name" in error && error.name === name;
}

/** A path as inline code: untrusted, so nothing in it can end the code or the line. */
const shownPath = (path: string): string =>
  // eslint-disable-next-line no-control-regex -- replacing control characters is the point
  `\`${path.replace(/[`\u0000-\u001f\u007f\u2028\u2029]/gu, "?").slice(0, 200)}\``;

/** Which file was taken for a helper of the tests, why, and what a person can do. */
function helperText(
  violations: Extract<FixPushOutcome, { kind: "refused" }>["violations"],
): string {
  const helpers = violations.flatMap(({ helper }) => (helper === undefined ? [] : [helper]));
  const [first] = helpers;
  if (first === undefined) return "";
  const file = shownPath(first.path);
  const by = shownPath(first.importedBy ?? "");
  const why = {
    "only-tests": `${by} imports ${file} and no product code uses it, so it looks like a helper of the tests.`,
    unclear: `An import in ${by} could not be resolved and may mean ${file}, so it may be a helper of the tests.`,
    limit: `Whether ${file} is a helper of the tests could not be determined: the repository is too large to read every import.`,
  }[first.basis];
  const more = helpers.length > 1 ? ` The rule holds back ${String(helpers.length - 1)} more.` : "";
  const setting = helpers.some(({ data }) => data) ? "harness-changes" : "test-helpers";
  const held = first.data ? " It may hold what a test expects." : "";
  return (
    ` ${why}${held}${more} If it is product code, make the change by hand, or let a maintainer lift the rule` +
    ` (\`test-helper-changed\`) with \`fix.allow: [${setting}]\`.`
  );
}

/** How many files a notice names. */
const NAMED_FILES = 5;

/** Which changes of the merged base branch were not found. */
function lostBaseText(
  violations: Extract<FixPushOutcome, { kind: "refused" }>["violations"],
): string {
  const lost = violations.filter(({ rule }) => rule === "base-change-lost");
  if (lost.length === 0) return "";
  const files = lost.flatMap(({ basePath }) => (basePath === undefined ? [] : [basePath]));
  if (files.length === 0) {
    return " Hail could not check whether the new commit holds the changes of the base branch it merged.";
  }
  const more = files.length - NAMED_FILES;
  const named = files.slice(0, NAMED_FILES).map(shownPath).join(", ");
  return ` Hail could not find these changes of the base branch in the new commit: ${named}${more > 0 ? ` and ${String(more)} more` : ""}.`;
}

/** What a pushed fix leaves for the outward writes that follow the checkout. */
export interface Pushed {
  /** The head the round ended at: the pushed head, the local head of a dry run, or the unchanged head. */
  readonly newHead: string;
  readonly result: CheckedFixResult;
  readonly judged: readonly JudgedClaim[];
  /**
   * `pushed`: commits left the host. `shadow`: a dry run passed every check
   * and nothing left. `answered`: nothing was pushed, and every finding was
   * deferred, declined on a trusted instruction, or left unchanged. A finished round.
   */
  readonly mode: "pushed" | "shadow" | "answered";
  /** `shadow` only: whether the commit was stored, or was too large for it. */
  readonly kept?: "kept" | "too-large";
  /** What failed in the host's checks and did not hold the fix back. */
  readonly checks?: CheckNotes;
}

/** Nothing was pushed, and the fixer may correct its commits: a configured check failed, or a test was changed. */
export interface ChecksFailed {
  readonly failedCheck: FailedCheck;
  /** How the job ends when there is no correction. Absent: the governor's own stop. */
  readonly otherwise?: OutcomeWithFollowUps;
}

/** The only push rule whose refusal goes back to the fixer: a good fix breaks it by where it puts a new case. */
const MISPLACED_TEST = "test-expectation-changed";

/** What the fixer is told then. The host's own words, so nothing in it is untrusted. */
const MOVE_THE_CASE =
  "The host refused to push your commits: they change an existing test. " +
  "Make every existing test, its list of cases, its imports and its hooks read again exactly as in the starting commit. " +
  "Put each new case in a test of its own, or in a new test file. Keep the rest of the fix. " +
  "If the fix cannot do without changing an existing test, take the fix back and defer the finding.";

/** What the fix handler knows about the job it runs for. */
export interface FixScene {
  readonly ctx: HandlerContext;
  readonly scope: Scope;
  readonly threadKey: string;
  readonly settings: AgentStepSettings;
  readonly fix: FixSettings;
  readonly pull: PullRequest;
  /** The commit the round starts from: the head of `pull`, or in shadow mode a commit built on it. */
  readonly startSha: string;
  readonly findings: readonly StoredFinding[];
  readonly specLines: readonly string[];
  /** The finding ids of the internal review. */
  readonly internalIds: readonly string[];
  /** The unresolved review threads the fixer could read: a disposition may answer one of these too. */
  readonly threadIds: readonly string[];
  /** What the fixer was shown of each of these threads, by thread id. */
  readonly shown: Readonly<Record<string, readonly ShownText[]>>;
  /**
   * The lines this round may change, added plus removed, as the governor
   * computed them and the fixer was told. Null when no limit gave a number.
   */
  readonly lineAllowance: number | null;
  /** Asked after each run and last before a push: the ending when what started the round is gone, or null. */
  readonly stopBeforePush?: () => Promise<OutcomeWithFollowUps | null>;
}

/** A round whose agent has answered. */
export interface AnsweredRound extends FixScene {
  /** The number of this round among those that started from `startSha`, from 1. */
  readonly round: number;
}

/**
 * Takes the pull request out of the forge's merge queue, before a fixer
 * starts and again before a push.
 *
 * Invariant: returns only when the queue was read and does not hold the pull
 * request, or the forge has no queue. A failed read, a failed dequeue and an
 * entry that is still there afterwards all throw, so the push does not happen
 * and the job is retried from a fresh read.
 */
export async function leaveMergeQueue(
  deps: AgentStepDeps,
  scene: Pick<FixScene, "ctx" | "scope" | "threadKey" | "pull">,
): Promise<void> {
  const { ctx, scope, threadKey, pull } = scene;
  const { mergeQueue } = scope.host;
  if (mergeQueue === undefined) return;
  const entry = await mergeQueue.entry(scope.pr);
  if (beforePush({ ok: true, value: entry }) === "push") return;
  // Before it is taken out: afterwards nobody could tell whose it was.
  if (entry !== null) {
    await noteLeftQueue({ kit: deps.kit, ctx, scope, threadKey, head: pull.headSha }, entry);
  }
  // Keyed by the entry, not only the head: the same head may be queued again later.
  const key = `${pull.headSha}:${entry?.enqueuedAt ?? ""}`;
  const left = await effect(
    deps.kit,
    ctx,
    scope,
    { threadKey, kind: DEQUEUE_EFFECT, key, head: pull.headSha },
    () => mergeQueue.dequeue(scope.pr),
    async () => ({ happened: (await mergeQueue.entry(scope.pr)) === null }),
  );
  if (left.status === "not-owned") throw ownershipLost();
  if ((await mergeQueue.entry(scope.pr)) !== null) {
    throw new TransientError("the pull request is still in the merge queue; nothing was pushed");
  }
  ctx.log.event("fix.dequeued", { head: pull.headSha });
}

/** What a disposition may name: the findings, which need an answer, and the open threads, which may have one. */
export function answerable(scene: Pick<FixScene, "findings" | "threadIds">): Finding[] {
  const ids = new Set(scene.findings.map((finding) => finding.id));
  const threads = scene.threadIds.filter((id) => !ids.has(id));
  return [
    ...scene.findings,
    ...threads.map((id): Finding => ({ id, severity: "MINOR", title: "", body: "" })),
  ];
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
 * - One commit is read once and is the one scanned, checked and pushed: the
 *   push refuses any other.
 * - The operator's checks run on it, and only a
 *   pass (or nothing configured) goes on to the push. They take time, so
 *   consent, ownership, the head and the holds are read again after them.
 * - The size of the round, and of all fixes together, is judged before the
 *   push and before a commit of shadow mode is stored (`judgeFixSize`). It is
 *   recorded before a push is sent, and counts once the commit arrived.
 * - Before every push the diff that would leave is scanned for secrets, and
 *   the host's diff policy runs inside `push`. A hit refuses the push.
 * - The holds are read again before the push. A hold, or holds that cannot
 *   be read, mean no push; the work is preserved. The ownership is read once
 *   more after them, before anything is written, and again inside the send
 *   itself. That holds for every push: a fix, a merged base branch and a
 *   resolved conflict all leave through here.
 * - A pull request in a merge queue is taken out of it before the push. When
 *   that fails or cannot be confirmed, nothing is pushed.
 * - A push is sent only when the repository's write mode is `live`. In
 *   shadow mode the same checks run as a dry run, `effect.would` is logged
 *   and the step goes on against the local head, so what follows a push is
 *   exercised as held-back effects too.
 * - A round that starts from a commit of shadow mode never sends, whatever the
 *   mode is by then.
 * - A run with a rejected decline, or a no-change whose source is not a file, is never "answered".
 *   The source case has its own notice, which still quotes the no-change answers that were accepted.
 * - A commit, including leftovers the host committed, is not pushed when there are answers and none claims `fixed`.
 *   The work is kept and the round is judged as nothing pushed. When those answers do not cover every
 *   finding, the notice says the commit was kept and not pushed. Checks and claim tests do not run.
 * - A no-change whose file cannot be read is not a finished round: the job is retried. An abort
 *   and a broken git-directory seal propagate, and a broken seal is not preserved.
 * - Before a push is sent, the agents that worked in the checkout are
 *   recorded as the authors of the commit it sends, and the round's answer is
 *   kept, so a crash after the push loses neither.
 * - Every push outcome is answered; none is treated as success by default.
 *
 * `keep.work` says whether the work in the tree should be preserved when
 * the checkout is given back.
 */
export async function finishInCheckout(
  deps: AgentStepDeps,
  scene: AnsweredRound,
  checkout: FixCheckout,
  parsed: ParsedResult<CheckedFixResult>,
  keep: { work: boolean },
  authors: readonly string[],
  failure: FailureVerdict,
): Promise<OutcomeWithFollowUps | Pushed | ChecksFailed> {
  const { ctx, scope, threadKey, settings, fix, pull } = scene;
  const { host, pr } = scope;
  const headSha = scene.startSha;
  const unpushed = headSha !== pull.headSha;
  const at = { threadKey, head: pull.headSha, retryTag: scope.settings.tags.retry };
  const usable = parsed.ok && parsed.value.startHead === checkout.start;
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
        followUps: [
          unpushed
            ? unpushedFixJob(threadKey, pull.headSha, headSha)
            : stepJob("run.fixer", threadKey, headSha),
        ],
      };
    }
    const notice = stopNotice("fix-failed", at, {
      reason,
      what: "The fixer produced no usable result.",
      why: withAdvice(
        "The fixer's answers for this commit held no valid result block, so nothing was pushed.",
        failure,
      ),
    });
    return stopWith(notice, "the fixer produced no usable result within its retries");
  }
  const result = parsed.value;
  const judge = (): Promise<JudgedClaim[]> => judgeClaims(checkout, result, scene.specLines, fix);
  const pushed = async (head: string, files: number): Promise<void> => {
    const done = { threadKey, kind: FIX_PUSH_EFFECT, key: head, head };
    await markDone(deps.kit, scope, done, { startHead: headSha, files });
  };
  // An agent may be unable to commit in its sandbox: the host commits what it left in the tree.
  await checkout.commitLeftovers();
  /** What is scanned, checked, recorded and pushed. A head that is another commit by then is refused. */
  const commit = await checkout.head();

  const replan = (head: string | null): OutcomeWithFollowUps => ({
    kind: "superseded",
    reason: "head-moved",
    summary: "the head moved during the fix; nothing was pushed",
    followUps:
      head === null ? [] : [stepJob(nextStageKind("fix", settings.stages), threadKey, head)],
  });
  /** A push is a write: it is sent only under the ownership epoch the job started with. */
  const stillOwned = async (): Promise<void> => {
    const grant = await ownership(deps.kit, scope.repo);
    if (!grant.allowed || grant.epoch !== scope.epoch) throw ownershipLost();
  };
  /** The outcome when the request that started the round no longer stands, else null. */
  const requestGone = async (): Promise<OutcomeWithFollowUps | null> => {
    const gone = (await scene.stopBeforePush?.()) ?? null;
    if (gone !== null) ctx.log.event("fix.request-gone", { head: pull.headSha });
    return gone;
  };
  /** The outcome when the pull request was closed or moved on, or its request is gone, else null. */
  const movedOn = async (fresh: PullRequest): Promise<OutcomeWithFollowUps | null> => {
    if (fresh.state !== "open") return replan(null);
    // Read after the run: a commit of shadow mode is never sent, also not once the repository is live.
    if (unpushed && !stillUnpushed(scene, fresh, pull.headSha)) return leftBehind(scene, fresh);
    return fresh.headSha === pull.headSha ? requestGone() : replan(fresh.headSha);
  };
  /** The outcome that ends the job here, or null while the push is still wanted. */
  const noLongerWanted = async (): Promise<OutcomeWithFollowUps | null> => {
    const consent = await readConsentOrRetry(deps.kit, pr);
    if (!consent.granted) return withoutConsent(consent);
    await stillOwned();
    return movedOn(await host.prs.get(pr));
  };
  const unwanted = await noLongerWanted();
  if (unwanted !== null) return unwanted;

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

  /** Nothing left the host. A lookup that could not be made retries; it is not a finished round. */
  const unpushedRound = async (): Promise<OutcomeWithFollowUps | Pushed> => {
    const answered =
      result.dispositions.length > 0 &&
      result.dispositions.every((item) => item.kind !== "fixed") &&
      dispositionCoverage(answerable(scene), result).complete;
    const judged = answered ? await judge() : [];
    if (
      judged.some((claim) => claim.claimed === "no-change" && claim.judgement === "infra-error")
    ) {
      throw new TransientError("a no-change source could not be read");
    }
    const rejected = judged.filter((claim) => claim.judgement === "rejected");
    if (answered && rejected.length === 0) {
      // Every finding was declined on good ground, deferred, or left unchanged: a finished round.
      return { newHead: headSha, result, judged, mode: "answered" };
    }
    const declined = rejected.filter((claim) => claim.claimed === "declined");
    const sources = rejected.filter(
      (claim) => claim.claimed === "no-change" && claim.reason === "source-not-file",
    );
    if (sources.length > 0 && declined.length === 0) {
      const accepted = acceptedNoChangeFacts(judged);
      const lead =
        `${String(sources.length)} no-change answer(s) name a source that is not a file of this commit, ` +
        "so those findings stay open.";
      const room = MAX_NOTICE_FIELD_CHARS - lead.length - 1;
      const more =
        accepted.length === 0 || room < 1
          ? ""
          : ` ${noChangeWhy(accepted, scene.settings.commandTags, room)}`;
      const notice = stopNotice("fix-failed", at, {
        reason: "source-not-file",
        what: "The fixer named a source that is not a file of this commit.",
        why: `${lead}${more}`,
      });
      return stopWith(notice, "a no-change named something that is not a file");
    }
    if (rejected.length > 0) {
      const notice = stopNotice("fix-failed", at, {
        reason: "decline-rejected",
        what: "The fixer declined findings without a valid ground and changed nothing.",
        why: `${String(declined.length)} decline(s) cite no maintainer instruction that is in force, so the findings of this commit are still open.`,
      });
      return stopWith(notice, "a decline was rejected; nothing was changed");
    }
    // A commit the host made and kept is not "nothing changed". The same reason covers both.
    const kept = commit !== checkout.start;
    const notice = stopNotice("fix-failed", at, {
      reason: "no-change",
      what: kept ? "The fixer made a commit and it was not pushed." : "The fixer changed nothing.",
      why: kept
        ? "The commit was kept and not pushed, because the fixer did not answer every finding. The findings of this commit stay open."
        : "The fixer's run ended without a commit and without answering every finding, so the findings of this commit are still open.",
    });
    return stopWith(notice, "the fixer made no change");
  };
  // The fixer answered, and says that nothing was fixed: its commit is not pushed. Leftovers the host just committed count.
  // An answer without any disposition claims nothing either way, for example after a person's request in words.
  const saysNothingFixed =
    result.dispositions.length > 0 && result.dispositions.every((item) => item.kind !== "fixed");
  if (saysNothingFixed && commit !== checkout.start) {
    try {
      return await unpushedRound();
    } catch (error) {
      if (named(error, "WorkspaceTamperedError")) keep.work = false;
      throw error;
    }
  }

  const proofs = result.dispositions.filter((one) => one.kind === "fixed");
  // The commands may take minutes, so a stop ends them. Nothing below them gets that signal.
  const watched = await watchRuns(
    deps.kit,
    ctx,
  )((signal) => checkout.runChecks(commit, proofs, signal));
  if (watched.stopped !== null) throw watched.stopped;
  const checks = watched.value;
  if (checks.kind !== "none") {
    ctx.log.event("fix.checks", {
      ...{ outcome: checks.kind, head: headSha },
      ...("name" in checks ? { command: checks.name } : {}),
    });
    const since = await noLongerWanted();
    if (since !== null) return since;
  }
  if (checks.kind === "failed") return { failedCheck: checks };
  if (checks.kind !== "none" && checks.kind !== "passed") {
    if (isHostFault(checks)) {
      await markUnjudged(deps, scope, { threadKey, startSha: headSha, round: scene.round });
    }
    return noAnswerStop(checks, at);
  }
  const notes: CheckNotes = checks.kind === "passed" ? checks : {};

  const size = commit === checkout.start ? null : await judgeFixSize(deps, scene, checkout, commit);
  if (size !== null && "stopped" in size) return size.stopped;

  // Last, because the scan and the checks take time: a hold placed or written into the description meanwhile stops the push, and the work is kept.
  const now = await host.prs.get(pr);
  const held = await heldStop(deps.kit, scope, at, ctx.log, "push", now);
  if (held !== null) return held;
  // The default branch and the base branch may have changed since the start.
  const sharedStop = async (pull: PullRequest): Promise<OutcomeWithFollowUps | null> => {
    const shared = await sharedHead(scope, pull);
    if (shared === null) return null;
    const notice = fixRejectedNotice(at, SHARED_BRANCH, shared);
    return stopWith(notice, "the head is a branch others work from; nothing was pushed");
  };
  const shared = await sharedStop(now);
  if (shared !== null) return shared;
  const gone = await requestGone();
  if (gone !== null) return gone;
  // Read here too, so a repository that changed hands ends the job by name and not as a refused write.
  await stillOwned();

  // The host's push asks the write guard too; asked here first, so shadow mode is a plain dry run.
  const live = !unpushed && writeModeOf(host, pr.repo) === "live";
  // Named before the push, including a push that is then refused or not sent.
  // A refused id never lands, so the row matches nothing. Read fails closed: a
  // push is not sent with a record that missed a commit.
  const changed = commit !== checkout.start;
  // The host's merge of the base is sent with the fix. What the base brought is somebody else's.
  const mergedBase = checkout.onBase?.kind === "merged" ? [checkout.start] : [];
  const brought = changed
    ? [...(await checkout.broughtCommits(checkout.start, commit)), ...mergedBase]
    : undefined;
  if (live) {
    await leaveMergeQueue(deps, scene);
    // Nothing committed: the head is still somebody else's.
    if (changed) {
      await recordAuthors(deps, scope, threadKey, commit, authors, headSha, brought);
      const { unanswered } = dispositionCoverage(answerable(scene), result);
      const { internalIds, threadIds, shown } = scene;
      const kept = { result, internalIds, threadIds, shown, unanswered };
      await keepAnswer(deps, scope, threadKey, commit, kept);
      await size?.record(null);
    }
  }
  // An unhandled off, then consent, then a hold. The off is first, so one that also
  // took consent away ends the job by the off and not as absent consent. Then whether the
  // pull request is still open at this commit, and last whether others work from the
  // branch by now. Whatever cannot be read throws, so nothing is sent.
  const leavingLook = async (): Promise<OutcomeWithFollowUps | null> => {
    await endOnOff(deps.kit, ctx, scope, threadKey);
    const consent = await readConsentOrRetry(deps.kit, pr);
    if (!consent.granted) return withoutConsent(consent);
    const now = await host.prs.get(pr);
    const moved = await movedOn(now);
    if (moved !== null) return moved;
    const held = await heldStop(deps.kit, scope, at, ctx.log, "push", now);
    return held ?? sharedStop(now);
  };
  // Ownership is asked again inside the send. Right before the commits leave, those reads
  // run once more, and only while this push is live.
  const ended = { threadKey, kind: FIX_PUSH_OUTCOME_EFFECT, key: commit, head: commit };
  const settles = live && changed;
  const sent = await pushUnlessStopped(
    stillOwned,
    live,
    () => leavingLook(),
    () => checkout.push(live ? "send" : "dry-run", commit),
    async () => {
      if (!settles) return;
      await notePushOutcome(deps.kit, scope, ended, PUSH_NOT_SENT);
      // Left null, the round looks like one whose landing is not known.
      await size?.record(false);
    },
  );
  if (!sent.sent) return sent.outcome;
  const push = sent.value;
  const refusedBy =
    push.kind === "refused" ? [...new Set(push.violations.map(({ rule }) => rule))] : null;
  ctx.log.event("fix.push", {
    ...{ outcome: push.kind, head: headSha },
    ...(refusedBy === null ? {} : { rules: refusedBy }),
  });
  if (settles && push.kind !== "unknown") {
    // Without this, a push that was refused looks like one nobody knows the end of (`headAuthors`).
    await notePushOutcome(deps.kit, scope, ended, push.kind);
  }
  // An unknown outcome stays unknown: whoever adds up the rounds asks the code host.
  if (live && push.kind !== "unknown") await size?.record(push.kind === "pushed");
  switch (push.kind) {
    case "would-push": {
      keep.work = false;
      // The mode left `live` after it was read here: nothing was sent, and the retry runs in the new mode.
      if (live) throw new TransientError("the write mode changed before the push");
      ctx.log.event("effect.would", {
        op: "git.push",
        repo: pr.repo.slug,
        target: threadKey,
        detail: { startHead: headSha, files: push.files },
      });
      // Only here: the secret scan and the push policy have both accepted this commit.
      const kept = await checkout.keepCommit();
      ctx.log.event("fix.shadow-commit", { outcome: kept, head: push.head });
      // The reviewer of this commit is chosen as after a push, so its authors are known too.
      // Shadow flags the row: it vouches for nothing, because nothing was pushed.
      await recordAuthors(deps, scope, threadKey, push.head, authors, headSha, brought);
      await size?.record(true);
      await pushed(push.head, push.files);
      // Shadow goes on against the local head, so the claim checks, replies and resolves are exercised too.
      return {
        newHead: push.head,
        result,
        judged: await judge(),
        mode: "shadow",
        kept,
        checks: notes,
      };
    }
    case "pushed": {
      keep.work = false;
      if (!live) throw new Error("a dry-run push reported that it sent commits");
      await pushed(push.head, push.files);
      return { newHead: push.head, result, judged: await judge(), mode: "pushed", checks: notes };
    }
    case "nothing-to-push": {
      keep.work = false;
      return unpushedRound();
    }
    case "refused": {
      const rules = [...new Set(push.violations.map((violation) => violation.rule))];
      keep.work = !rules.includes("secret-literal");
      const cleanRules = rules.map((rule) => rule.replace(/[^a-z-]/gu, "")).join(", ");
      const notice = fixRejectedNotice(
        at,
        "push-refused",
        `The host's push policy refused the change (${cleanRules}).` +
          (rules.some((rule) => JUDGED_BY.has(rule))
            ? " A fixer may not change the tests that judge its work, so these findings are yours to settle."
            : "") +
          helperText(push.violations) +
          lostBaseText(push.violations) +
          defaultBranchText(rules),
      );
      const stop = stopWith(notice, "the push policy refused the change");
      if (rules.length !== 1 || rules[0] !== MISPLACED_TEST) return stop;
      const failedCheck = {
        name: "push policy",
        output: MOVE_THE_CASE,
        refusedPush: true,
      } as const;
      return { failedCheck, otherwise: stop };
    }
    case "remote-refused": {
      const refused = await refusedPush(host, pr, push);
      if (refused.kind === "wait") {
        // Somebody queued it again since. The retry takes it out before anything is run.
        throw new TransientError("the pull request may be in the merge queue; nothing was pushed");
      }
      // The commits may hold a secret: they are discarded, not stored.
      if (push.because === "secret-found") keep.work = false;
      const notice = fixRejectedNotice(at, refused.reason, refused.why);
      return stopWith(notice, "the code host refused the push");
    }
    case "head-moved":
      return replan(push.remoteHead);
    case "unknown":
      // Whether the commits arrived is not known: the retry reads the head first and never guesses.
      throw new TransientError("the outcome of the push is unknown");
    case "tampered": {
      keep.work = false; // Nothing in an untrusted git directory is read again.
      const notice = fixRejectedNotice(
        at,
        "workspace-tampered",
        "The host's git directory changed during the run, so nothing in it was used or pushed.",
      );
      return stopWith(notice, "the workspace was tampered with; nothing was pushed");
    }
  }
}
