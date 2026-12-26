import type { IsoTime } from "../../forge/types.js";

/**
 * A stop of one pull request that a person asked for with `off` in a comment.
 * It is kept in the hold store beside the merge holds, under an id of its own
 * kind, so that it is recorded once, with who and when, and lifted once.
 */
export interface OffStop {
  /** When the comment said so, in the code host's time; null when the code host does not say. */
  readonly saidAt: Date | null;
}

const PREFIX = "stop:";

/** Whether a record of the hold store is a stop by `off` and not a merge hold. Pure. */
export function isStopId(id: string): boolean {
  return id.startsWith(PREFIX);
}

/** Whether `id` is a stop that the comment `commentId` asked for. Pure. */
export function isStopOf(id: string, commentId: string): boolean {
  return id === `${PREFIX}${commentId}` || id.startsWith(`${PREFIX}${commentId}@`);
}

/**
 * The id of a stop. A comment that was edited into `off` again after its first
 * stop was lifted asks for another one, told apart by the time of the edit. Pure.
 */
export function stopIdOf(commentId: string, saidAt: Date | null, again: boolean): string {
  return `${PREFIX}${commentId}${again && saidAt !== null ? `@${String(saidAt.getTime())}` : ""}`;
}

/** The id of the comment that asked for the stop `id`: the reverse of {@link stopIdOf}. Pure. */
export function commentOfStop(id: string): string {
  return id.slice(PREFIX.length).replace(/@\d+$/u, "");
}

/**
 * Whether an opt-in that was given at `optedInAt` outlives the stop. Pure.
 *
 * Invariant: only a strictly later opt-in does. When either time is not
 * known, or both are the same, the stop stands.
 */
export function isOutlived(stop: OffStop, optedInAt: IsoTime | null): boolean {
  const optedIn = optedInAt === null ? Number.NaN : Date.parse(optedInAt);
  return stop.saidAt !== null && stop.saidAt.getTime() < optedIn;
}
