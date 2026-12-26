import type { Comment, ConsentPolicy } from "../../forge/types.js";
import { mentionsTag } from "../../util/tags.js";
import type { CommandConsentRecord, ConsentContext } from "./types.js";
import { identified, isTrustedAccount } from "./types.js";

/** The `command` variant of the consent policy. */
export type CommandPolicy = Extract<ConsentPolicy, { mode: "command" }>;

/**
 * The consent command a comment body issues, or null. A tag counts only when
 * it opens a line of prose (not quoted, not in a code block). A body that
 * issues both tags means `off`: when the text is ambiguous, stopping wins.
 */
export function commandIn(policy: CommandPolicy, body: string): "on" | "off" | null {
  if (mentionsTag(body, policy.off)) return "off";
  if (mentionsTag(body, policy.on)) return "on";
  return null;
}

/** From when a consent command counts. See {@link deriveCommandConsent}. Pure. */
export function countsFrom(comment: Comment, state: "on" | "off"): string {
  const { createdAt, updatedAt, edited } = comment;
  const changed = state === "off" && edited !== false && updatedAt !== undefined;
  return changed && Date.parse(updatedAt) > Date.parse(createdAt) ? updatedAt : createdAt;
}

/**
 * Derives the command-consent state of a thread from its complete comment
 * list (oldest first, as `Comments.list` returns it). The newest command from
 * a trusted author decides; comments by anyone else, and by the bot itself,
 * are ignored however they are worded. Who is trusted and who is the bot is
 * decided on the stable account id; a comment whose author the forge
 * reported without an id is ignored. Bodies are read as they are now, so
 * editing a command out of a comment withdraws it. An `off` that was edited
 * counts from its edit; an `on` always from its creation, so that no change to
 * an old comment can start again what a newer `off` stopped.
 *
 * Returns null when no command is in force. The caller must pass the whole
 * list: a truncated list could hide a later `off`.
 */
export function deriveCommandConsent(
  policy: CommandPolicy,
  threadKey: string,
  comments: readonly Comment[],
  ctx: ConsentContext,
): CommandConsentRecord | null {
  let current: CommandConsentRecord | null = null;
  let newest = Number.NEGATIVE_INFINITY;
  for (const comment of comments) {
    const author = identified(comment.author);
    if (author === null || !isTrustedAccount(ctx, author)) continue;
    const state = commandIn(policy, comment.body);
    if (state === null) continue;
    const at = countsFrom(comment, state);
    // Two of one time: the later one in the list, as the forge orders them.
    if (Date.parse(at) < newest) continue;
    newest = Date.parse(at);
    current = {
      threadKey,
      state,
      by: author.login,
      byId: author.id,
      commentId: comment.id,
      at,
    };
  }
  return current;
}
