import { isCommitId } from "../util/commitId.js";
import { mergePayloadDroppingHeadBound } from "./types.js";
import type { ClaimedJob, Job, JobKind, JsonObject, JsonValue, NewJob, Outcome } from "./types.js";

/**
 * What the host knows about a thread's head at the moment a stale plan is
 * replaced: the head from the snapshot reader, or null when there is no
 * reader, no known head, or the read failed.
 */
export interface FreshHead {
  readonly head: string | null;
}

/**
 * Builds the job that plans a thread again after `claimed` found its plan
 * stale (`replan`). Must not do IO. `fresh` is the head the runner read for
 * this purpose; the builder never trusts the head the stale payload names.
 *
 * Invariant: a stale plan never ends silently. A builder that throws, or
 * that returns null because it has no job to offer, fails the job with one
 * notice (`replan-build-failed`, `replan-not-built`): ending the job with
 * nothing queued behind it would stall the thread with nobody told.
 */
export type ReplanJobOf = (claimed: ClaimedJob, fresh: FreshHead) => NewJob | null;

/** Payload fields that are true for one head commit only, per job kind. */
export type HeadBoundFields = Readonly<Partial<Record<JobKind, readonly string[]>>>;

/** The payload field that names the head commit a job was planned for. */
export const PAYLOAD_HEAD_KEY = "headSha";

/**
 * Builds a {@link ReplanJobOf}: the same work again, as a new job on the same
 * thread. One per thread and kind (the dedupe key), however many stale plans
 * there were.
 *
 * Invariants:
 * - The new payload never names the old head. With a fresh head it names
 *   that one, and when the head moved the kind's `headBound` fields are
 *   dropped ({@link mergePayloadDroppingHeadBound}), so a fact about the old
 *   commit cannot ride along.
 * - With no fresh head, or a payload that named none, the new payload names
 *   no head and the head-bound fields are dropped: the handler must read the
 *   head itself, and a payload that says nothing is safer than a stale one.
 */
export function replanJobWith(headBound: HeadBoundFields = {}): ReplanJobOf {
  return ({ job }, fresh) => {
    const bound = headBound[job.kind] ?? [];
    const named = job.payload[PAYLOAD_HEAD_KEY];
    let payload: JsonObject;
    if (fresh.head !== null && typeof named === "string") {
      // Both heads are known: the shared merge decides whether the head moved.
      payload = mergePayloadDroppingHeadBound(bound, PAYLOAD_HEAD_KEY)(job.payload, {
        [PAYLOAD_HEAD_KEY]: fresh.head,
      });
    } else {
      // One side is unknown, so "the head did not move" cannot be shown: drop what depends on it.
      const kept: Record<string, JsonValue> = {};
      for (const [key, value] of Object.entries(job.payload)) {
        if (key !== PAYLOAD_HEAD_KEY && !bound.includes(key)) kept[key] = value;
      }
      payload = kept;
    }
    return {
      kind: job.kind,
      threadKey: job.threadKey,
      dedupeKey: `${job.threadKey}:${job.kind}:replan`,
      payload,
    };
  };
}

/**
 * The default {@link ReplanJobOf}: {@link replanJobWith} with no head-bound
 * fields declared, so only the head itself is rebuilt.
 */
export const defaultReplanJob: ReplanJobOf = replanJobWith();

/**
 * Builds the job that posts the one notice for a job that ended as failed,
 * or returns null when no notice is due. The worker stores it in the same
 * transaction as the failure. When it throws, the runner stores
 * {@link fallbackFailureNotice} instead.
 */
export type FailureNoticeOf = (claimed: ClaimedJob, outcome: Outcome) => NewJob | null;

/** The reason code a failure-notice job carries in its payload. */
export const JOB_FAILED_NOTICE = "job-failed";

/**
 * The default {@link FailureNoticeOf}: a `run.notice` job on the failed
 * job's thread.
 *
 * Invariants:
 * - The dedupe key names the failed kind, the failure reason and the head
 *   commit the failed job was about, so a step that fails again while its
 *   notice is still queued yields one notice, and a failure at a new head
 *   is a new notice. The head travels in the payload as `headSha`.
 * - The payload carries identifiers and stable codes only, never error text:
 *   the notice handler reads the failed row and guards what it posts.
 * - A failed notice job gets no notice of its own, so notices cannot loop.
 */
export const defaultFailureNotice: FailureNoticeOf = ({ job }, outcome) =>
  jobFailedNotice(job, outcome.reason ?? "failed");

/**
 * A failed notice job gets no notice, so notices cannot loop. Nor does a job
 * about an issue: that notice is a pull request's. The issue's own row holds
 * the failure, and the look that stops it says so on the issue.
 */
function hasNoNotice(job: Job): boolean {
  return job.kind === "run.notice" || job.threadKey.startsWith("issue:");
}

/** The notice job of {@link defaultFailureNotice}, for a stop that no worker reported. */
export function jobFailedNotice(job: Job, reason: string): NewJob | null {
  if (hasNoNotice(job)) return null;
  const head = headOf(job);
  return {
    kind: "run.notice",
    threadKey: job.threadKey,
    dedupeKey: `${job.threadKey}:run.notice:${JOB_FAILED_NOTICE}:${job.kind}:${reason}${headSuffix(head)}`,
    payload: {
      notice: JOB_FAILED_NOTICE,
      failedJobId: job.id,
      failedKind: job.kind,
      reason,
      ...(head === null ? {} : { headSha: head }),
    },
  };
}

/** The head commit a job says it is about: a hexadecimal `headSha` in its payload, else null. */
function headOf(job: Job): string | null {
  const head = job.payload["headSha"];
  return typeof head === "string" && isCommitId(head.toLowerCase()) ? head : null;
}

/** The part of a notice dedupe key that names the head; empty when the job names none. */
function headSuffix(head: string | null): string {
  return head === null ? "" : `:${head}`;
}

/** The reason code of the notice stored when the notice builder itself threw. */
export const NOTICE_BUILD_FAILED = "internal-error";

/** A class name that is safe to store and post: an identifier, or the generic `Error`. */
function errorClassOf(err: unknown): string {
  if (!(err instanceof Error)) return "Error";
  let name: unknown;
  try {
    name = err.name;
  } catch {
    return "Error";
  }
  return typeof name === "string" && /^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(name) ? name : "Error";
}

/**
 * The notice job stored when the configured notice builder threw, so a stop
 * never ends with no notice (invariant 7). Built from the job row only and
 * cannot throw.
 *
 * Invariants:
 * - It says what stopped (`failedKind`), why (`reason` and the CLASS of the
 *   builder's error) and what a person can do (`humanAction`, the retry
 *   command). It never carries error message text, which may hold untrusted
 *   or secret content.
 * - A failed notice job still gets no notice, so notices cannot loop.
 */
export function fallbackFailureNotice({ job }: ClaimedJob, builderError: unknown): NewJob | null {
  if (hasNoNotice(job)) return null;
  const head = headOf(job);
  return {
    kind: "run.notice",
    threadKey: job.threadKey,
    dedupeKey: `${job.threadKey}:run.notice:${JOB_FAILED_NOTICE}:${job.kind}:${NOTICE_BUILD_FAILED}${headSuffix(head)}`,
    payload: {
      ...(head === null ? {} : { headSha: head }),
      notice: JOB_FAILED_NOTICE,
      failedJobId: job.id,
      failedKind: job.kind,
      reason: NOTICE_BUILD_FAILED,
      errorClass: errorClassOf(builderError),
      humanAction: "retry",
    },
  };
}
