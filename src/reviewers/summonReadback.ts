/**
 * A marker-free summon whose earlier post may still appear: the read-back
 * did not find it, and not enough spaced read-backs have failed yet to post
 * again (`provesAbsent`). Transient: the job is retried later, and nothing was
 * posted.
 */
export class SummonUnsettledError extends Error {
  readonly retryClass = "transient" as const;
  constructor() {
    super("the summon comment is not readable yet; reading back again before posting a second");
    this.name = "SummonUnsettledError";
  }
}
