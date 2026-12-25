/**
 * Which review comments the fixer may read. Everybody can comment on a public
 * repository, so each comment is judged by its own author's account.
 */
import { authorize } from "../../authz/matrix.js";
import { idListed } from "../../authz/roles.js";
import { readRole } from "../../authz/roleReader.js";
import type { Actor, ReviewThread } from "../../forge/types.js";
import { accountOf } from "./common.js";
import type { Scope } from "./common.js";
import type { HandlerDeps } from "./deps.js";

/** An unresolved review thread as the fixer is shown it. */
export interface FixThread {
  readonly id: string;
  readonly path: string | null;
  readonly line: number | null;
  /** The first comment; null when it is withheld. */
  readonly body: string | null;
  /** The replies of trusted accounts, oldest first. */
  readonly replies: readonly string[];
  /** How many replies are withheld. */
  readonly withheldReplies: number;
  /**
   * Whether the host may resolve the thread on the fixer's answer. False when
   * the opening comment is withheld, or a reply whose author may matter: an
   * account with a role, or one whose role could not be read. A bot's reply,
   * or one by an account known to have no role, holds nothing.
   */
  readonly settles: boolean;
}

/**
 * What the fixer may do with an account's review text.
 *
 * - `trusted`: read it.
 * - `outsider`: withheld. A bot, a blocked or deleted account, or one known
 *   to have no role.
 * - `unsettled`: withheld, and somebody has to look. The account has a role
 *   that may not start a fix, or its role could not be read, or the code host names it without an id.
 */
export type TextTrust = "trusted" | "outsider" | "unsettled";

/**
 * Judges the authors of review text. Trusted are the accounts of configured
 * external reviewers, at any commit and any stage strength, and the accounts
 * that may use the fix command now.
 *
 * Invariant: decided by account id and never by login. A blocked account is
 * never trusted.
 */
export function fixTrust(
  deps: HandlerDeps,
  scope: Scope,
): (author: Actor | null) => Promise<TextTrust> {
  const { authz, externalReviewerIds } = scope.settings;
  const { sources, matrix } = authz;
  const lookup = deps.permissions(scope.repo.forgeId);
  const judge = async (author: Actor, id: string): Promise<TextTrust> => {
    if (idListed(id, sources.blocked)) return "outsider";
    if (idListed(id, externalReviewerIds)) return "trusted";
    const { resolution } = await readRole(lookup, sources, {
      actor: accountOf(author),
      repo: scope.repo,
    });
    if (authorize("command.fix", resolution.role, matrix).allowed) return "trusted";
    if (author.isBot === true) return "outsider";
    return resolution.role === "none" && resolution.unreadable.length === 0
      ? "outsider"
      : "unsettled";
  };
  const known = new Map<string, Promise<TextTrust>>();
  return (author) => {
    // The code host names nobody: the account is gone, and nobody could ever settle its role.
    if (author === null) return Promise.resolve("outsider");
    if (author.id === undefined || author.id === "") {
      return Promise.resolve(author.isBot === true ? "outsider" : "unsettled");
    }
    const answer = known.get(author.id) ?? judge(author, author.id);
    known.set(author.id, answer);
    return answer;
  };
}

/**
 * Splits the text of review threads into what the fixer may read and what is
 * withheld.
 *
 * Invariants:
 * - Each comment is judged by its own author. A stranger's reply in a trusted
 *   thread is withheld, and a trusted reply in a stranger's is not.
 * - A thread whose opening comment is withheld is never settled by the host.
 * - Withheld text is only counted. A draft reply and Hail's own replies are
 *   left out without a word.
 * - Readable threads come first, so a flood of strangers' threads cannot push
 *   a trusted one out of the prompt.
 */
export async function readableThreads(
  threads: readonly ReviewThread[],
  selfIds: readonly string[],
  trust: (author: Actor | null) => Promise<TextTrust>,
): Promise<FixThread[]> {
  const shown: FixThread[] = [];
  for (const thread of threads) {
    const body = (await trust(thread.author)) === "trusted" ? thread.body : null;
    const replies: string[] = [];
    let withheldReplies = 0;
    let settles = body !== null;
    for (const reply of thread.replies) {
      if (!reply.published || idListed(reply.author?.id ?? "", selfIds)) continue;
      const judged = await trust(reply.author);
      if (judged === "trusted") {
        replies.push(reply.body);
        continue;
      }
      withheldReplies += 1;
      if (judged === "unsettled") settles = false;
    }
    const { id, path, line } = thread;
    shown.push({ id, path, line, body, replies, withheldReplies, settles });
  }
  return [
    ...shown.filter((thread) => thread.body !== null),
    ...shown.filter((thread) => thread.body === null),
  ];
}
