import type { DenyReason } from "../../authz/types.js";
import type { HandlerContext } from "../../core/types.js";
import type { UnsureText } from "../consent/index.js";

import type { HandlerDeps } from "./deps.js";

/** Effect kind: an `on` that did not count. Key = the comment's id, `reason` = one of the codes below. */
export const ON_REFUSED_EFFECT = "command.on-refused";

/** Why an `on` did not count, as `hail status` says it (`src/core/statusReasons.ts`). */
const CODES: Readonly<Partial<Record<DenyReason | UnsureText, string>>> = {
  hidden: "on-hidden",
  "editor-unknown": "on-editor-unknown",
  "editor-unreadable": "on-editor-unknown",
  "editor-not-trusted": "on-editor-not-trusted",
  "editor-not-authorized": "on-editor-not-trusted",
  edited: "on-editor-not-trusted",
  "role-too-low": "on-role-too-low",
  "role-unreadable": "on-role-unread",
  "rate-limited": "on-rate-limited",
  "rate-unreadable": "on-rate-limited",
};

/**
 * Records that the `on` in a comment did not count, once per comment, so that
 * `hail status` can say why a pull request is still off. Nothing is posted:
 * after an `off` Hail is silent.
 *
 * Invariant: the record is for showing only. No decision reads it, so one
 * that cannot be written is logged and changes nothing.
 */
export async function noteRefusedOn(
  deps: Pick<HandlerDeps, "effects">,
  log: HandlerContext["log"],
  threadKey: string,
  commentId: string,
  reason: DenyReason | UnsureText,
): Promise<void> {
  try {
    const detail = { reason: CODES[reason] ?? "on-not-allowed" };
    await deps.effects.record(threadKey, ON_REFUSED_EFFECT, commentId, detail);
  } catch {
    log.event("consent.on-refused.unrecorded", { comment: commentId });
  }
}
