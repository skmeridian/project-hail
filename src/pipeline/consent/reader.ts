import { TransientError } from "../../core/types.js";
import type { Logger } from "../../core/types.js";
import { RateLimited, isHostError } from "../../forge/types.js";
import type { Actor, Comment, ConsentGrant, ConsentPolicy, PullCommit } from "../../forge/types.js";
import type { PrRef, PullRequest, Target } from "../../forge/types.js";
import type { Readable } from "../types.js";
import { readable, unreadable } from "../types.js";
import { commandIn, countsFrom, deriveCommandConsent, unsureText } from "./command.js";
import type { CommandPolicy, UnsureText } from "./command.js";
import { evaluateConsent } from "./evaluate.js";
import { isOutlived } from "./stops.js";
import type { OffStop } from "./stops.js";
import type { CommandConsentRecord, CommandConsentStore } from "./types.js";
import type { ConsentContext, ConsentDecision, OptInByRole } from "./types.js";
import {
  consentFactsFrom,
  identified,
  isSelfAccount,
  isTrustedAccount,
  withOptInByRole,
} from "./types.js";
import type { ListedBotFacts } from "./types.js";

/** What the consent reader needs. Narrow on purpose: one forge read and, for `command`, one store read. */
export interface ConsentReaderDeps extends ConsentContext {
  readonly policy: ConsentPolicy;
  /** Reads the pull request from the forge (`CodeHost.prs.get`). */
  getPr(pr: PrRef): Promise<PullRequest>;
  /** The thread key of a pull request (`threadKeyFor` with the default forge bound). */
  threadKeyOf(pr: PrRef): string;
  /** Required for `command` consent; without it that mode reads as unreadable. */
  readonly commandStore?: CommandConsentStore;
  /**
   * Who applied a label that is on the pull request now
   * (`EditHistory.labelAppliedBy`). Required for `label` consent; without it
   * that mode reads as unreadable and grants nothing.
   */
  labelAppliedBy?(target: Target, label: string): Promise<ConsentGrant | null>;
  /**
   * Who last requested `accountId` as a reviewer (`EditHistory.reviewRequestedBy`).
   * Required for `reviewer` consent on a listed bot; without it that opt-in is unreadable.
   */
  reviewRequestedBy?(target: Target, accountId: string): Promise<ConsentGrant | null>;
  /**
   * The commits of the pull request (`PullRequests.commits`). Read only when
   * the author is a listed bot and an opt-in signal is present. Without it
   * that opt-in is unreadable.
   */
  commitsOf?(pull: PullRequest): Promise<readonly PullCommit[]>;
  /** The stops by `off` in force on the pull request, in every mode. Throws when they cannot be read. */
  stopsOf(pr: PrRef): Promise<readonly OffStop[]>;
  /** See {@link OptInByRole}. Without it only the installation's own list may opt in. */
  readonly optInByRole?: OptInByRole;
}

/**
 * Reads consent for a pull request, fresh, every time it is called. Never
 * throws: a failed read is a decision with `granted: false`.
 */
export type ConsentReader = (pr: PrRef) => Promise<ConsentDecision>;

interface Failure {
  readonly read: Readable<never>;
  readonly retryAt?: Date;
  readonly lasting?: true;
  readonly passing?: true;
}

function failureOf(err: unknown, what: string): Failure {
  if (err instanceof RateLimited) {
    return { read: unreadable("rate-limited", `${what}: rate limited`), retryAt: err.resetAt };
  }
  const kind = isHostError(err) ? err.kind : "error";
  const read = unreadable("unreadable", `${what}: ${kind}`);
  if (isHostError(err, "transient")) return { read, passing: true };
  return isHostError(err) && err.retryClass === "fatal" ? { read, lasting: true } : { read };
}

/** The decision with what is known about the failed read behind it. */
function after(decision: ConsentDecision, failure: Omit<Failure, "read">): ConsentDecision {
  const { retryAt, lasting, passing } = failure;
  return {
    ...decision,
    ...(retryAt === undefined ? {} : { retryAt }),
    ...(lasting === undefined ? {} : { lasting }),
    ...(passing === undefined ? {} : { passing }),
  };
}

/**
 * Builds a {@link ConsentReader}.
 *
 * Invariants:
 * - No cache. Each call reads the pull request again, so consent withdrawn a
 *   moment ago is seen by the next side effect.
 * - The author allowlist is applied before the command store is consulted
 *   and before the forge is asked who applied the label. It is applied to
 *   the author's stable account id; an author the forge reported without one
 *   is not trusted and no further read is made. A listed bot is the
 *   exception: the opt-in is read, and the commits are read only when that
 *   signal is present. A person's pull request never asks for either.
 * - Under `label`, who applied the label is read from the forge on every
 *   call, and only when the label is present. It is never taken from an event.
 * - A stop by `off` ends consent in every mode, until an opt-in that is known
 *   to be newer: the label set again, or a later `on`. A review request and a
 *   branch name have no time, so there only lifting the stop ends it.
 * - Where an account may opt in by its role in the repository, the role is
 *   read from the forge on every call too, for the one account that opted in.
 * - Every failure (forge error, rate limit, store error, stale command state)
 *   yields "no consent"; a rate limit keeps its reset time in `retryAt`.
 */
export function createConsentReader(deps: ConsentReaderDeps): ConsentReader {
  const { policy } = deps;
  return async (pr) => {
    let pull: PullRequest;
    try {
      pull = await deps.getPr(pr);
    } catch (err) {
      const failure = failureOf(err, "pull request");
      return after(evaluateConsent(policy, consentFactsFrom(failure.read), deps), failure);
    }
    const pullRead = readable(pull);
    const author = identified(pull.author);
    const authorTrusted = isTrustedAccount(deps, pull.author);
    const listed =
      author !== null &&
      !authorTrusted &&
      !isSelfAccount(deps, author) &&
      deps.isListedBotAuthor?.(author) === true;
    // A fork and a branch name ask nobody. Neither read is made.
    if (listed && (pull.headIsFork || policy.mode === "branch")) {
      return evaluateConsent(policy, consentFactsFrom(pullRead), deps);
    }
    if (policy.mode === "label" && (authorTrusted || listed)) {
      if (!pull.labels.includes(policy.label)) {
        return evaluateConsent(policy, consentFactsFrom(pullRead), deps);
      }
      const grant = await readLabelGrant(deps, pr, policy.label);
      const actor = grant.read.ok ? grant.read.value?.actor : null;
      const role = await readOptInRole(deps, pr, actor);
      const commits = listed ? await readBotCommits(deps, pull) : undefined;
      const read = role.failure?.read ?? grant.read;
      const decision = evaluateConsent(
        policy,
        consentFactsFrom(pullRead, undefined, read, commitsOf(commits)),
        role.ctx,
      );
      const since = grant.read.ok ? (grant.read.value?.at ?? null) : null;
      const failed = commits !== undefined && !commits.read.ok ? commits : (role.failure ?? grant);
      return after(await unlessStopped(deps, pr, decision, since), failed);
    }
    if (policy.mode === "reviewer" && listed) return readListedReviewer(deps, pr, pull);
    if (policy.mode !== "command" || (!authorTrusted && !listed)) {
      const decision = evaluateConsent(policy, consentFactsFrom(pullRead), deps);
      return unlessStopped(deps, pr, decision, null);
    }
    const command = await readCommandState(deps.commandStore, deps.threadKeyOf(pr));
    const record = command.ok && command.value?.state === "on" ? command.value : null;
    const actor = record === null ? null : { login: record.by, id: record.byId };
    const role = await readOptInRole(deps, pr, actor);
    // Commits are asked only while an `on` is on record. An absent command stays not opted in.
    const commits = listed && record !== null ? await readBotCommits(deps, pull) : undefined;
    const facts = consentFactsFrom(
      pullRead,
      role.failure?.read ?? command,
      undefined,
      commitsOf(commits),
    );
    const failed = commits !== undefined && !commits.read.ok ? commits : (role.failure ?? {});
    const decision = after(evaluateConsent(policy, facts, role.ctx), failed);
    return unlessStopped(deps, pr, decision, record?.at ?? null);
  };
}

/** The extra facts a listed-bot read produced, or nothing when that read was not made. */
function commitsOf(
  read: Awaited<ReturnType<typeof readBotCommits>> | undefined,
): ListedBotFacts | undefined {
  return read === undefined ? undefined : { botCommits: read.read };
}

/** `reviewer` consent for a listed bot: who asked, then the commits, and only when the bot was requested. */
async function readListedReviewer(
  deps: ConsentReaderDeps,
  pr: PrRef,
  pull: PullRequest,
): Promise<ConsentDecision> {
  const policy = deps.policy;
  const pullRead = readable(pull);
  const hail = pull.requestedReviewers.find((actor) => isSelfAccount(deps, actor));
  const hailId = identified(hail)?.id;
  if (hailId === undefined) return evaluateConsent(policy, consentFactsFrom(pullRead), deps);
  const review = await readReviewGrant(deps, pr, hailId);
  const commits = await readBotCommits(deps, pull);
  const actor = review.read.ok ? review.read.value?.actor : null;
  const role = await readOptInRole(deps, pr, actor);
  const facts = consentFactsFrom(pullRead, undefined, undefined, {
    reviewGrant: role.failure?.read ?? review.read,
    botCommits: commits.read,
  });
  const failed = !review.read.ok ? review : !commits.read.ok ? commits : (role.failure ?? {});
  const since = review.read.ok ? (review.read.value?.at ?? null) : null;
  const decision = evaluateConsent(policy, facts, role.ctx);
  return after(await unlessStopped(deps, pr, decision, since), failed);
}

/** The decision, unless a stop by `off` stands against an opt-in given at `since`. Asked only when consent is granted. */
async function unlessStopped(
  deps: ConsentReaderDeps,
  pr: PrRef,
  decision: ConsentDecision,
  since: string | null,
): Promise<ConsentDecision> {
  if (!decision.granted) return decision;
  try {
    const stops = await deps.stopsOf(pr);
    if (stops.every((stop) => isOutlived(stop, since))) return decision;
    return { ...decision, granted: false, reason: "opted-out" };
  } catch {
    const detail = "the stops by comment could not be read";
    return { ...decision, granted: false, reason: "unreadable", detail };
  }
}

/** The context with what the forge says now about the account that opted in, or why that could not be read. */
async function readOptInRole(
  deps: ConsentReaderDeps,
  pr: PrRef,
  actor: Actor | null | undefined,
): Promise<{ readonly ctx: ConsentContext; readonly failure?: Failure }> {
  try {
    return { ctx: await withOptInByRole<ConsentContext>(deps, deps.optInByRole, pr.repo, actor) };
  } catch (err) {
    return { ctx: deps, failure: failureOf(err, "role of the account that opted in") };
  }
}

async function readLabelGrant(
  deps: ConsentReaderDeps,
  pr: PrRef,
  label: string,
): Promise<Omit<Failure, "read"> & { readonly read: Readable<ConsentGrant | null> }> {
  if (deps.labelAppliedBy === undefined) {
    return { read: unreadable("unreadable", "label grant: the forge cannot say who applied it") };
  }
  try {
    return { read: readable(await deps.labelAppliedBy({ kind: "pr", ...pr }, label)) };
  } catch (err) {
    return failureOf(err, "label grant");
  }
}

async function readReviewGrant(
  deps: ConsentReaderDeps,
  pr: PrRef,
  accountId: string,
): Promise<Omit<Failure, "read"> & { readonly read: Readable<ConsentGrant | null> }> {
  if (deps.reviewRequestedBy === undefined) {
    return {
      read: unreadable("unreadable", "review grant: the forge cannot say who requested it"),
    };
  }
  try {
    return { read: readable(await deps.reviewRequestedBy({ kind: "pr", ...pr }, accountId)) };
  } catch (err) {
    return failureOf(err, "review grant");
  }
}

/** True when every commit is linked to the listed bot and to nobody else. A missing link is foreign. */
async function readBotCommits(
  deps: ConsentReaderDeps,
  pull: PullRequest,
): Promise<Omit<Failure, "read"> & { readonly read: Readable<boolean> }> {
  if (deps.commitsOf === undefined) {
    return { read: unreadable("unreadable", "commits: the forge cannot list them") };
  }
  try {
    const botId = identified(pull.author)?.id ?? "";
    const commits = await deps.commitsOf(pull);
    const onlyBot = commits.every(
      (commit) => commit.accountIds.length > 0 && commit.accountIds.every((id) => id === botId),
    );
    return { read: readable(onlyBot) };
  } catch (err) {
    return failureOf(err, "commits");
  }
}

async function readCommandState(
  store: CommandConsentStore | undefined,
  threadKey: string,
): Promise<Readable<CommandConsentRecord | null>> {
  if (store === undefined) return unreadable("unreadable", "command store: not configured");
  try {
    const entry = await store.get(threadKey);
    if (entry.stale) return unreadable("unreadable", "command store: refresh in progress");
    return readable(entry.record);
  } catch {
    return unreadable("unreadable", "command store: error");
  }
}

/** Result of {@link withConsent}: the effect's value, or the decision that withheld it. */
export type ConsentGuarded<T> =
  | { readonly ran: true; readonly value: T }
  | { readonly ran: false; readonly decision: ConsentDecision };

/**
 * Check-then-act for one side effect: reads consent now and runs `effect`
 * only if it is granted. Wrap each side effect separately; one check does not
 * cover two effects.
 */
export async function withConsent<T>(
  read: ConsentReader,
  pr: PrRef,
  effect: () => Promise<T>,
): Promise<ConsentGuarded<T>> {
  const decision = await read(pr);
  if (!decision.granted) return { ran: false, decision };
  return { ran: true, value: await effect() };
}

/** What a command-consent refresh needs. */
export interface CommandRefreshDeps extends ConsentContext {
  readonly policy: ConsentPolicy;
  readonly store: CommandConsentStore;
  /** Every comment of the pull request, oldest first, or a thrown `HostError` (`Comments.list`). */
  listComments(target: Target): Promise<Comment[]>;
  threadKeyOf(pr: PrRef): string;
  /** See {@link OptInByRole}. */
  readonly optInByRole?: OptInByRole;
  /** Says why a comment did not count. */
  readonly log?: Pick<Logger, "event">;
  /** Told of each `on` that gives no consent although its author may opt in. */
  readonly onRefused?: (commentId: string, reason: UnsureText) => Promise<void>;
}

/**
 * The context in which the authors of consent commands may opt in when their
 * role says so, and so may the author of the comment behind the command on
 * record, who can take an `off` back by editing it. Each is asked about once.
 *
 * Invariant: a role that the forge will never tell gives no right to say
 * `on`, but it may have been the right to say `off`: then this throws and
 * consent stays closed. A failure that can pass throws for both.
 */
export async function withCommanders(
  context: ConsentContext,
  optInByRole: OptInByRole | undefined,
  policy: CommandPolicy,
  pr: PrRef,
  comments: readonly Comment[],
  before: CommandConsentRecord | null,
): Promise<ConsentContext> {
  let ctx = context;
  const refused = new Set<string>();
  const ask: OptInByRole = async (repo, actor) => {
    if (refused.has(actor.id) || !(await optInByRole?.(repo, actor))) {
      refused.add(actor.id);
      return false;
    }
    return true;
  };
  for (const { id, author, body } of optInByRole === undefined ? [] : comments) {
    const says = commandIn(policy, body);
    if (says === null && id !== before?.commentId) continue;
    try {
      ctx = await withOptInByRole(ctx, ask, pr.repo, author);
    } catch (error) {
      if (says === "off" || !isHostError(error) || error.retryClass !== "fatal") throw error;
    }
  }
  return ctx;
}

/** An `off` that `comments` leave standing. See {@link standingOff}. */
export interface StandingOff {
  readonly comment: Comment;
  /** It rests on a role that could not be read. */
  readonly unsure: boolean;
}

/**
 * The `off` that the comments leave standing under consent by command, or
 * null. For whoever is about to act and has just read the whole list: the
 * event of a comment may be late, so the state on record may be older.
 *
 * Invariants:
 * - The same accounts count as when the event of a comment is handled, those
 *   that may opt in by their role too. Nothing is stored.
 * - While a role cannot be read, an `off` of that account counts and an `on`
 *   does not. The answer is `unsure` then, whatever the failure was.
 */
export async function standingOff(
  deps: ConsentContext & Pick<CommandRefreshDeps, "optInByRole">,
  policy: CommandPolicy,
  pr: PrRef,
  threadKey: string,
  comments: readonly Comment[],
): Promise<StandingOff | null> {
  const { optInByRole } = deps;
  const unread = new Set<string>();
  const ask: OptInByRole | undefined =
    optInByRole === undefined
      ? undefined
      : (repo, actor) =>
          optInByRole(repo, actor).catch(() => {
            unread.add(actor.id);
            return false;
          });
  const ctx = await withCommanders(deps, ask, policy, pr, comments, null);
  const { record } = deriveCommandConsent(policy, threadKey, comments, ctx);
  const since = record === null ? Number.NEGATIVE_INFINITY : Date.parse(record.at);
  const byUnread = (state: "on" | "off"): Comment[] =>
    comments.filter(
      (comment) =>
        comment.author.id !== undefined &&
        unread.has(comment.author.id) &&
        commandIn(policy, comment.body) === state &&
        // An `off` at the same time as the `on` wins.
        !(Date.parse(countsFrom(comment, state)) < since),
    );
  if (record?.state === "off") {
    const comment = comments.find(({ id }) => id === record.commentId);
    return comment === undefined ? null : { comment, unsure: byUnread("on").length > 0 };
  }
  const comment = byUnread("off").at(-1);
  return comment === undefined ? null : { comment, unsure: true };
}

/** Whether the `off` on record goes on standing although the comments do not say it any more. Pure. */
function offStands(
  before: CommandConsentRecord,
  found: CommandConsentRecord | null,
  comments: readonly Comment[],
  ctx: ConsentContext,
): boolean {
  if (before.state !== "off" || found?.state === "off") return false;
  if (found !== null && Date.parse(found.at) > Date.parse(before.at)) return false;
  const comment = comments.find(({ id }) => id === before.commentId);
  return comment === undefined || unsureText(comment, ctx) !== null;
}

/**
 * Recomputes the stored `command` consent of a pull request from its comments.
 * Run it when a comment is created, edited or deleted on a pull request whose
 * policy is `command`. Returns the record now in force, or null.
 *
 * The entry is marked stale before the comments are read and cleared only by
 * the final write, so if the read fails (the error is rethrown for the job's
 * retry policy) consent stays closed until a later refresh succeeds. Under
 * any other policy this does nothing. With `optInByRole` the forge is asked
 * once about each account that wrote a consent command and is not listed.
 *
 * Invariant: an `off` that Hail has on record ends only by a newer `on`, or
 * when its comment is still there and was surely changed by a trusted account
 * ({@link unsureText}). Otherwise anybody with write access could bring an
 * older `on` back by editing or deleting the comment that stopped Hail.
 *
 * @throws {TransientError} when a newer refresh began meanwhile. Nothing was
 * stored, and the job is retried on what the comments say then.
 */
export async function refreshCommandConsent(
  deps: CommandRefreshDeps,
  pr: PrRef,
): Promise<CommandConsentRecord | null> {
  if (deps.policy.mode !== "command") return null;
  const threadKey = deps.threadKeyOf(pr);
  const generation = await deps.store.markStale(threadKey);
  const comments = await deps.listComments({ kind: "pr", ...pr });
  const before = (await deps.store.get(threadKey)).record;
  const { policy, optInByRole } = deps;
  const ctx = await withCommanders(deps, optInByRole, policy, pr, comments, before);
  const { record: found, refused } = deriveCommandConsent(deps.policy, threadKey, comments, ctx);
  for (const { commentId, reason } of refused) {
    deps.log?.event("consent.on-refused", { comment: commentId, reason });
    await deps.onRefused?.(commentId, reason);
  }
  const record = before !== null && offStands(before, found, comments, ctx) ? before : found;
  if (record !== null && record !== found) {
    deps.log?.event("consent.off-kept", { comment: record.commentId });
  }
  if (!(await deps.store.set(threadKey, record, generation))) {
    throw new TransientError("a newer consent refresh began while this one ran");
  }
  return record;
}
