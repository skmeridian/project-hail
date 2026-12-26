/**
 * Seconds that must lie between two read-backs that both fail to find a
 * comment before it counts as never posted.
 */
export const READ_BACK_GAP_SECONDS = 30;

/**
 * Whether a read-back at `now` that found nothing proves that a comment of
 * unknown outcome was never posted: only when an earlier one, at
 * `absentSince`, found nothing either, at least {@link READ_BACK_GAP_SECONDS}
 * before. A code host's comment list can lag behind a post it accepted, so
 * one empty read is no proof. An unreadable time counts as "no earlier
 * read-back". Pure.
 */
export function provesAbsent(absentSince: string | undefined, now: Date): boolean {
  const first = Date.parse(absentSince ?? "");
  return !Number.isNaN(first) && now.getTime() - first >= READ_BACK_GAP_SECONDS * 1000;
}
