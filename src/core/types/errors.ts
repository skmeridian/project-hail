import { isSendRefusal } from "../../util/sendCheck.js";

/**
 * How the worker should treat a thrown error. Classification is by type, never
 * by matching message text:
 *
 * - `transient`: retry with backoff, spending an attempt.
 * - `rate-limited`: "not now". Re-queue after `retryAt` without spending an attempt.
 * - `paused`: the needed runner or scope is paused. Re-queue without spending an attempt.
 * - `superseded`: newer work replaced this job. End quietly, no notice.
 * - `replan`: the plan was made on facts that have since changed (the head
 *   moved under a guarded write). Nothing is wrong and nothing was written:
 *   end the job quietly and plan again from a fresh read. Not a failure, no
 *   notice, no attempt spent.
 * - `lease-lost`: another worker owns the job now. Stop and write nothing more.
 * - `fatal`: fail the job and tell a human once.
 */
export type RetryClass =
  "transient" | "rate-limited" | "paused" | "superseded" | "replan" | "lease-lost" | "fatal";

/**
 * Implemented by any error that knows its own retry class. Errors defined in
 * other modules (a code-host error, a runner error) implement this instead of
 * extending a core class, so core never has to import them.
 */
export interface ClassifiedError {
  readonly retryClass: RetryClass;
  /** Earliest sensible retry time, when the source stated one. */
  readonly retryAt?: Date;
  /** For `paused`: a stable code for what the job waits for, when it is not a pause of its agents. */
  readonly waitReason?: string;
  /**
   * Only with `paused` and `retryAt`: what is paused is a budget the operator
   * set, and it opens again at `retryAt`. The job may wait for all of that
   * time, so it uses up nothing that bounds other waiting.
   */
  readonly untilReset?: boolean;
  /**
   * For `paused`: until then waiting costs the job nothing, neither its age nor
   * the number of its re-queues. For a wait that says nothing about the job.
   * After that the usual bounds hold again.
   */
  readonly uncountedUntil?: Date;
}

/**
 * {@link ClassifiedError} as data, with the contradictory state removed: a
 * `rate-limited` classification always carries `retryAt`. This is what
 * {@link classifyError} returns; every value of it is a valid `ClassifiedError`.
 */
export type Classification =
  | { readonly retryClass: "rate-limited"; readonly retryAt: Date }
  | {
      readonly retryClass: Exclude<RetryClass, "rate-limited">;
      readonly retryAt?: Date;
      readonly waitReason?: string;
      readonly untilReset?: true;
      readonly uncountedUntil?: Date;
    };

/** A failure that is expected to pass on its own: network trouble, a 5xx, a busy database. */
export class TransientError extends Error implements ClassifiedError {
  readonly retryClass = "transient" as const;
  /** The reason code a job ends with when this error used up its last attempt. Absent: the general one. */
  readonly spentReason?: string;
  constructor(message: string, options?: ErrorOptions & { readonly spentReason?: string }) {
    super(message, options);
    this.name = "TransientError";
    if (options?.spentReason !== undefined) this.spentReason = options.spentReason;
  }
}

/**
 * A code host or provider said "not now" and stated when to come back.
 * The job is re-queued past `resetAt` and the attempt is refunded.
 */
export class RateLimitedError extends Error implements ClassifiedError {
  readonly retryClass = "rate-limited" as const;
  readonly resetAt: Date;
  constructor(message: string, resetAt: Date, options?: ErrorOptions) {
    super(message, options);
    this.name = "RateLimitedError";
    this.resetAt = resetAt;
  }
  get retryAt(): Date {
    return this.resetAt;
  }
}

/**
 * No runner is available for the role (breakers open, budget paused). The job
 * is re-queued without spending an attempt and without a per-job notice.
 */
export class RunnersPausedError extends Error implements ClassifiedError {
  readonly retryClass = "paused" as const;
  readonly retryAt?: Date;
  readonly untilReset: boolean;
  constructor(
    message: string,
    retryAt?: Date,
    options?: ErrorOptions & Pick<ClassifiedError, "untilReset">,
  ) {
    super(message, options);
    this.name = "RunnersPausedError";
    this.untilReset = options?.untilReset === true;
    if (retryAt !== undefined) this.retryAt = retryAt;
  }
}

/** The `wait_reason` of a job that waits for a place in an account. A stable name: notices select by it. */
export const ACCOUNT_BUSY = "account-busy";

/**
 * The sign-in the chosen agent uses has no free place. Nothing is paused and
 * nobody has to act: the place becomes free when another run ends.
 */
export class AccountBusyError extends RunnersPausedError {
  readonly waitReason = ACCOUNT_BUSY;
  constructor(message: string, retryAt: Date, options?: ErrorOptions) {
    super(message, retryAt, options);
    this.name = "AccountBusyError";
  }
}

/** The `wait_reason` of a job that waits for the cleanup of its pull request's checkouts. */
export const CHECKOUTS_LEFT = "checkouts-left";

/**
 * Too many checkouts of the pull request are still on this machine. The job
 * goes on by itself once the cleanup has removed one.
 */
export class CheckoutsLeftError extends RunnersPausedError {
  readonly waitReason = CHECKOUTS_LEFT;
  constructor(message: string, retryAt: Date, options?: ErrorOptions) {
    super(message, retryAt, options);
    this.name = "CheckoutsLeftError";
  }
}

/** The `wait_reason` of a job whose repository the configuration file dropped while the worker runs. */
export const REPOSITORY_NOT_LISTED = "repository-not-listed";

/**
 * The configuration file no longer lets this worker serve the job's
 * repository. That says nothing about the job, and the repository may come
 * back, so waiting costs the job nothing until `uncountedUntil`.
 */
export class RepositoryNotListedError extends RunnersPausedError {
  readonly waitReason = REPOSITORY_NOT_LISTED;
  constructor(
    retryAt: Date,
    readonly uncountedUntil: Date,
  ) {
    super("the configuration file no longer lists the repository", retryAt);
    this.name = "RepositoryNotListedError";
  }
}

/** Newer work replaced this job while it ran. Not a failure; posts no notice. */
export class SupersededError extends Error implements ClassifiedError {
  readonly retryClass = "superseded" as const;
  constructor(message = "superseded by newer work", options?: ErrorOptions) {
    super(message, options);
    this.name = "SupersededError";
  }
}

/**
 * The lease was lost (reaped, superseded or claimed by another worker).
 * The holder must stop at once and perform no further side effect.
 */
export class LeaseLostError extends Error implements ClassifiedError {
  readonly retryClass = "lease-lost" as const;
  constructor(message = "job lease lost", options?: ErrorOptions) {
    super(message, options);
    this.name = "LeaseLostError";
  }
}

/**
 * The job's lease could not be read right before a write, so the write was
 * not sent: not knowing is not holding. The job runs again.
 */
export class LeaseUnreadableError extends TransientError {
  constructor(options?: ErrorOptions) {
    super("the job's lease could not be read", options);
    this.name = "LeaseUnreadableError";
  }
}

/**
 * True for an error of the check before a write: nothing was sent. The
 * record of the attempt stays, because another worker may hold it by now.
 * That is the job's lease and whatever else the work asks before it sends
 * (`withFurtherSendCheck`), such as the ownership of the repository.
 */
export function isLeaseNotHeld(error: unknown): boolean {
  return (
    error instanceof LeaseLostError || error instanceof LeaseUnreadableError || isSendRefusal(error)
  );
}

const RETRY_CLASSES: readonly string[] = [
  "transient",
  "rate-limited",
  "paused",
  "superseded",
  "replan",
  "lease-lost",
  "fatal",
];

/**
 * Classifies any thrown value. An error that declares a valid `retryClass`
 * is believed; everything else is `fatal`. Unknown errors are never assumed
 * to be retryable, so a bug cannot turn into an endless retry loop.
 *
 * An error that says `rate-limited` but names no `retryAt` cannot be
 * re-queued "past the reset" and must not be re-queued for free, so it is
 * classified `transient`: retried with backoff, spending an attempt.
 */
export function classifyError(err: unknown): Classification {
  if (typeof err !== "object" || err === null) return { retryClass: "fatal" };
  const candidate = err as Readonly<Partial<Record<keyof ClassifiedError, unknown>>>;
  const retryClass = candidate.retryClass;
  if (typeof retryClass !== "string" || !RETRY_CLASSES.includes(retryClass)) {
    return { retryClass: "fatal" };
  }
  const retryAt = candidate.retryAt;
  const known = retryClass as RetryClass;
  if (known === "rate-limited") {
    return retryAt instanceof Date ? { retryClass: known, retryAt } : { retryClass: "transient" };
  }
  const { waitReason, uncountedUntil } = candidate;
  return {
    retryClass: known,
    ...(retryAt instanceof Date ? { retryAt } : {}),
    ...(known === "paused" && retryAt instanceof Date && candidate.untilReset === true
      ? { untilReset: true }
      : {}),
    ...(typeof waitReason === "string" && /^[a-z][a-z-]*$/u.test(waitReason) ? { waitReason } : {}),
    ...(known === "paused" && uncountedUntil instanceof Date ? { uncountedUntil } : {}),
  };
}
