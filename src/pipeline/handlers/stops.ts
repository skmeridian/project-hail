import type { Decision } from "../../authz/types.js";
import type { HoldActor, HoldRecord } from "../../core/types.js";
import type { Comment } from "../../forge/types.js";
import { mentionsTag } from "../../util/tags.js";
import {
  countsFrom,
  isStopId,
  isStopOf,
  mayOptIn,
  standingOff,
  stopIdOf,
  withOptInByRole,
} from "../consent/index.js";

import { commandFactsReader, commandsIn, judgeCommand } from "./commandRead.js";
import type { CommandName } from "./commandRead.js";
import { isAnswered, noteAnswer } from "./commandTime.js";
import type { Scope } from "./common.js";
import type { StandingOff } from "../consent/index.js";
import type { HandlerDeps } from "./deps.js";

/** The recorded reason of a stop whose author's role could not be read. */
export const UNSURE_STOP = "off by command, role not read";

/** An `off` that counts and is not on record yet. */
export interface DueStop {
  readonly comment: Comment;
  readonly id: string;
  readonly saidAt: Date | null;
  readonly decision: Decision;
  /** Its author's role could not be read. It counts all the same: a stop fails closed. */
  readonly unsure: boolean;
}

/** What finding a stop needs of the handler's dependencies. */
export type StopDeps = Pick<HandlerDeps, "effects" | "holds" | "optIns" | "self">;

const nobody = { ok: true, value: null } as const;

/** Since when an `off` counts: from its last edit, so that an edit into `off` stops, too. Pure. */
export function offSaidAt(comment: Comment): Date | null {
  const at = new Date(countsFrom(comment, "off"));
  return Number.isNaN(at.getTime()) ? null : at;
}

/**
 * Whether the `off` of this comment is the consent module's: consent is given
 * by command, and its author may opt in, by the list or by its role. So it is
 * while that role cannot be read: the module waits for it then.
 */
async function byConsent(
  { repo, settings }: Pick<Scope, "repo" | "settings">,
  { author }: Comment,
): Promise<boolean> {
  const { consent, consentContext, optInByRole } = settings;
  if (consent.mode !== "command") return false;
  try {
    return mayOptIn(await withOptInByRole(consentContext, optInByRole, repo, author), author);
  } catch {
    return true;
  }
}

/**
 * The `off` comments that count and are not on record. `comments` must be the
 * whole list, read just now. With `event`, only that comment is looked at, as
 * for its event; without it, comments older than the opt-in are left out,
 * because giving the opt-in again lifts what was said before. That needs a
 * time of the opt-in which the code host stated: Hail's own clock is later
 * than the opt-in, and an `off` in between would be lost.
 *
 * Invariants:
 * - `judgeCommand` decides who may stop, as for every command. A role that
 *   cannot be read counts for `off` and never for `on`.
 * - The order of the comments decides, not the order their events arrive in,
 *   by the same rule as for `hold` and `unhold`: an `off` that is older than
 *   the newest `on` that was allowed is not due (`isAnswered`). An `off` counts
 *   from its edit, an `on` from its creation, and of two at one time `off` wins.
 * - A stop that was recorded and lifted is due again only when its comment
 *   was edited after that.
 * - Under consent by command the `off` of an account that may opt in is the
 *   consent module's and not repeated here.
 */
export async function stopsDue(
  deps: StopDeps,
  scope: Pick<Scope, "permissions" | "repo" | "settings">,
  threadKey: string,
  comments: readonly Comment[],
  event?: string,
): Promise<DueStop[]> {
  const { settings, repo } = scope;
  const own = deps.self(repo.forgeId).accountIds;
  const says = (comment: Comment, name: CommandName): boolean =>
    commandsIn(comment.body, settings).includes(name);
  const asking = comments.filter(
    (comment) =>
      (event === undefined || comment.id === event) &&
      !(comment.author.id !== undefined && own.includes(comment.author.id)) &&
      says(comment, "off"),
  );
  if (asking.length === 0) return [];

  const known = (await deps.holds.history(threadKey)).filter(({ id }) => isStopId(id));
  const optIn = event === undefined ? await deps.optIns.get(threadKey) : null;
  const since = optIn?.stated !== true ? Number.NEGATIVE_INFINITY : Date.parse(optIn.at);
  const factsOf = commandFactsReader(scope);
  const due: DueStop[] = [];
  for (const comment of asking) {
    if (await byConsent(scope, comment)) continue;
    const saidAt = offSaidAt(comment);
    const at = saidAt?.getTime() ?? Number.POSITIVE_INFINITY;
    const before = known.filter(({ id }) => isStopOf(id, comment.id));
    const recorded = before.some((stop) => saidAt === null || (stop.saidAt?.getTime() ?? at) >= at);
    if (recorded || at < since || (await isAnswered(deps, threadKey, "on", saidAt))) continue;
    const decision = judgeCommand("off", comment, await factsOf(comment), nobody, settings);
    const unsure = !decision.allowed && decision.reason === "role-unreadable";
    if (!decision.allowed && !unsure) continue;
    const id = stopIdOf(comment.id, saidAt, before.length > 0);
    due.push({ comment, id, saidAt, decision, unsure });
  }
  return due;
}

/**
 * The comments that say `off` with effect and that nobody acted on: by a role
 * holder in every kind of consent, and by an account that may opt in under
 * consent by command. For whoever is about to act and has just read the
 * comments. `unsure`: a role behind it could not be read, so it only waits.
 */
export async function unansweredOffs(
  deps: StopDeps,
  scope: Pick<Scope, "permissions" | "pr" | "repo" | "settings">,
  threadKey: string,
  comments: readonly Comment[],
): Promise<(DueStop | StandingOff)[]> {
  const { consent, consentContext, optInByRole } = scope.settings;
  const due = await stopsDue(deps, scope, threadKey, comments);
  if (consent.mode !== "command") return due;
  const who = { ...consentContext, ...(optInByRole === undefined ? {} : { optInByRole }) };
  const off = await standingOff(who, consent, scope.pr, threadKey, comments);
  return off === null ? due : [...due, off];
}

/**
 * Whether an `off` stops the pull request that an `on` in `comment` could
 * lift: one on record, or one whose event has not been handled yet. Asks the
 * code host only about a comment that says `on` where that gives no consent.
 */
export async function stopToLift(
  deps: StopDeps,
  scope: Pick<Scope, "host" | "permissions" | "pr" | "repo" | "settings">,
  threadKey: string,
  comment: Comment,
): Promise<boolean> {
  const { consent, tags } = scope.settings;
  if (consent.mode === "command" || !mentionsTag(comment.body, tags.on)) return false;
  if ((await activeStops(deps, threadKey)).length > 0) return true;
  const comments = await scope.host.comments.list({ kind: "pr", ...scope.pr });
  return (await stopsDue(deps, scope, threadKey, comments)).length > 0;
}

/** Records a stop, once per id. */
export async function placeStop(
  deps: Pick<HandlerDeps, "holds">,
  threadKey: string,
  { id, comment, saidAt, unsure }: DueStop,
): Promise<void> {
  const by = { id: comment.author.id ?? "", login: comment.author.login };
  await deps.holds.place(threadKey, id, unsure ? UNSURE_STOP : "off by command", by, saidAt);
}

/** The stops in force. Throws when they cannot be read. */
export async function activeStops(
  deps: Pick<HandlerDeps, "holds">,
  threadKey: string,
): Promise<HoldRecord[]> {
  return (await deps.holds.active(threadKey)).filter(({ id }) => isStopId(id));
}

/**
 * Lifts the stops that were asked for before `before`, or all of them. One
 * whose time is not known is lifted as well: nothing else could ever lift it.
 */
export async function liftStops(
  deps: Pick<HandlerDeps, "holds">,
  threadKey: string,
  before: Date | null,
  by: HoldActor,
): Promise<void> {
  for (const { id, saidAt } of await activeStops(deps, threadKey)) {
    if (before !== null && saidAt !== null && saidAt.getTime() >= before.getTime()) continue;
    await deps.holds.lift(threadKey, id, by);
  }
}

/** An allowed `on` that was written at `at`: remembers it, and lifts what was said before it. */
export async function answerStops(
  deps: Pick<HandlerDeps, "effects" | "holds">,
  threadKey: string,
  at: Date,
  by: HoldActor,
): Promise<void> {
  await noteAnswer(deps, threadKey, "on", at);
  await liftStops(deps, threadKey, at, by);
}
