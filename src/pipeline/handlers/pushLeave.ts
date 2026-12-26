/**
 * The last check of a branch push, asked when the commits are about to leave.
 *
 * Inspection can take minutes. Consent, an unhandled `off` and holds are read
 * again then, once, and only for a live push. A no, or a read that fails,
 * sends nothing. A push that was certainly not sent is recorded as `not-sent`,
 * so it does not look like one whose outcome is unknown; a later known
 * outcome replaces that record.
 */
import type { OutcomeWithFollowUps } from "../../core/followUps.js";
import { isLeaseNotHeld } from "../../core/types.js";
import type { CodeHost, RepoRef } from "../../forge/types.js";
import { writeModeOf } from "../../forge/writeGuard.js";
import { isSendRefusal, withFurtherSendCheck } from "../../util/sendCheck.js";
import type { HandlerDeps } from "./deps.js";
import type { EffectKey } from "./effect.js";
import { SHADOW_FLAG, liveKeyOf, markDone, standingRow } from "./effect.js";

/** What {@link notePushOutcome} stores when a check refused the push and nothing left. */
export const PUSH_NOT_SENT = "not-sent";

/** The push was refused before anything left. The step ends as `outcome`. */
class PushNotWanted extends Error {
  constructor(readonly outcome: OutcomeWithFollowUps) {
    super("the push is no longer wanted");
    this.name = "PushNotWanted";
  }
}

/** A push that left the check, or the outcome that ends the step because nothing was sent. */
export type SentOrStopped<T> =
  | { readonly sent: true; readonly value: T }
  | { readonly sent: false; readonly outcome: OutcomeWithFollowUps };

/**
 * Records how a push of `key` ended. A confirmed `not-sent` is replaced by a
 * later known outcome; any other confirmed outcome stays, as {@link markDone} leaves it.
 */
export async function notePushOutcome(
  deps: HandlerDeps,
  target: { readonly host: CodeHost; readonly repo: RepoRef },
  key: EffectKey,
  outcome: string,
): Promise<void> {
  const detail = { outcome };
  const row = await standingRow(deps, target, key);
  if (row?.state === "confirmed" && row.detail?.["outcome"] !== PUSH_NOT_SENT) return;
  if (row?.state === "confirmed") {
    const shadow = writeModeOf(target.host, target.repo) !== "live";
    const effectKey = shadow ? key.key : await liveKeyOf(deps, key);
    await deps.effects.confirm(
      key.threadKey,
      key.kind,
      effectKey,
      shadow ? { ...detail, [SHADOW_FLAG]: true } : detail,
    );
    return;
  }
  await markDone(deps, target, key, detail);
}

/**
 * Runs `send` under the ownership check, and, for a live push at the moment
 * the commits leave, under `look`. `look` uses the same reads as the last
 * look before the push: null means go on, an outcome ends the step that way,
 * and a throw (an `off`, or a read that failed) ends it that way too.
 *
 * `noteUnsent` runs only when the check refused the send, so a push that
 * certainly did not leave is not recorded as one whose outcome is unknown.
 * A write that fails because the lease is gone does not hide that refusal.
 */
export async function pushUnlessStopped<T>(
  stillOwned: () => Promise<void>,
  live: boolean,
  look: () => Promise<OutcomeWithFollowUps | null>,
  send: () => Promise<T>,
  noteUnsent: () => Promise<void>,
): Promise<SentOrStopped<T>> {
  try {
    const value = await withFurtherSendCheck(async (leaving, around) => {
      // The early ask, and a dry run, stay ownership alone. The extra reads are once, on the way out.
      if (!leaving || !live) {
        await stillOwned();
        return;
      }
      const outcome = await look();
      if (outcome !== null) throw new PushNotWanted(outcome);
      // The reads took a while: the job, its mode or the repository may have been taken back meanwhile.
      await around();
      await stillOwned();
    }, send);
    return { sent: true, value };
  } catch (error) {
    if (!isSendRefusal(error)) throw error;
    try {
      await noteUnsent();
    } catch (writeError) {
      if (isLeaseNotHeld(writeError)) throw error;
      throw writeError;
    }
    if (error instanceof PushNotWanted) return { sent: false, outcome: error.outcome };
    throw error;
  }
}
