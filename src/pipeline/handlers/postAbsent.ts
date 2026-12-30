/** When a write of unknown outcome that cannot be found counts as never made. */
import { RunnersPausedError } from "../../core/types.js";
import { provesAbsent, READ_BACK_GAP_SECONDS } from "../../util/readBack.js";
import type { HandlerDeps } from "./deps.js";
import { liveKeyOf } from "./effect.js";
import type { EffectKey } from "./effect.js";

/**
 * Effect kind noting that a read-back did not find a post: key
 * `<kind>:<key>` of the post, detail `{ at, of }`, where `of` names the attempt.
 */
export const POST_ABSENT_EFFECT = "post-absent";

/**
 * A post of unknown outcome that may still appear. "Not now", not a failure:
 * the job comes back when the next read may settle it and spends no attempt,
 * because a step that runs an agent has only one more.
 */
export class PostUnsettledError extends RunnersPausedError {
  readonly waitReason = "write-not-visible-yet";
  constructor(since: Date) {
    super(
      "a write is not readable yet; reading back again before a second one",
      new Date(since.getTime() + READ_BACK_GAP_SECONDS * 1000),
    );
    this.name = "PostUnsettledError";
  }
}

/**
 * Call it when the code host was read back and the write `key` (a comment, a
 * re-run), whose outcome is unknown, does not show. Returns only when that proves that it never
 * arrived, by the same rule as for a summon ({@link provesAbsent}).
 *
 * Invariant: an earlier read-back counts only for the attempt it was about,
 * so a later attempt gets two spaced read-backs of its own.
 *
 * @throws {PostUnsettledError} when it may still appear; the job comes back.
 */
export async function requireAbsent(
  { effects, clock }: Pick<HandlerDeps, "effects" | "clock">,
  key: EffectKey,
): Promise<void> {
  const { threadKey, kind, head } = key;
  const rowKey = await liveKeyOf({ effects }, key);
  const row = await effects.get(threadKey, kind, rowKey);
  // Looked for after a restore: whatever the backup does not know of is older than any delay.
  if (row === null) return;
  const of = row.updatedAt.toISOString();
  const noteKey = `${kind}:${rowKey}`;
  const noted = (await effects.get(threadKey, POST_ABSENT_EFFECT, noteKey))?.detail;
  const since = noted?.["of"] === of ? noted["at"] : undefined;
  const now = clock.now();
  if (typeof since === "string") {
    if (provesAbsent(since, now)) return;
    throw new PostUnsettledError(new Date(since));
  }
  await effects.reserve(threadKey, POST_ABSENT_EFFECT, noteKey, head);
  await effects.confirm(threadKey, POST_ABSENT_EFFECT, noteKey, { at: now.toISOString(), of });
  throw new PostUnsettledError(now);
}
