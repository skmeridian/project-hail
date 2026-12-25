import type { PullRequest } from "../../forge/types.js";
import { holdWords } from "../../util/holdTag.js";
import type { HoldMark } from "../../util/holdTag.js";
import { tagHint } from "../notices.js";
import { bodyHolds } from "../trust.js";
import type { Scope } from "./common.js";
import type { HandlerDeps } from "./deps.js";

/** The holds in force on a pull request, by where they stand. */
export interface HoldsInForce {
  /** The holds placed by command, from the hold store. */
  readonly byCommand: readonly { readonly id: string; readonly reason: string }[];
  /** The holds in the description, with their lines. The reasons are untrusted text. */
  readonly inBody: readonly HoldMark[];
}

/**
 * Reads every hold in force: those placed by command and those written in the
 * description. The gate and the fixer both ask here, so what holds the merge
 * also holds the fixer.
 *
 * Invariant: fails closed. A store that cannot be read throws. `pull` must
 * have been read just now.
 */
export async function holdsInForce(
  deps: Pick<HandlerDeps, "holds">,
  scope: Pick<Scope, "settings">,
  threadKey: string,
  pull: Pick<PullRequest, "body">,
): Promise<HoldsInForce> {
  const placed = await deps.holds.active(threadKey);
  return {
    byCommand: placed.map(({ id, reason }) => ({ id, reason })),
    inBody: bodyHolds(pull.body, scope.settings.holdMarker),
  };
}

const MAX_PLACES = 5;

function listed(places: readonly string[]): string {
  const more = places.length - MAX_PLACES;
  return [...places.slice(0, MAX_PLACES), ...(more > 0 ? [`${String(more)} more`] : [])].join(", ");
}

/**
 * Where the holds stand and how to lift each, one sentence per place. Pure.
 *
 * Invariant: no reason is repeated and nobody is named; only line numbers and
 * the ids of comments appear.
 */
export function describeHolds(
  { byCommand, inBody }: HoldsInForce,
  settings: Pick<Scope["settings"], "holdMarker" | "tags">,
): string[] {
  const comments = byCommand.map(({ id }) => {
    const comment = /^comment:([A-Za-z0-9_-]{1,64})$/u.exec(id)?.[1];
    return comment === undefined ? "a command" : `comment ${comment}`;
  });
  const lines = inBody.map(({ line }) => String(line));
  return [
    ...(comments.length > 0
      ? [`A hold was placed by ${listed(comments)}. Lift it with ${tagHint(settings.tags.unhold)}.`]
      : []),
    ...(lines.length > 0
      ? [
          `The description holds the merge with ${holdWords(settings.holdMarker).map(tagHint).join(" or ")} on line ${listed(lines)}. Remove it there, then comment ${tagHint(settings.tags.retry)}.`,
        ]
      : []),
  ];
}
