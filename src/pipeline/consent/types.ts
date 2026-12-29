import type { Actor, ConsentGrant, ConsentMode } from "../../forge/types.js";
import type { IsoTime, PullRequest, RepoRef } from "../../forge/types.js";
import type { ConsentState, Readable } from "../types.js";
import { readable, unreadable } from "../types.js";

/**
 * Why a consent decision came out as it did. Stable lowercase codes.
 *
 * - `granted`: the opt-in was positively observed and the author is trusted.
 * - `author-untrusted`: the author is not on the allowlist; nothing else was looked at.
 * - `not-opted-in`: the policy's signal is absent.
 * - `foreign-commit`: a listed bot's pull request has an opt-in signal, and a
 *   commit is not the listed bot's and not Hail's by exact id, or a change of
 *   the branch is not one that opt-in allows. The opt-in does not count while
 *   that stands. A fork and a branch name stay `not-opted-in`.
 * - `granter-untrusted`: `label` mode, the label is present, and the account
 *   that applied it may not opt a pull request in (or is the bot, or the
 *   forge named nobody). A label is not consent by existing.
 * - `opted-out`: a person who may do so commented the `off` tag, and no later opt-in answered it.
 * - `unreadable` / `rate-limited`: a needed fact could not be read; consent is treated as absent.
 * - `policy-invalid`: the policy itself cannot be evaluated (empty label, bad
 *   pattern, unknown mode), or the bot's own account id is not configured
 *   where the mode has to recognise the bot.
 */
export type ConsentReason =
  | "granted"
  | "author-untrusted"
  | "not-opted-in"
  | "foreign-commit"
  | "granter-untrusted"
  | "opted-out"
  | "unreadable"
  | "rate-limited"
  | "policy-invalid";

/**
 * The answer to "may Hail act on this pull request right now?".
 * `granted` is true only for reason `granted`, which also implies
 * `authorTrusted`; every other reason, including every failure to read, is a "no".
 * A decision is valid only for a side effect performed right after it.
 */
export interface ConsentDecision {
  readonly mode: ConsentMode;
  readonly granted: boolean;
  /**
   * True when Hail may work for this author: a trusted person, or a bot
   * listed for that one purpose. A listed bot is not a trusted author.
   */
  readonly authorTrusted: boolean;
  /** The author is a listed bot. Set on every decision about that pull request. */
  readonly listedBot?: true;
  /** Hail built the pull request from an issue. Set on every decision about it. */
  readonly ownBuild?: true;
  /**
   * Set with `ownBuild` and the reason `foreign-commit`: the head that was
   * judged, and the account id behind the newest change that the opt-in does
   * not allow. Null: the code host named nobody, or the list of changes
   * itself cannot be followed; `detail` says which.
   */
  readonly foreign?: { readonly head: string; readonly by: string | null };
  readonly reason: ConsentReason;
  /** Host-written detail for logs. Never contains untrusted text. */
  readonly detail?: string;
  /** Set for `rate-limited` when the forge stated a reset time. */
  readonly retryAt?: Date;
  /** Set for `unreadable` when the forge gave an answer that will be the same next time (forbidden, not found). */
  readonly lasting?: true;
  /** Set for `unreadable` when the forge failed for the moment (a timeout, a server error). */
  readonly passing?: true;
}

/**
 * The stored opt-in state of one pull request under `command` consent: the
 * newest command a trusted author issued. The account `byId` is re-checked
 * against the allowlist on every evaluation, so removing someone from the
 * allowlist also withdraws the consent they gave.
 */
export interface CommandConsentRecord {
  readonly threadKey: string;
  readonly state: "on" | "off";
  /** Login of the account that issued the command, as it was then. For people reading logs; never compared. */
  readonly by: string;
  /** Stable account id of that account. The only thing the re-check compares; a record without one grants nothing. */
  readonly byId: string;
  readonly commentId: string;
  /** When the comment was created, as the forge reported it. */
  readonly at: IsoTime;
}

/** What the store holds for one thread. `stale: true` means a refresh started and has not finished. */
export interface CommandConsentEntry {
  readonly record: CommandConsentRecord | null;
  readonly stale: boolean;
}

/**
 * Durable state for `command` consent. Rows live in Postgres (one row per
 * thread key and write mode: record columns plus a `stale` flag); an in-memory fake exists
 * for tests.
 *
 * Invariant: between `markStale` and the next `set`, `get` reports
 * `stale: true`, and a stale entry is read as "consent unreadable". A refresh
 * that fails half-way therefore leaves consent closed, never left over.
 *
 * Invariant: only the newest refresh may write. `markStale` opens a new
 * generation and `set` applies only under the current one, so a slow refresh
 * cannot put back an older `on` after a newer one found `off`. The comment's
 * time could not decide this: a trusted person who edits the newest command out
 * of a comment legitimately brings an older one back.
 */
export interface CommandConsentStore {
  /** The entry for a thread; `{ record: null, stale: false }` when nothing is stored. */
  get(threadKey: string): Promise<CommandConsentEntry>;
  /** Begins a refresh: marks the entry stale and returns the refresh's generation, which outdates every earlier one. */
  markStale(threadKey: string): Promise<number>;
  /**
   * Stores the result of a completed refresh (null: no command in force) and
   * clears `stale`. @returns false, with nothing changed, when `generation`
   * is not the newest: a later refresh began and its answer is the one that counts.
   */
  set(threadKey: string, record: CommandConsentRecord | null, generation: number): Promise<boolean>;
}

/**
 * The facts a consent decision is made from, each with its own readability.
 * A mode reads only the facts it needs; the others may be left unreadable.
 * Every value here was read from the forge or the store just now, never taken
 * from an event payload.
 */
export interface ConsentFacts {
  /** The pull request's author as the forge reported it. Needed by every mode. An author without a stable id is not trusted. */
  readonly author: Readable<Actor>;
  readonly labels: Readable<readonly string[]>;
  /**
   * Who applied the consent label, read from the forge. Null: the forge
   * named nobody. Needed by `label` mode only, and only when the label is
   * present; unreadable means no consent.
   */
  readonly labelGrant: Readable<ConsentGrant | null>;
  readonly requestedReviewers: Readable<readonly Actor[]>;
  readonly headBranch: Readable<string>;
  readonly command: Readable<CommandConsentRecord | null>;
  /** True when the head is in a fork. Set from a pull request that was read. */
  readonly headIsFork?: boolean;
  /**
   * Whether the commits, and the changes of the branch, let a listed bot's
   * opt-in count. Read only for a listed bot, and only when an opt-in signal
   * is present. False is `foreign-commit`. A host that cannot list the
   * changes leaves this unreadable.
   */
  readonly botCommits?: Readable<boolean>;
  /**
   * Who requested the bot as a reviewer, for a listed bot under `reviewer`.
   * Absent when that question was not asked.
   */
  readonly reviewGrant?: Readable<ConsentGrant | null>;
}

/** An account the forge identified by its stable id. */
export type IdentifiedActor = Actor & { readonly id: string };

/**
 * The identity questions consent asks. Every one is answered on the forge's
 * stable account id; no login is ever compared. The functions must be pure.
 */
export interface ConsentContext {
  /**
   * True when the account is on the installation's trusted-author allowlist,
   * decided on `actor.id`. Never called for an account without an id: such
   * an account is not trusted.
   */
  isTrustedAuthor(actor: IdentifiedActor): boolean;
  /**
   * Stable account ids of the bot's own accounts (bot and operator identity).
   * The bot's own comments are never commands and the bot never opts a pull
   * request in. Required: with no id here the bot cannot be recognised, and
   * every mode that has to recognise it (`label`, `reviewer`, `command`)
   * answers "no consent".
   */
  readonly selfAccountIds: readonly string[];
  /**
   * True when the account holds, now, the role required to opt a pull request
   * in, decided on `actor.id`. When the installation supplies no role check,
   * the allowlist answers: the account must be a trusted author. Either way
   * the bot's own account never opts a pull request in.
   */
  mayOptIn?(actor: IdentifiedActor): boolean;
  /**
   * True when the account is listed in `trust.bot_authors`, by stable id.
   * Such an account is not a trusted author. Absent or false: nothing changes.
   */
  isListedBotAuthor?(actor: IdentifiedActor): boolean;
}

/**
 * Asks the forge whether the account may opt in by its role in the
 * repository. Supplied only when the operator switched that on.
 *
 * Invariant: a failed read throws. It is never "no" and never "yes".
 */
export type OptInByRole = (repo: RepoRef, actor: IdentifiedActor) => Promise<boolean>;

/**
 * Whether the account may opt a pull request in without asking the forge:
 * identified by id, not the bot, and allowed by the installation's own list.
 */
export function mayOptIn(ctx: ConsentContext, actor: Actor | null | undefined): boolean {
  const known = identified(actor);
  if (known === null || isSelfAccount(ctx, known)) return false;
  return ctx.mayOptIn === undefined ? ctx.isTrustedAuthor(known) : ctx.mayOptIn(known);
}

/**
 * The context in which `actor` may opt in as well, when its role in the
 * repository says so; otherwise the context as it was. The author allowlist
 * is not touched: a role lets nobody's own pull request in.
 *
 * Invariant: the forge is asked only about an identified account that is not
 * the bot and may not opt in already.
 *
 * @throws what the lookup throws.
 */
export async function withOptInByRole<T extends ConsentContext>(
  ctx: T,
  byRole: OptInByRole | undefined,
  repo: RepoRef,
  actor: Actor | null | undefined,
): Promise<T> {
  const known = identified(actor);
  if (byRole === undefined || known === null || isSelfAccount(ctx, known)) return ctx;
  if (mayOptIn(ctx, known) || !(await byRole(repo, known))) return ctx;
  return { ...ctx, mayOptIn: (other) => other.id === known.id || mayOptIn(ctx, other) };
}

/** The actor with its stable id, or null when the forge reported none (or a blank one). */
export function identified(actor: Actor | null | undefined): IdentifiedActor | null {
  if (actor === null || actor === undefined) return null;
  const id = actor.id;
  return typeof id === "string" && id !== "" ? { ...actor, id } : null;
}

/** The bot's configured account ids, without blanks. Empty: the bot cannot be recognised. */
export function selfIds(ctx: ConsentContext): readonly string[] {
  return ctx.selfAccountIds.filter((id) => typeof id === "string" && id !== "");
}

/**
 * True when the account is one of the bot's own, by stable id. An account
 * without an id is not recognised; callers that need "is certainly not the
 * bot" must check {@link identified} first.
 */
export function isSelfAccount(ctx: ConsentContext, actor: Actor | null | undefined): boolean {
  const known = identified(actor);
  return known !== null && selfIds(ctx).includes(known.id);
}

/**
 * True when the account is identified by id, is not the bot and is on the
 * allowlist. The one way consent asks "is this account trusted".
 */
export function isTrustedAccount(ctx: ConsentContext, actor: Actor | null | undefined): boolean {
  const known = identified(actor);
  if (known === null || selfIds(ctx).includes(known.id)) return false;
  return ctx.isTrustedAuthor(known);
}

const NOT_READ = unreadable("unreadable", "not read");

/** Facts a listed-bot read adds. Omitted for a person, so that read is not asked. */
export interface ListedBotFacts {
  readonly botCommits?: Readable<boolean>;
  readonly reviewGrant?: Readable<ConsentGrant | null>;
}

/**
 * Builds consent facts from a pull request that was just read. Pass the
 * `command` and `labelGrant` facts separately; each defaults to unreadable,
 * so that `command` consent cannot be granted by forgetting to read the
 * store, nor `label` consent by forgetting to ask who applied the label.
 */
export function consentFactsFrom(
  pr: Readable<PullRequest>,
  command: Readable<CommandConsentRecord | null> = NOT_READ,
  labelGrant: Readable<ConsentGrant | null> = NOT_READ,
  extras?: ListedBotFacts,
): ConsentFacts {
  if (!pr.ok) {
    return {
      author: pr,
      labels: pr,
      labelGrant: pr,
      requestedReviewers: pr,
      headBranch: pr,
      command,
    };
  }
  return {
    author: readable(pr.value.author),
    labels: readable(pr.value.labels),
    labelGrant,
    requestedReviewers: readable(pr.value.requestedReviewers),
    headBranch: readable(pr.value.headBranch),
    command,
    headIsFork: pr.value.headIsFork,
    ...(extras?.botCommits === undefined ? {} : { botCommits: extras.botCommits }),
    ...(extras?.reviewGrant === undefined ? {} : { reviewGrant: extras.reviewGrant }),
  };
}

/**
 * Whether a checkout's own configuration may be trusted. The pull request of a
 * listed bot or of Hail itself never qualifies, and neither does a fork.
 */
export function repoContentTrusted(
  consent: Pick<ConsentDecision, "authorTrusted" | "listedBot" | "ownBuild">,
  headIsFork = false,
): boolean {
  const byMachine = consent.listedBot === true || consent.ownBuild === true;
  return consent.authorTrusted && !byMachine && !headIsFork;
}

/** The snapshot form of a decision. The refusal of a listed bot's or an own pull request keeps its sentence. */
export function toConsentState(decision: ConsentDecision): ConsentState {
  const note =
    (decision.listedBot === true || decision.ownBuild === true) &&
    !decision.granted &&
    decision.detail !== undefined
      ? decision.detail
      : undefined;
  return {
    granted: decision.granted,
    authorTrusted: decision.authorTrusted,
    ...(decision.listedBot === true ? { listedBot: true } : {}),
    ...(note === undefined ? {} : { note }),
  };
}

/**
 * The `PrSnapshot.consent` field for a decision. A decision that failed to
 * read stays unreadable, so the gate applies the consent predicate's
 * `onUnreadable` rule instead of mistaking "could not read" for "absent".
 */
export function toReadableConsent(decision: ConsentDecision): Readable<ConsentState> {
  if (decision.reason === "unreadable" || decision.reason === "rate-limited") {
    return unreadable(decision.reason, decision.detail);
  }
  return readable(toConsentState(decision));
}
