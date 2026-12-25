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

/**
 * Derives the command-consent state of a thread from its complete comment
 * list (oldest first, as `Comments.list` returns it). The newest command from
 * a trusted author decides; comments by anyone else, and by the bot itself,
 * are ignored however they are worded. Who is trusted and who is the bot is
 * decided on the stable account id; a comment whose author the forge
 * reported without an id is ignored. Bodies are read as they are now, so
 * editing a command out of a comment withdraws it.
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
  for (const comment of comments) {
    const author = identified(comment.author);
    if (author === null || !isTrustedAccount(ctx, author)) continue;
    const state = commandIn(policy, comment.body);
    if (state === null) continue;
    current = {
      threadKey,
      state,
      by: author.login,
      byId: author.id,
      commentId: comment.id,
      at: comment.createdAt,
    };
  }
  return current;
}
