import type { Decision } from "../../authz/types.js";
import type { HoldActor, HoldRecord } from "../../core/types.js";
import type { Comment } from "../../forge/types.js";
import { countsFrom, isStopId, isStopOf, isTrustedAccount, stopIdOf } from "../consent/index.js";

import { commandFactsReader, commandsIn, judgeCommand } from "./commandRead.js";
import type { CommandName } from "./commandRead.js";
import type { Scope } from "./common.js";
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

const nobody = { ok: true, value: null } as const;

/** Since when an `off` counts: from its last edit, so that an edit into `off` stops, too. Pure. */
export function offSaidAt(comment: Comment): Date | null {
  const at = new Date(countsFrom(comment, "off"));
  return Number.isNaN(at.getTime()) ? null : at;
}

/**
 * The `off` comments that count and are not on record. `comments` must be the
 * whole list, read just now. With `event`, only that comment is looked at, as
 * for its event; without it, comments older than the opt-in are left out,
 * because giving the opt-in again lifts what was said before.
 *
 * Invariants:
 * - `judgeCommand` decides who may stop, as for every command. A role that
 *   cannot be read counts for `off` and never for `on`.
 * - The order of the comments decides, not the order their events arrive in:
 *   an `off` that a later `on` answered is not due. An `off` counts from its
 *   edit, an `on` from its creation, and of two at one time `off` wins.
 * - A stop that was recorded and lifted is due again only when its comment
 *   was edited after that.
 * - Under consent by command the `off` of a trusted author is the consent
 *   module's (`deriveCommandConsent`) and not repeated here.
 */
export async function stopsDue(
  deps: Pick<HandlerDeps, "holds" | "optIns" | "permissions" | "self">,
  scope: Pick<Scope, "repo" | "settings">,
  threadKey: string,
  comments: readonly Comment[],
  event?: string,
): Promise<DueStop[]> {
  const { settings, repo } = scope;
  const own = deps.self(repo.forgeId).accountIds;
  const says = (comment: Comment, name: CommandName): boolean =>
    commandsIn(comment.body, settings).includes(name);
  const byConsent = ({ author }: Comment): boolean =>
    settings.consent.mode === "command" && isTrustedAccount(settings.consentContext, author);
  const asking = comments.filter(
    (comment) =>
      (event === undefined || comment.id === event) &&
      !(comment.author.id !== undefined && own.includes(comment.author.id)) &&
      !byConsent(comment) &&
      says(comment, "off"),
  );
  if (asking.length === 0) return [];

  const known = (await deps.holds.history(threadKey)).filter(({ id }) => isStopId(id));
  const optIn = event === undefined ? await deps.optIns.get(threadKey) : null;
  const since = optIn === null ? Number.NEGATIVE_INFINITY : Date.parse(optIn.at);
  const factsOf = commandFactsReader(deps, scope);
  const due: DueStop[] = [];
  for (const comment of asking) {
    const saidAt = offSaidAt(comment);
    const at = saidAt?.getTime() ?? Number.POSITIVE_INFINITY;
    const before = known.filter(({ id }) => isStopOf(id, comment.id));
    const recorded = before.some((stop) => saidAt === null || (stop.saidAt?.getTime() ?? at) >= at);
    if (recorded || at < since) continue;
    const decision = judgeCommand("off", comment, await factsOf(comment), nobody, settings);
    const unsure = !decision.allowed && decision.reason === "role-unreadable";
    if (!decision.allowed && !unsure) continue;
    const id = stopIdOf(comment.id, saidAt, before.length > 0);
    due.push({ comment, id, saidAt, decision, unsure });
  }
  if (due.length === 0) return [];

  let on = Number.NEGATIVE_INFINITY;
  for (const comment of comments) {
    if (!says(comment, "on") || says(comment, "off")) continue;
    const counts =
      byConsent(comment) ||
      judgeCommand("on", comment, await factsOf(comment), nobody, settings).allowed;
    const at = Date.parse(comment.createdAt);
    if (counts && at > on) on = at;
  }
  return due.filter(({ saidAt }) => saidAt === null || saidAt.getTime() >= on);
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
