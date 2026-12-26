import { assertSummonContext } from "./summonContext.js";
import type { Comment, Sha } from "../forge/types.js";
import { fillHead } from "../util/headPlaceholder.js";
import { formatMarker, parseMarkers } from "../util/markers.js";
import {
  actorMatcher,
  assertPolicy,
  commitMatchesHead,
  compilePattern,
  isAfter,
  ownLines,
  ReviewerSpecError,
  scannable,
  changedByAnother,
  withheldApproval,
  timeOf,
  windowElapsed,
} from "./shared.js";
import type { ReviewerAccount } from "./shared.js";
import { SummonUnsettledError } from "./summonReadback.js";
import { provesAbsent } from "../util/readBack.js";
import type {
  ExternalReviewer,
  ExternalVerdict,
  FindingRef,
  PrActivity,
  ReviewerPolicy,
  SummonContext,
  SummonReceipt,
} from "./types.js";

/** Where a reviewer's written answer may appear. */
export type AnswerSource = "comment" | "review";

/** A phrase that means "no review happened", with the reason Hail states to humans. */
export interface DeclineRule {
  /** Regular expression source, matched case-insensitively. */
  readonly match: string;
  /** Host-written reason. The reviewer's own text is never repeated in a notice. */
  readonly reason: string;
  /** True when asking again may succeed. */
  readonly retryable: boolean;
}

/** The pattern for one line at a time: without the multi-line flag, so `^` is the beginning of the line only. */
function perLine({ source, flags }: RegExp, more = ""): RegExp {
  return new RegExp(source, flags.replace("m", "") + more);
}

/**
 * A reviewer described by data: an account that is asked through a comment or
 * a review request and answers in comments, reviews and review threads. All
 * phrases are configuration; Hail ships none.
 */
export interface CommentSummonedSpec {
  readonly kind: "comment-summoned";
  readonly id: string;
  /** Accounts whose activity is this reviewer's, by stable account id and account kind. */
  readonly actors: readonly ReviewerAccount[];
  readonly summon: {
    /**
     * Posted as written, with every `{head}` (or `{head_sha}`) replaced by the head commit,
     * followed on its own line by one hidden marker that names the reviewer,
     * the head commit and the attempt.
     */
    readonly comment?: string;
    /**
     * How the summon comment is recognised afterwards. `hidden` (default):
     * by the hidden marker appended to it. `none`: nothing is appended, for
     * reviewers that read any text after the summon phrase as an instruction;
     * the summon is then identified by the posted comment's id, which the
     * host stores (`SummonContext.summonRecord`).
     */
    readonly marker?: "hidden" | "none";
    /** Accounts to request a review from. */
    readonly requestReview?: readonly string[];
  };
  /**
   * How an approval looks. Absent: this reviewer never approves, because
   * nobody knows how its approval would look. It can still raise findings.
   */
  readonly approved?: {
    readonly in: readonly AnswerSource[];
    readonly match: string;
    /**
     * Pattern whose one capture group is the commit the reviewer says it
     * read, anchored to the reviewer's own wording. It binds an approval, and
     * it alone can say that a finding is about another commit.
     */
    readonly commit?: string;
    /** True: a review's forge-recorded commit binds the approval when the text names none. */
    readonly commitFromReview?: boolean;
  };
  readonly changes: {
    /** Open, current review threads by the reviewer are findings. */
    readonly unresolvedThreads: boolean;
    /** A "changes requested" review by the reviewer is a finding. */
    readonly changesRequestedReviews: boolean;
    /** Optional phrase in an answer that means findings were raised. */
    readonly match?: string;
  };
  readonly declined: readonly DeclineRule[];
  /** Phrase that means "acknowledged, still working". */
  readonly pending?: { readonly match: string };
  /**
   * What an answer that matches nothing means. `declined` (default) asks
   * again within the summon budget; `pending` waits for the silence window.
   * It is never an approval.
   */
  readonly unrecognised?: "declined" | "pending";
  readonly policy: ReviewerPolicy;
}

interface Answer {
  readonly source: AnswerSource;
  readonly id: string;
  /** The whole text, for what takes an approval away. */
  readonly text: string;
  /** The lines that can only be the reviewer's own: the approving words and the commit count here alone. */
  readonly own: readonly string[];
  /** Milliseconds, or null when the forge's time did not parse. */
  readonly at: number | null;
  /** When it was first posted, whatever was changed since. */
  readonly postedAt: number | null;
  /** Why its words cannot approve ({@link withheldApproval}), or null when they can. */
  readonly withheld: string | null;
  /** The code host says that somebody else changed it, so nobody knows what the reviewer had said. */
  readonly altered: boolean;
  readonly reviewCommit?: Sha;
  readonly changesRequested: boolean;
}

type Binding =
  { readonly to: "head"; readonly how: "commit" | "time" } | { readonly to: "other" | "nothing" };

const OTHER_COMMIT = "the reviewer answered for a different commit";
const NO_COMMIT = "the reviewer's approval does not say which commit it covers";
const LATER_CHANGED =
  "somebody else changed what the reviewer wrote after its approval, so nobody can tell whether it still approves";
const UNRECOGNISED = "the reviewer's answer was not recognised";
const NO_APPROVAL_FORM =
  "the reviewer answered without findings, and no wording is configured that would make that an approval";

/** Marker kind of the hidden marker a summon comment carries. */
export const SUMMON_MARKER_KIND = "summon";

/**
 * The hidden marker that identifies one summon: reviewer, head commit and
 * attempt. It is what lets a summon be recognised on the forge afterwards.
 */
export function summonMarker(ns: string, reviewerId: string, head: Sha, attempt: number): string {
  return formatMarker(ns, SUMMON_MARKER_KIND, {
    reviewer: reviewerId,
    head,
    attempt: String(attempt),
  });
}

/**
 * True when one of `comments` carries the summon marker for exactly this
 * reviewer, head and attempt. Pure. The caller passes only comments written
 * by Hail's own identities.
 */
export function hasSummonMarker(
  comments: readonly Comment[],
  ns: string,
  reviewerId: string,
  head: Sha,
  attempt: number,
): boolean {
  return comments.some((c) =>
    parseMarkers(c.body, ns).some(
      (m) =>
        m.kind === SUMMON_MARKER_KIND &&
        m.fields["reviewer"] === reviewerId &&
        m.fields["head"] === head &&
        m.fields["attempt"] === String(attempt),
    ),
  );
}

/**
 * Seconds a forge's clock may run behind the host's. A comment created this
 * long before the recorded start of a post can still be that post.
 */
export const SUMMON_CLOCK_SKEW_SECONDS = 60;

/**
 * Finds the comment an interrupted marker-free summon left behind: one of
 * Hail's own comments whose text is exactly the summon text, created no
 * earlier than the recorded start of the post (less the clock allowance), and
 * not already recorded as another summon. The newest such comment wins.
 * Pure. Returns its id, or null when the post evidently never arrived.
 */
export function findUnmarkedSummon(
  own: readonly Comment[],
  text: string,
  since: string,
  taken: readonly string[],
): string | null {
  const floor = timeOf(since);
  if (floor === null) return null;
  const wanted = scannable(text).trim();
  const earliest = floor - SUMMON_CLOCK_SKEW_SECONDS * 1000;
  let found: { id: string; at: number } | null = null;
  for (const c of own) {
    const at = timeOf(c.createdAt);
    if (at === null || at < earliest || c.id === "" || taken.includes(c.id)) continue;
    if (scannable(c.body).trim() !== wanted) continue;
    if (found === null || at >= found.at) found = { id: c.id, at };
  }
  return found?.id ?? null;
}

/**
 * Posts a summon that carries nothing but the configured text, once.
 *
 * The host's record is the idempotency: `posted` means done; `attempted`
 * means a post may have gone out, so Hail's own comments are read back and a
 * matching one is adopted instead of posting again. One read-back that finds
 * nothing does not allow a second post, because the list may lag: the
 * absence is recorded and the summon stops with {@link SummonUnsettledError}
 * (posting nothing) until a later read-back, at least
 * `READ_BACK_GAP_SECONDS` after the first, finds nothing either.
 * The start of the post is recorded before it is sent and the comment id
 * straight after. A failed read or write stops the summon with nothing
 * (more) posted.
 */
async function summonWithoutMarker(
  context: SummonContext,
  text: string,
  as: ReviewerPolicy["summonIdentity"],
): Promise<void> {
  const record = context.summonRecord;
  const state = await record.read();
  if (state?.state === "posted") return;
  if (state?.state === "attempted") {
    const own = await context.listOwnComments();
    const existing = findUnmarkedSummon(own, text, state.since, state.taken);
    if (existing !== null) {
      await record.confirm(existing);
      return;
    }
    if (!provesAbsent(state.absentSince, context.now)) {
      await record.noteAbsent(context.now);
      throw new SummonUnsettledError();
    }
    // Two spaced read-backs found nothing. The new post starts its own count.
    await record.noteAbsent(null);
  } else {
    await record.begin(context.now);
  }
  const posted = await context.postComment(text, { as });
  if (typeof posted.id !== "string" || posted.id === "") {
    throw new ReviewerSpecError(
      "(summon)",
      "the host returned no comment id, so a marker-free summon cannot be recorded",
    );
  }
  await record.confirm(posted.id);
}

/**
 * Builds a reviewer from a {@link CommentSummonedSpec}.
 *
 * Summoning is idempotent per `(head, attempt)` on the forge itself: the
 * summon comment carries a hidden marker, and before posting the reviewer
 * reads Hail's own comments back and posts nothing when that marker is
 * already there. A post whose outcome was never learned (a timeout after the
 * forge accepted it) is therefore not repeated. If the read-back fails the
 * error propagates and nothing is posted.
 *
 * With `summon.marker: none` nothing is appended to the comment; the summon
 * is then identified by the comment id the host stores, and an interrupted
 * post is found again by its exact text and time (see
 * {@link findUnmarkedSummon}).
 *
 * The verdict rules, in order:
 * 1. an open, current thread by the reviewer is `changes`, whatever else was said;
 * 2. findings stated after the latest approval are `changes`, unless the
 *    reviewer's own wording (`approved.commit`) names only another commit;
 * 3. an approval counts only when it is bound to the head: it names the head
 *    commit, or (only when `allowTimeBoundApproval` is set) it names no commit
 *    and came after the head was pushed. It counts only from a text that is
 *    still the reviewer's own ({@link withheldApproval}); findings, a refusal
 *    and work in progress count from any text, also a changed or hidden one;
 * 4. otherwise the newest answer decides between `declined` and `pending`;
 * 5. no answer is `none`. Silence is never an approval.
 */
export function createCommentSummonedReviewer(spec: CommentSummonedSpec): ExternalReviewer {
  const { id, policy } = spec;
  assertPolicy(id, policy);
  const isMine = actorMatcher(id, spec.actors);
  const approved =
    spec.approved === undefined
      ? null
      : perLine(compilePattern(id, "approved.match", spec.approved.match));
  // The careful looks take it as it is; what may approve is matched one line at a time.
  const commitAnywhere =
    spec.approved?.commit === undefined
      ? null
      : compilePattern(id, "approved.commit", spec.approved.commit, 1);
  const commit = commitAnywhere === null ? null : perLine(commitAnywhere, "g");
  const commitFromReview = spec.approved?.commitFromReview === true;
  const changes =
    spec.changes.match === undefined
      ? null
      : compilePattern(id, "changes.match", spec.changes.match);
  const pending =
    spec.pending === undefined ? null : compilePattern(id, "pending.match", spec.pending.match);
  const declined = spec.declined.map((rule, index) => ({
    rule,
    pattern: compilePattern(id, `declined[${String(index)}].match`, rule.match),
  }));
  const approvedIn = new Set<AnswerSource>(spec.approved?.in ?? []);
  const comment = spec.summon.comment;
  const markerFree = spec.summon.marker === "none";
  const requestReview = spec.summon.requestReview ?? [];

  if (approved !== null && approvedIn.size === 0) {
    throw new ReviewerSpecError(id, "approved.in must list a source");
  }
  if (approved !== null && commit === null && !commitFromReview && !policy.allowTimeBoundApproval) {
    throw new ReviewerSpecError(
      id,
      "no approval could ever bind to a commit: set approved.commit, approved.commitFromReview or allowTimeBoundApproval",
    );
  }
  if (comment?.trim() === "") throw new ReviewerSpecError(id, "summon.comment is blank");
  if (!policy.autoReviewsOnPush && comment === undefined && requestReview.length === 0) {
    throw new ReviewerSpecError(id, "needs summon.comment or summon.requestReview");
  }

  const answersAfter = (activity: PrActivity, floor: number | null): Answer[] => {
    const answers: Answer[] = [];
    for (const c of activity.comments) {
      const when = c.updatedAt ?? c.createdAt;
      if (!isMine(c.author) || !isAfter(when, floor)) continue;
      answers.push({
        source: "comment",
        id: c.id,
        text: scannable(c.body),
        own: ownLines(c.body),
        at: timeOf(when),
        postedAt: timeOf(c.createdAt),
        withheld: withheldApproval(c, isMine),
        altered: changedByAnother(c, isMine),
        changesRequested: false,
      });
    }
    for (const r of activity.reviews) {
      if (!isMine(r.author) || !isAfter(r.submittedAt, floor)) continue;
      if (r.state === "pending" || r.state === "dismissed") continue;
      answers.push({
        source: "review",
        id: r.id,
        text: scannable(r.body),
        own: ownLines(r.body),
        at: timeOf(r.submittedAt),
        postedAt: timeOf(r.submittedAt),
        withheld: withheldApproval(r, isMine),
        altered: changedByAnother(r, isMine),
        changesRequested: r.state === "changes_requested",
        ...(r.commit === undefined ? {} : { reviewCommit: r.commit }),
      });
    }
    // Oldest first. The sort is stable, so equal or unreadable times keep the forge's order.
    return answers.sort((a, b) => (a.at ?? -Infinity) - (b.at ?? -Infinity));
  };

  /**
   * The commits the answer names in the reviewer's own wording, never in a quote: the head, others,
   * both, or none. The words and the commit stand on one line, because the next one can be somebody
   * else's text. `unclear`: the pattern only matches across lines, which names nothing.
   */
  const statedCommit = (
    answer: Answer,
    head: Sha,
  ): "head" | "other" | "both" | "unclear" | "none" => {
    if (commit === null) return "none";
    const named = answer.own.flatMap((line) =>
      [...line.matchAll(commit)].flatMap((match) => match[1] ?? []),
    );
    if (named.length === 0) return commitAnywhere?.test(answer.own.join("\n")) ? "unclear" : "none";
    const atHead = named.filter((sha) => commitMatchesHead(sha, head)).length;
    return atHead === named.length ? "head" : atHead === 0 ? "other" : "both";
  };

  /** Whether the code host recorded the answer on another commit. */
  const recordedElsewhere = (answer: Answer, head: Sha): boolean =>
    answer.reviewCommit !== undefined && !commitMatchesHead(answer.reviewCommit, head);

  const bindingOf = (answer: Answer, activity: PrActivity, head: Sha): Binding => {
    const stated = statedCommit(answer, head);
    // An answer that names two commits is not clear enough to approve one of them.
    if (stated === "unclear") return { to: "nothing" };
    if (stated !== "none") {
      return stated === "head" ? { to: "head", how: "commit" } : { to: "other" };
    }
    if (commitFromReview && answer.reviewCommit !== undefined) {
      return recordedElsewhere(answer, head) ? { to: "other" } : { to: "head", how: "commit" };
    }
    const pushed = timeOf(activity.headPushedAt);
    // A commit named in or after a quote does not bind the answer, but it is a reason not to guess by time.
    const unclear = commitAnywhere?.test(answer.text) === true;
    if (
      policy.allowTimeBoundApproval &&
      !unclear &&
      pushed !== null &&
      answer.at !== null &&
      answer.at > pushed
    ) {
      return { to: "head", how: "time" };
    }
    return { to: "nothing" };
  };

  /** Whether the answer states findings, for whatever commit. */
  const statesFindings = (answer: Answer): boolean =>
    (spec.changes.changesRequestedReviews && answer.changesRequested) ||
    (changes !== null && changes.test(answer.text));

  /**
   * In doubt an answer is no approval. The approving words count only in {@link ownLines}, because the author of the pull request can choose what is quoted. Findings, a refusal or a sign of work in
   * progress take the approval away wherever they stand in the text.
   */
  const isApproval = (answer: Answer): boolean =>
    approved !== null &&
    approvedIn.has(answer.source) &&
    answer.own.some((line) => approved.test(line)) &&
    !statesFindings(answer) &&
    !declined.some(({ pattern }) => pattern.test(answer.text)) &&
    pending?.test(answer.text) !== true;

  /**
   * Whether the answer raises findings that count for `head`. In doubt they
   * do: only the reviewer's own statement of another commit takes them away.
   * A link or a number in the text never does.
   */
  const raisesFindings = (answer: Answer, head: Sha): boolean =>
    statesFindings(answer) && statedCommit(answer, head) !== "other";

  const toFinding = (answer: Answer): FindingRef => ({
    source: answer.source,
    id: answer.id,
    body: answer.text,
  });

  const verdictAt = (
    activity: PrActivity,
    head: Sha,
    since: SummonReceipt | null,
  ): ExternalVerdict => {
    if (activity.head !== head) return { kind: "none" };

    if (spec.changes.unresolvedThreads) {
      const open = activity.threads.filter(
        (t) => !t.resolved && t.outdated !== true && t.author !== null && isMine(t.author),
      );
      if (open.length > 0) {
        const findings = open.map((t): FindingRef => ({
          source: "thread",
          id: t.id,
          body: t.body,
          ...(t.path === null ? {} : { path: t.path }),
          ...(t.line === null ? {} : { line: t.line }),
        }));
        return { kind: "changes", at: head, findings };
      }
    }

    const answers = answersAfter(activity, since === null ? null : timeOf(since.at));
    let approvalIndex = -1;
    let how: "commit" | "time" = "commit";
    answers.forEach((answer, index) => {
      if (!isApproval(answer) || answer.withheld !== null) return;
      const binding = bindingOf(answer, activity, head);
      if (binding.to === "head") {
        approvalIndex = index;
        how = binding.how;
      }
    });

    const later = answers.slice(approvalIndex + 1).filter(
      (answer) =>
        raisesFindings(answer, head) &&
        // Without an approval at the head, a review the host recorded on an earlier commit is
        // history: the reviewer is asked about the head. After one, every finding stands.
        (approvalIndex >= 0 || !commitFromReview || !recordedElsewhere(answer, head)),
    );
    if (later.length > 0) return { kind: "changes", at: head, findings: later.map(toFinding) };

    const approval = answers[approvalIndex];
    if (approval !== undefined) {
      // What the reviewer said after its approval was changed by somebody else: it may have been a finding.
      const lost = answers.some(
        ({ altered, postedAt }) =>
          altered && (postedAt === null || approval.at === null || postedAt > approval.at),
      );
      if (lost) return { kind: "declined", reason: LATER_CHANGED, retryable: true };
      return {
        kind: "approved",
        at: head,
        evidenceId: `${approval.source}:${approval.id}`,
        binding: how,
      };
    }

    const newest = answers.at(-1);
    if (newest === undefined) return { kind: "none" };
    for (const { rule, pattern } of declined) {
      if (pattern.test(newest.text)) {
        return { kind: "declined", reason: rule.reason, retryable: rule.retryable };
      }
    }
    if (isApproval(newest)) {
      if (newest.withheld !== null) {
        return { kind: "declined", reason: newest.withheld, retryable: true };
      }
      const reason = bindingOf(newest, activity, head).to === "other" ? OTHER_COMMIT : NO_COMMIT;
      return { kind: "declined", reason, retryable: true };
    }
    if (pending?.test(newest.text) === true || spec.unrecognised === "pending") {
      return { kind: "pending" };
    }
    // Asking again could not bring an approval either, and may cost money.
    if (approved === null) return { kind: "declined", reason: NO_APPROVAL_FORM, retryable: false };
    return { kind: "declined", reason: UNRECOGNISED, retryable: true };
  };

  return {
    id,
    policy,
    isMine,
    async summon(context) {
      assertSummonContext(context);
      if (!policy.autoReviewsOnPush) {
        const request = comment === undefined ? undefined : fillHead(comment, context.head);
        if (requestReview.length > 0) await context.requestReview(requestReview);
        if (request !== undefined && markerFree) {
          await summonWithoutMarker(context, request, policy.summonIdentity);
        } else if (request !== undefined) {
          const ns = context.markerNamespace;
          const posted = await context.listOwnComments();
          if (!hasSummonMarker(posted, ns, id, context.head, context.attempt)) {
            const marker = summonMarker(ns, id, context.head, context.attempt);
            await context.postComment(`${request}\n\n${marker}`, { as: policy.summonIdentity });
          }
        }
      }
      return { head: context.head, attempt: context.attempt, at: context.now.toISOString() };
    },
    verdictAt,
    isSilent(activity, receipt, now) {
      const verdict = verdictAt(activity, receipt.head, receipt);
      const asked = timeOf(receipt.at);
      if (verdict.kind === "none") return windowElapsed(asked, now, policy.silenceMinutes);
      if (verdict.kind !== "pending") return false;
      // "Still working" is an answer only while it is fresh: the clock restarts at the last sign of life.
      const last = answersAfter(activity, asked).at(-1)?.at ?? asked;
      return windowElapsed(last, now, policy.silenceMinutes);
    },
  };
}
