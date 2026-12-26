import { normaliseEditVersion } from "../../core/processedEvents.js";
import type { Job, NewJob } from "../../core/types.js";
import { COMMAND_EFFECT_KIND, commandEffectKey } from "../../forge/types.js";
import type { Comment } from "../../forge/types.js";
import { formatDedupeKey } from "../../util/threadKey.js";
import { standingOff } from "../consent/index.js";

import { commandFacts, commandsIn, editOf, judgeCommand } from "./commandRead.js";
import type { CommandFacts, CommandName } from "./commandRead.js";
import { accountOf } from "./common.js";
import type { Scope } from "./common.js";
import type { HandlerDeps } from "./deps.js";
import { recordFact, standingRow } from "./effect.js";

/** Reason of the wait for comments that Hail has not handled yet. */
export const NEW_COMMENTS = "new-comments";
/** Reason of the wait for a role that decides about an `off`. */
export const ROLE_UNREAD = "command-role-unread";
/** Effect kind: since when such comments are waited for. Key and head = the commit, detail `{ since, about }` with the ids of the commands. */
export const COMMENT_WAIT_EFFECT = "comment-wait";
/** How soon the gate looks again while it waits for them. */
export const COMMENT_LOOK_MS = 10_000;
/** How soon shadow mode asks again about a role that could not be read. The gate has its own pace for such waits. */
export const ROLE_LOOK_MS = 5 * 60_000;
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
  /** True when all that is left are such `off`s, and a role that could not be read decides about each. */
  readonly unsure: boolean;
  /** The jobs for comments whose event is not queued: it is late or got lost. */
  readonly jobs: readonly NewJob[];
  /** How long this has lasted at the commit, by the database's clock. */
  readonly waitedMs: number;
}

const NOTHING: NewComments = {
  ...{ waits: false, off: false, unsure: false },
  ...{ jobs: [], waitedMs: 0 },
};

/** What the gate is told about them: whether it waits, and whether only for a role. Pure. */
export function pendingOf(news: NewComments | null): boolean | "role-unread" {
  if (news?.waits !== true) return false;
  return news.unsure ? "role-unread" : true;
}

/** The record of the wait at `head`. */
export const commentWaitKey = (threadKey: string, head: string) => ({
  ...{ threadKey, kind: COMMENT_WAIT_EFFECT, key: head, head },
});

/** The job that an event about `comment` makes, under the same key, so that a late event joins it. */
function commentJob(scope: Pick<Scope, "repo">, threadKey: string, comment: Comment): NewJob {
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
 * Whose roles decide about a comment, as a key to read them once per account.
 * Null when the author or the editor has no id: nothing shows that two such
 * accounts are one, so what is known about them is never shared. Pure.
 */
function accountsOf(comment: Comment): string | null {
  const author = accountOf(comment.author).id;
  const edit = editOf(comment);
  if (edit.kind !== "edited") return author === "" ? null : JSON.stringify([author]);
  return author === "" || edit.editor.id === "" ? null : JSON.stringify([author, edit.editor.id]);
}

/** A comment that says something Hail has not acted on. */
interface Unhandled {
  readonly comment: Comment;
  readonly off: boolean;
  /** Its author's role, or that of whoever answered it, could not be read. */
  readonly unsure: boolean;
}

/**
 * The comments with a command that counts and that no job handled.
 *
 * Invariants:
 * - `judgeCommand` decides, as for the event of a comment. Text of somebody
 *   who may not give the command never counts.
 * - A role that cannot be read counts for `off` alone: the other commands
 *   allow more or ask for work, and the merge that is due does not need them.
 * - A comment is handled once its command is on record, unless the job that
 *   recorded it is queued again. As for the event, a later edit makes no new
 *   command of it.
 */
async function unhandled(
  deps: HandlerDeps,
  scope: Scope,
  threadKey: string,
  comments: readonly Comment[],
  queued: readonly Job[],
): Promise<Unhandled[]> {
  const { settings, repo } = scope;
  const self = deps.self(repo.forgeId).accountIds;
  const byCommand = settings.consent.mode === "command";
  // A hold is recorded by `holdsInForce`. With consent by command, `on` and `off` are the consent module's.
  const others = (name: CommandName): boolean =>
    name !== "hold" && !(byCommand && (name === "on" || name === "off"));
  const roles = new Map<string, CommandFacts>();
  let optIn: { readonly at: string } | null | undefined;
  const found: Unhandled[] = [];
  for (const comment of comments) {
    const { author } = comment;
    if (author.id !== undefined && self.includes(author.id)) continue;
    const names = commandsIn(comment.body, settings).filter(others);
    if (names.length === 0) continue;
    const row = await deps.effects.get(
      threadKey,
      COMMAND_EFFECT_KIND,
      commandEffectKey(comment.id),
    );
    if (row !== null && !queued.some(({ id }) => id === row.detail?.["jobId"])) continue;
    const who = accountsOf(comment);
    const facts =
      (who === null ? undefined : roles.get(who)) ?? (await commandFacts(scope, comment));
    if (who !== null) roles.set(who, facts);
    optIn ??= await deps.optIns.get(threadKey);
    const known = { ok: true, value: optIn ?? null } as const;
    const judged = names.map((name) => {
      const decision = judgeCommand(name, comment, facts, known, settings);
      return { name, denied: decision.allowed ? null : decision.reason };
    });
    // The job records an opt-in that is not on record yet. The role was enough.
    const sure = judged.filter(({ denied }) => denied === null || denied === "not-opted-in");
    const unread = judged.some(
      ({ name, denied }) => name === "off" && denied === "role-unreadable",
    );
    if (sure.length === 0 && !unread) continue;
    const off = unread || sure.some(({ name }) => name === "off");
    found.push({ comment, off, unsure: sure.length === 0 });
  }
  if (settings.consent.mode === "command") {
    const { consent, consentContext, optInByRole } = settings;
    const who = { ...consentContext, ...(optInByRole === undefined ? {} : { optInByRole }) };
    const off = await standingOff(who, consent, scope.pr, threadKey, comments);
    if (off !== null) found.push({ ...off, off: true });
  }
  return found;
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
 * - The wait begins once at a commit and ends when nothing is left. A command
 *   that it was not about yet starts it anew: nobody waited for that one.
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
  const known = await standingRow(deps, scope, key);
  if (found.length + events.length === 0) {
    if (known !== null) await deps.effects.clearHead(threadKey, COMMENT_WAIT_EFFECT, head);
    return NOTHING;
  }
  const about = found.map(({ comment }) => comment.id);
  const listed = known?.detail?.["about"];
  const isNew = (id: string): boolean => !Array.isArray(listed) || !listed.includes(id);
  const row = about.some(isNew) ? null : known;
  if (row === null) {
    if (known !== null) await deps.effects.clearHead(threadKey, COMMENT_WAIT_EFFECT, head);
    await recordFact(deps, scope, key, { since: deps.clock.now().toISOString(), about });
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
    // The queued event of such an `off` itself says nothing more.
    unsure:
      found.every(({ unsure }) => unsure) &&
      events.every(({ payload }) => about.some((id) => id === payload["commentId"])),
    jobs: [...lost.values()],
    waitedMs,
  };
}
