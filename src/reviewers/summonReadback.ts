import { timeOf } from "./shared.js";

/**
 * Seconds that must lie between two read-backs that both fail to find a
 * marker-free summon before it is posted again. A forge's comment list can
 * lag behind a post it accepted; one empty read is not proof of a lost post.
 */
export const SUMMON_READBACK_GAP_SECONDS = 30;

/**
 * A marker-free summon whose earlier post may still appear: the read-back
 * did not find it, and not enough spaced read-backs have failed yet to post
 * again. Transient: the job is retried later, and nothing was posted.
 */
export class SummonUnsettledError extends Error {
  readonly retryClass = "transient" as const;
  constructor() {
    super("the summon comment is not readable yet; reading back again before posting a second");
    this.name = "SummonUnsettledError";
  }
}

/**
 * Whether an `attempted` summon whose read-back found nothing may be posted
 * again at `now`: only when an earlier read-back also found nothing, at
 * least {@link SUMMON_READBACK_GAP_SECONDS} ago by the injected clock. An
 * unreadable recorded time counts as "no earlier read-back". Pure.
 */
export function mayRepostSummon(absentSince: string | undefined, now: Date): boolean {
  const first = absentSince === undefined ? null : timeOf(absentSince);
  if (first === null) return false;
  return now.getTime() - first >= SUMMON_READBACK_GAP_SECONDS * 1000;
}
