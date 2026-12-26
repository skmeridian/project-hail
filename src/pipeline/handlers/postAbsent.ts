/** When a comment that cannot be found counts as never posted. */
import { TransientError } from "../../core/types.js";
import { provesAbsent } from "../../util/readBack.js";
import type { HandlerDeps } from "./deps.js";
import { liveKeyOf } from "./effect.js";
import type { EffectKey } from "./effect.js";

/**
 * Effect kind noting that a read-back did not find a post: key
 * `<kind>:<key>` of the post, detail `{ at, of }`, where `of` names the attempt.
 */
export const POST_ABSENT_EFFECT = "post-absent";

/**
 * Call it when the comments were read back and the post `key`, whose outcome
 * is unknown, is not among them. Returns only when that proves that it never
 * arrived, by the same rule as for a summon ({@link provesAbsent}).
 *
 * Invariant: an earlier read-back counts only for the attempt it was about,
 * so a later attempt gets two spaced read-backs of its own.
 *
 * @throws {TransientError} when it may still appear; the job is retried.
 */
export async function requireAbsent(
  { effects, clock }: Pick<HandlerDeps, "effects" | "clock">,
  key: EffectKey,
): Promise<void> {
  const { threadKey, kind, head } = key;
  const rowKey = await liveKeyOf({ effects }, key);
  const of = (await effects.get(threadKey, kind, rowKey))?.updatedAt.toISOString() ?? "";
  const noteKey = `${kind}:${rowKey}`;
  const noted = (await effects.get(threadKey, POST_ABSENT_EFFECT, noteKey))?.detail;
  const since = noted?.["of"] === of ? noted["at"] : undefined;
  const now = clock.now();
  if (typeof since === "string") {
    if (provesAbsent(since, now)) return;
  } else {
    await effects.reserve(threadKey, POST_ABSENT_EFFECT, noteKey, head);
    await effects.confirm(threadKey, POST_ABSENT_EFFECT, noteKey, { at: now.toISOString(), of });
  }
  throw new TransientError("a comment is not readable yet; reading back again before a second one");
}
