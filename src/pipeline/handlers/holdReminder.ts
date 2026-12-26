import type { HandlerContext, Outcome } from "../../core/types.js";
import { HOLD_REMINDER, tagHint } from "../notices.js";

import { refuse } from "./commandAct.js";
import { consentBlockers, ignore } from "./common.js";
import type { Scope } from "./common.js";
import type { HandlerDeps } from "./deps.js";
import { readConsentOrRetry } from "./post.js";

/** Effect kind of the one reminder of a hold. Key = the id of the hold. */
export const HOLD_REMINDER_EFFECT = "hold.reminder";

/** A login that can be shown as it is. */
const PLAIN_LOGIN = /^[\w.[\]-]{1,64}$/u;

/**
 * Reminds the people on an open pull request once of a hold that somebody
 * asked for in a comment and that still stands.
 *
 * Invariants:
 * - Once per hold. One that is lifted when the job runs needs no reminder and
 *   is recorded, so that nobody asks for it again.
 * - It needs consent, like every post. Without it nothing is recorded: the
 *   hold still stands when the pull request is opted in again.
 * - It changes nothing: the hold stands as before.
 */
export async function remindOfHold(
  deps: HandlerDeps,
  ctx: HandlerContext,
  scope: Scope,
): Promise<Outcome> {
  const { threadKey, payload } = ctx.job;
  const id = payload["hold"];
  if (typeof id !== "string" || id === "") {
    return ignore(ctx, "notice.skipped", "no-hold", "the job names no hold");
  }
  const consent = await readConsentOrRetry(deps, scope.pr);
  if (!consent.granted) {
    return {
      ...ignore(ctx, "notice.skipped", "no-consent", "the pull request is not opted in"),
      blockers: consentBlockers(consent.reason),
    };
  }
  const hold = (await deps.holds.active(threadKey)).find((active) => active.id === id);
  if (hold === undefined) {
    await deps.effects.record(threadKey, HOLD_REMINDER_EFFECT, id, {});
    return ignore(ctx, "notice.skipped", "hold-lifted", "the hold does not stand any more");
  }
  const { login } = hold.placedBy;
  const who = PLAIN_LOGIN.test(login) ? ` (\`${login}\`)` : "";
  const since = (hold.saidAt ?? hold.placedAt).toISOString().slice(0, 10);
  const text = `A reminder: this pull request has been on hold since ${since}${who}, so Hail does not merge it. To lift the hold, a person who may do that comments ${tagHint(scope.settings.tags.unhold)}. If the hold is wanted, there is nothing to do; Hail does not remind you of it again.`;
  await refuse({ deps, ctx, scope, threadKey }, HOLD_REMINDER_EFFECT, id, text);
  return { kind: "done", summary: "a hold that still stands was told once", reason: HOLD_REMINDER };
}
