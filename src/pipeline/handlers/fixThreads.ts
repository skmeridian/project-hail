/**
 * Which review comments the fixer may read. Everybody can comment on a public
 * repository, so each comment is judged by its own author's account.
 */
import { authorize } from "../../authz/matrix.js";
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
   * a person's comment was withheld: nobody has read what they asked, so the
   * thread stays open and holds the merge. A bot's reply does not count.
   */
  readonly settles: boolean;
}

/**
 * Tells whether an account's review text may be handed to the fixer: the
 * account may use the fix command now.
 *
 * Invariant: decided by account id and never by login. No id, a bot, a blocked
 * account and a role that cannot be read are all refused.
 */
export function fixTrust(
  deps: HandlerDeps,
  scope: Scope,
): (author: Actor | null) => Promise<boolean> {
  const { sources, matrix } = scope.settings.authz;
  const lookup = deps.permissions(scope.repo.forgeId);
  const known = new Map<string, Promise<boolean>>();
  return (author) => {
    if (author?.id === undefined || author.id === "") return Promise.resolve(false);
    const earlier = known.get(author.id);
    if (earlier !== undefined) return earlier;
    const subject = { actor: accountOf(author), repo: scope.repo };
    const answer = readRole(lookup, sources, subject).then(
      ({ resolution }) => authorize("command.fix", resolution.role, matrix).allowed,
    );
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
 *   person's thread is withheld, and a trusted reply in a stranger's is not.
 * - `raised` names the threads on record as a configured external reviewer's
 *   finding. Their first comment is handed over as that finding already.
 * - Withheld text is only counted. A draft reply and Hail's own replies are
 *   left out without a word.
 * - Readable threads come first, so a flood of strangers' threads cannot push
 *   a trusted one out of the prompt.
 */
export async function readableThreads(
  threads: readonly ReviewThread[],
  raised: ReadonlySet<string>,
  selfIds: readonly string[],
  trusted: (author: Actor | null) => Promise<boolean>,
): Promise<FixThread[]> {
  const shown: FixThread[] = [];
  for (const thread of threads) {
    const body = raised.has(thread.id) || (await trusted(thread.author)) ? thread.body : null;
    const replies: string[] = [];
    let withheldReplies = 0;
    let settles = body !== null;
    for (const reply of thread.replies) {
      const id = reply.author?.id;
      if (!reply.published || (id !== undefined && id !== "" && selfIds.includes(id))) continue;
      if (await trusted(reply.author)) {
        replies.push(reply.body);
        continue;
      }
      withheldReplies += 1;
      if (reply.author?.isBot !== true) settles = false;
    }
    const { id, path, line } = thread;
    shown.push({ id, path, line, body, replies, withheldReplies, settles });
  }
  return [
    ...shown.filter((thread) => thread.body !== null),
    ...shown.filter((thread) => thread.body === null),
  ];
}
