import { normaliseEditVersion } from "../../core/processedEvents.js";
import type { Job, NewJob } from "../../core/types.js";
import { COMMAND_EFFECT_KIND, commandEffectKey } from "../../forge/types.js";
import type { Comment } from "../../forge/types.js";
import { formatDedupeKey } from "../../util/threadKey.js";

import { commandFactsReader, commandsIn, judgeCommand } from "./commandRead.js";
import type { CommandName } from "./commandRead.js";
import type { Scope } from "./common.js";
import type { HandlerDeps } from "./deps.js";
import { recordFact, standingRow } from "./effect.js";
import { unansweredOffs } from "./stops.js";

/** Reason of the wait for comments that Hail has not handled yet. */
export const NEW_COMMENTS = "new-comments";
/** Effect kind: since when such comments are waited for. Key and head = the commit, detail `{ since }`. */
export const COMMENT_WAIT_EFFECT = "comment-wait";
/** How soon the gate looks again while it waits for them. */
export const COMMENT_LOOK_MS = 10_000;
/**
 * For how long events nobody handled yet keep a merge waiting. A stream of
 * them must not hold it for ever, and what they are about is read at every
 * look: a command that counts still holds it afterwards.
 */
export const EVENTS_COUNT_MS = 10 * 60_000;

/** What the comments of a pull request say that Hail has not acted on yet. */
export interface NewComments {
  /** True while something is to be handled that could change whether the merge may go on. */
  readonly waits: boolean;
  /** True when an `off` is among it: whatever Hail already asked for must stop now. */
  readonly off: boolean;
  /** The jobs for comments whose event is not queued: it is late or got lost. */
  readonly jobs: readonly NewJob[];
  /** How long this has lasted at the commit, by the database's clock. */
  readonly waitedMs: number;
}

const NOTHING: NewComments = { waits: false, off: false, jobs: [], waitedMs: 0 };

/** The record of the wait at `head`. */
export const commentWaitKey = (threadKey: string, head: string) => ({
  ...{ threadKey, kind: COMMENT_WAIT_EFFECT, key: head, head },
});

/** The job that an event about `comment` makes, under the same key, so that a late event joins it. */
export function commentJob(
  scope: Pick<Scope, "repo">,
  threadKey: string,
  comment: Comment,
): NewJob {
  const { author, id } = comment;
  return {
    ...{ kind: "comment", threadKey, dedupeKey: formatDedupeKey(threadKey, "comment", id) },
    payload: {
      commentId: id,
      commandKey: commandEffectKey(id),
      author: author.login,
      ...(author.id === undefined ? {} : { authorId: author.id }),
      ...{ forgeId: scope.repo.forgeId, repo: scope.repo.slug, action: "created" },
    },
  };
}

/** Whether a queued event says nothing that `comments` do not say already. Pure. */
function alreadyRead(job: Job, comments: ReadonlyMap<string, Comment>): boolean {
  const { commentId, editVersion } = job.payload;
  const comment = typeof commentId === "string" ? comments.get(commentId) : undefined;
  if (comment === undefined || typeof editVersion !== "string") return false;
  const read = comment.updatedAt ?? comment.createdAt;
  return normaliseEditVersion(editVersion) === normaliseEditVersion(read);
}

/**
 * The comments with a command that counts and that no job handled.
 *
 * Invariants:
 * - `judgeCommand` decides, as for the event of a comment. Text of somebody
 *   who may not give the command never counts.
 * - An `off` counts by `unansweredOffs`, also when the role cannot be read or
 *   the comment was edited into it. A role that cannot be read counts for no
 *   other command: those allow more or ask for work, and the merge that is due
 *   does not need them.
 * - A comment is handled once its command is on record, unless the job that
 *   recorded it is queued again. As for the event, a later edit makes no
 *   other new command of it.
 */
async function unhandled(
  deps: HandlerDeps,
  scope: Scope,
  threadKey: string,
  comments: readonly Comment[],
  queued: readonly Job[],
): Promise<{ readonly comment: Comment; readonly off: boolean }[]> {
  const { settings, repo } = scope;
  const self = deps.self(repo.forgeId).accountIds;
  const byCommand = settings.consent.mode === "command";
  // A hold is recorded by `holdsInForce`. With consent by command, `on` is the consent module's.
  const others = (name: CommandName): boolean => name !== "hold" && !(byCommand && name === "on");
  const factsOf = commandFactsReader(deps, scope);
  let optIn: { readonly at: string } | null | undefined;
  const found: { comment: Comment; off: boolean }[] = [];
  for (const comment of comments) {
    const { author } = comment;
    if (author.id !== undefined && self.includes(author.id)) continue;
    const names = commandsIn(comment.body, settings).filter(others);
    // A text that says `off` and more means off.
    if (names.length === 0 || names.includes("off")) continue;
    const row = await deps.effects.get(
      threadKey,
      COMMAND_EFFECT_KIND,
      commandEffectKey(comment.id),
    );
    if (row !== null && !queued.some(({ id }) => id === row.detail?.["jobId"])) continue;
    const facts = await factsOf(comment);
    optIn ??= await deps.optIns.get(threadKey);
    const counts = names.some((name) => {
      const known = { ok: true, value: optIn ?? null } as const;
      const decision = judgeCommand(name, comment, facts, known, settings);
      // The job records an opt-in that is not on record yet. The role was enough.
      return decision.allowed || decision.reason === "not-opted-in";
    });
    if (counts) found.push({ comment, off: false });
  }
  const offs = await unansweredOffs(deps, scope, threadKey, comments);
  return [...found, ...offs.map(({ comment }) => ({ comment, off: true }))];
}

/**
 * What stands in `comments` that Hail has not acted on, and what is queued
 * about the pull request and could say more. For the gate, the last look
 * before a merge and the look at the merge queue, on a pull request that is
 * opted in. `comments` must be the whole list, read just now.
 *
 * Invariants:
 * - Fails closed: a store that cannot be read throws.
 * - A command that counts makes the merge wait until its job ran. When its
 *   event is not queued, the job is returned for the caller to queue.
 * - A queued event waits too, unless its comment was just read. Hail's own
 *   writes do not count.
 * - Reviews and checks need no wait: the gate reads them itself.
 * - The wait begins once at a commit and ends when nothing is left.
 */
export async function readNewComments(
  deps: HandlerDeps,
  scope: Scope,
  threadKey: string,
  head: string,
  comments: readonly Comment[],
): Promise<NewComments> {
  // After the comments: an event that is stored in between is about something they may lack.
  const queued = await deps.jobs.list({
    ...{ threadKey, states: ["queued"], kinds: ["comment", "pr.edited"] },
  });
  const byId = new Map(comments.map((comment) => [comment.id, comment]));
  const self = deps.self(scope.repo.forgeId).accountIds;
  const events = queued.filter((job) => {
    const { authorId } = job.payload;
    return !(typeof authorId === "string" && self.includes(authorId)) && !alreadyRead(job, byId);
  });
  const found = await unhandled(deps, scope, threadKey, comments, queued);
  const key = commentWaitKey(threadKey, head);
  const row = await standingRow(deps, scope, key);
  if (found.length + events.length === 0) {
    if (row !== null) await deps.effects.clearHead(threadKey, COMMENT_WAIT_EFFECT, head);
    return NOTHING;
  }
  if (row === null) {
    await recordFact(deps, scope, key, { since: deps.clock.now().toISOString() });
  }
  const waitedMs = row === null ? 0 : row.readAt.getTime() - row.updatedAt.getTime();
  const announced = new Set(queued.map((job) => job.payload["commentId"]));
  const lost = new Map(
    found
      .filter(({ comment }) => !announced.has(comment.id))
      .map(({ comment }) => [comment.id, commentJob(scope, threadKey, comment)]),
  );
  return {
    waits: found.length > 0 || waitedMs < EVENTS_COUNT_MS,
    off: found.some(({ off }) => off),
    jobs: [...lost.values()],
    waitedMs,
  };
}
