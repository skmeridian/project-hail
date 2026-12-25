import { createHash } from "node:crypto";

import { reviewEditVersion } from "../../forge/reviewVersion.js";
import type { Actor, Comment, NormalisedEvent, PullRequest, Review } from "../../forge/types.js";
import type { ReviewThread } from "../../forge/types.js";
import type { PollEventSpec } from "./events.js";
import { pollEvent } from "./events.js";
import type { ActivityMark, DiffOptions, RepoCursor, RepoObservation, SeenPr } from "./types.js";

const DAY_MS = 86_400_000;

/** The result of comparing an observation with the cursor. */
export interface PollDiff {
  /** Events to ingest, in order. */
  readonly events: readonly NormalisedEvent[];
  /** The cursor to store once every event is ingested. */
  readonly cursor: RepoCursor;
  /** Pull requests left for the next poll because their activity could not be read. */
  readonly deferred: number;
  /** Activity items left out because their id cannot be part of a key. */
  readonly skipped: number;
}

function digest(pr: PullRequest): string {
  const text = JSON.stringify([pr.title, pr.body, pr.baseBranch, pr.draft]);
  return createHash("sha256").update(text).digest("hex");
}

/**
 * Who caused an event, as the payload carries it: the login and, when the
 * forge reports one, the stable account id. Webhook adapters set the same
 * two fields, so the self-event guard treats both ingest paths alike.
 */
function actor(who: Actor): { author: string; authorId?: string } {
  return who.id === undefined || who.id === ""
    ? { author: who.login }
    : { author: who.login, authorId: who.id };
}

function ms(time: string | null): number {
  return time === null ? Number.NaN : Date.parse(time);
}

function isNew(mark: ActivityMark, time: string, id: string): boolean {
  const from = ms(mark.at);
  const t = ms(time);
  // An unreadable time is offered again every poll; its delivery id makes the repeat a duplicate.
  if (Number.isNaN(from) || Number.isNaN(t)) return true;
  if (t < from) return false;
  return !Object.hasOwn(mark.recent, id) || ms(mark.recent[id] ?? null) !== t;
}

/**
 * True when this version of a review was not seen by an earlier poll.
 *
 * Once the versions are known they alone decide. Before that (the review
 * predates the first read) the submission time does, except that a dismissed
 * review is always reported: when it was dismissed cannot be told, and a
 * dismissal must not be missed.
 */
function isNewReview(
  seen: SeenPr | undefined,
  mark: ActivityMark,
  review: Review,
  version: string,
): boolean {
  const known = seen?.reviewVersions;
  if (known !== undefined) return !Object.hasOwn(known, review.id) || known[review.id] !== version;
  return review.state === "dismissed" || isNew(mark, review.submittedAt, review.id);
}

/** The action a webhook would name for this change of a review. */
function reviewAction(seen: SeenPr | undefined, review: Review): string {
  if (review.state === "dismissed") return "dismissed";
  return Object.hasOwn(seen?.reviewVersions ?? {}, review.id) ? "edited" : "submitted";
}

/** What the cursor keeps of one comment: enough to know it again, and small. */
function commentDigest(id: string, time: string): string {
  return createHash("sha256").update(`${id}\n${time}`).digest("base64url").slice(0, 10);
}

/**
 * True when a complete read shows a comment no earlier read did, although
 * its time lies before the mark: it became visible late. One from before
 * polling began is not new.
 */
function appearedLate(seen: SeenPr | undefined, time: string, digestOfIt: string): boolean {
  const from = ms(seen?.commentsFrom ?? null);
  if (seen?.knownComments === undefined || Number.isNaN(from)) return false;
  return ms(time) >= from && !seen.knownComments.includes(digestOfIt);
}

interface Timed {
  readonly id: string;
  readonly time: string;
}

/**
 * The mark after a read. `items` is everything listed from the old mark on,
 * so what is timed from the new mark on is known by id. The mark never runs
 * ahead of `now`, whatever time an item claims.
 */
function advance(
  mark: ActivityMark,
  items: readonly Timed[],
  now: number,
  margin: number,
): ActivityMark {
  const newest = Math.max(...items.map(({ time }) => ms(time)).filter((t) => !Number.isNaN(t)));
  const moved = Math.min(newest, now) - margin;
  const before = ms(mark.at);
  const from = Number.isNaN(before) ? moved : Math.max(before, moved);
  if (!Number.isFinite(from)) return mark;
  const recent = items.filter(({ time }) => ms(time) >= from).map(({ id, time }) => [id, time]);
  return {
    at: new Date(from).toISOString(),
    recent: Object.fromEntries(recent) as Record<string, string>,
  };
}

/** How many published entries a thread has (its first `length` ones when given) and a digest of them. */
function threadVersion(thread: ReviewThread, length?: number): string {
  const entries = threadEntries(thread).slice(0, length);
  const text = JSON.stringify(
    entries.map(({ author, body }) => [author?.id ?? author?.login ?? null, body]),
  );
  const hash = createHash("sha256").update(text).digest("hex").slice(0, 16);
  return `${String(entries.length)}:${hash}`;
}

/** The first comment and then the published replies. */
function threadEntries(thread: ReviewThread): { author: Actor | null; body: string }[] {
  return [thread, ...thread.replies.filter((reply) => reply.published)];
}

/**
 * The review threads whose entries changed since the last read, as one
 * event, or null when none did. A thread reply has no id and no time in the
 * forge-neutral model, so the event names no reply: its handler reads the
 * threads. It names an account only when every change is an added entry and
 * one identified account wrote them all.
 */
function threadChange(
  known: Readonly<Record<string, string>> | undefined,
  threads: readonly ReviewThread[],
): { pin: string; actor: { author?: string; authorId?: string } } | null {
  const added: (Actor | null)[] = [];
  const versions: string[] = [];
  for (const thread of threads) {
    const version = threadVersion(thread);
    const before = known !== undefined && Object.hasOwn(known, thread.id) ? known[thread.id] : "0:";
    if (before === undefined || before === version) continue;
    versions.push(`${thread.id}=${version}`);
    const length = Number.parseInt(before, 10);
    const appended = length === 0 || threadVersion(thread, length) === before;
    const fresh = appended ? threadEntries(thread).slice(length) : [];
    added.push(...(fresh.length === 0 ? [null] : fresh.map(({ author }) => author)));
  }
  if (versions.length === 0) return null;
  const pin = createHash("sha256").update(versions.sort().join("\n")).digest("hex").slice(0, 16);
  const [first] = added;
  const one = first?.id !== undefined && first.id !== "" && added.every((a) => a?.id === first.id);
  return { pin, actor: one ? actor(first) : {} };
}

/**
 * True when the diff needs the comments and reviews of `pr`: it is open, it
 * changed since the cursor saw it, and it is not part of the first pass
 * (where existing activity is taken as seen without being read). The reading
 * shell and the diff share this rule so they cannot disagree.
 */
export function needsActivity(cursor: RepoCursor | null, pr: PullRequest): boolean {
  if (pr.state !== "open") return false;
  const seen = cursor?.prs[String(pr.ref.number)];
  if (seen === undefined) return cursor !== null && cursor.since !== null;
  return seen.updatedAt !== pr.updatedAt;
}

/**
 * True when the last complete read of a known open pull request's activity
 * is `rereadMs` old. A complete read ignores the comment mark. It finds what
 * a forge reported without moving the update time, and what became visible
 * with a time long before the newest comment.
 */
export function completeReadDue(
  cursor: RepoCursor | null,
  pr: PullRequest,
  now: Date,
  rereadMs: number,
): boolean {
  const seen = cursor?.prs[String(pr.ref.number)];
  if (seen === undefined || pr.state !== "open") return false;
  // Compared with `<` so a missing or unreadable time is due.
  return !(now.getTime() - ms(seen.activityAt ?? null) < rereadMs);
}

/** Whether a field the cursor keeps differs, whatever the update time says. */
function fieldsDiffer(seen: SeenPr, pr: PullRequest, textDigest: string): boolean {
  return (
    seen.state !== pr.state ||
    seen.headSha !== pr.headSha ||
    seen.textDigest !== textDigest ||
    seen.labels.length !== pr.labels.length ||
    pr.labels.some((name) => !seen.labels.includes(name))
  );
}

/**
 * Compares what a poll observed with what the previous poll saw and returns
 * the events a webhook would have delivered for the difference, plus the
 * next cursor. Pure.
 *
 * Invariants:
 * - Running it twice on the same inputs gives the same events with the same
 *   delivery ids, so a replay is recorded as duplicates.
 * - A pull request whose activity was needed but unreadable produces no
 *   event and keeps its old cursor entry, and `since` does not move past it:
 *   nothing is marked as seen that was not read.
 * - The fields are compared even when the update time did not move: not every
 *   forge has one that moves. Such a change is told apart by a count kept in
 *   the cursor, so it has one delivery id however often it is replayed.
 * - Existing activity of a pull request first met during the first pass is
 *   not replayed as events.
 */
export function diffRepo(
  cursor: RepoCursor | null,
  observation: RepoObservation,
  defaultForgeId: string,
  options: DiffOptions = {},
): PollDiff {
  const emitOnFirstSight = options.emitOnFirstSight ?? true;
  const maxBody = options.maxBodyChars ?? 16_000;
  const now = observation.observedAt.getTime();
  const margin = options.clockSkewMs ?? 5 * 60_000;
  const events: NormalisedEvent[] = [];
  const prs: Record<string, SeenPr> = { ...(cursor?.prs ?? {}) };
  let deferred = 0;
  let skipped = 0;
  let newest = Number.NaN;
  let newestTime: string | null = null;

  for (const { pr, activity, labelActors } of observation.prs) {
    const key = String(pr.ref.number);
    const seen = prs[key];
    const updated = ms(pr.updatedAt);
    if (Number.isNaN(newest) || updated > newest) {
      newest = updated;
      newestTime = pr.updatedAt;
    }
    const wantActivity = needsActivity(cursor, pr);
    if (wantActivity && !activity.ok) {
      deferred += 1;
      continue;
    }
    const emit = (spec: PollEventSpec): void => {
      const event = pollEvent(pr.ref, defaultForgeId, spec);
      if (event === null) skipped += 1;
      else events.push(event);
    };
    const head = { headSha: pr.headSha, headBranch: pr.headBranch, baseBranch: pr.baseBranch };
    const open = pr.state === "open";
    const textDigest = digest(pr);
    const still = seen?.updatedAt === pr.updatedAt;
    const turn =
      (still ? (seen.turn ?? 0) : 0) + (still && fieldsDiffer(seen, pr, textDigest) ? 1 : 0);
    const stamp = turn === 0 ? pr.updatedAt : `${pr.updatedAt}#${String(turn)}`;

    if (seen === undefined) {
      if (open && emitOnFirstSight) {
        // Opening is the one pull request change whose actor a listing shows: the author.
        const payload = { ...head, ...actor(pr.author) };
        emit({ kind: "pr.opened", action: "opened", pin: stamp, payload });
      }
    } else if (seen.state === "open" && !open) {
      const payload = { ...head, merged: pr.state === "merged" };
      emit({ kind: "pr.closed", action: "closed", pin: stamp, payload });
    } else if (open) {
      if (seen.state !== "open") {
        emit({ kind: "pr.reopened", action: "reopened", pin: stamp, payload: head });
      }
      if (seen.headSha !== pr.headSha) {
        // With the time: a head that goes back to an earlier commit is a new change.
        const pin = `${pr.headSha}:${stamp}`;
        emit({ kind: "pr.synchronize", action: "synchronize", pin, payload: head });
      }
      if (seen.textDigest !== textDigest) {
        emit({ kind: "pr.edited", action: "edited", pin: stamp, payload: head });
      }
      for (const label of pr.labels.filter((name) => !seen.labels.includes(name))) {
        const pin = `${label}:${stamp}`;
        const by = labelActors?.[label];
        const known = by?.id === undefined || by.id === "" ? null : actor(by);
        emit({
          kind: "pr.labeled",
          action: "labeled",
          // With a known actor each label keeps its own job: the bot's own label, which is
          // dropped, must not replace a queued one that a human added.
          ...(known === null
            ? {}
            : { discriminator: createHash("sha256").update(label).digest("hex").slice(0, 16) }),
          pin,
          payload: { ...head, label, ...known },
        });
      }
      for (const label of seen.labels.filter((name) => !pr.labels.includes(name))) {
        const pin = `${label}:${stamp}`;
        emit({ kind: "pr.unlabeled", action: "unlabeled", pin, payload: { ...head, label } });
      }
    }

    // A pull request first met after the first pass may already have activity. The poll before
    // may have missed it (a listing can skip a row while it is paged), so it counts from there.
    // On the first pass what exists is taken as seen, except what is too recent to be sure of.
    const from = ms(cursor?.sinceBefore ?? cursor?.since ?? null);
    const start: ActivityMark = {
      at: new Date((Number.isNaN(from) ? now : from) - margin).toISOString(),
      recent: {},
    };
    let comments = seen?.comments ?? start;
    let reviews = seen?.reviews ?? start;
    const commentsFrom = seen === undefined ? start.at : (seen.commentsFrom ?? null);
    let knownComments = seen?.knownComments;
    let reviewVersions = seen?.reviewVersions;
    let threads = seen?.threads;
    // Read because it changed, or read again although it did not. Never on the first pass.
    const useActivity = activity.ok && (wantActivity || (open && seen?.state === "open"));
    if (useActivity) {
      const body = (text: string): { body?: string } =>
        text.length <= maxBody ? { body: text } : {};
      const timedComments = activity.value.comments.map((comment: Comment) => ({
        comment,
        id: comment.id,
        time: comment.updatedAt ?? comment.createdAt,
      }));
      const { complete } = activity.value;
      const read = timedComments.map(({ id, time }) => commentDigest(id, time));
      for (const [index, { comment, id, time }] of timedComments.entries()) {
        const late = complete && appearedLate(seen, time, read[index] ?? "");
        if (!late && !isNew(comments, time, id)) continue;
        const edited = comment.updatedAt !== undefined && comment.updatedAt !== comment.createdAt;
        emit({
          kind: "comment",
          action: edited ? "edited" : "created",
          discriminator: id,
          pin: time,
          // `time` is the comment's update time (creation time when never edited): its version.
          payload: {
            commentId: id,
            editVersion: time,
            ...actor(comment.author),
            ...body(comment.body),
          },
        });
      }
      const timedReviews = activity.value.reviews
        .filter((review: Review) => review.state !== "pending")
        .map((review) => {
          // The same function the webhook adapter uses, so both paths spell one version alike.
          const editVersion = reviewEditVersion(review.state, review.submittedAt, review.body);
          const version = editVersion ?? `${review.state}:`;
          return { review, id: review.id, time: review.submittedAt, editVersion, version };
        });
      for (const { review, id, editVersion, version } of timedReviews) {
        if (!isNewReview(seen, reviews, review, version)) continue;
        emit({
          kind: "review",
          action: reviewAction(seen, review),
          discriminator: id,
          pin: version,
          payload: {
            reviewId: id,
            ...(editVersion === undefined ? {} : { editVersion }),
            reviewState: review.state,
            ...actor(review.author),
            headSha: review.commit ?? pr.headSha,
            ...body(review.body),
          },
        });
      }
      const threaded = threadChange(threads, activity.value.threads);
      if (threaded !== null) {
        emit({
          kind: "review",
          action: "thread",
          // Its own key per change, so the bot's own reply cannot replace a queued one by a human.
          discriminator: `threads-${threaded.pin}`,
          pin: threaded.pin,
          payload: { headSha: pr.headSha, ...threaded.actor },
        });
      }
      threads = Object.fromEntries(activity.value.threads.map((t) => [t.id, threadVersion(t)]));
      comments = advance(comments, timedComments, now, margin);
      knownComments = [...new Set(complete ? read : [...(knownComments ?? []), ...read])];
      reviews = advance(reviews, timedReviews, now, margin);
      reviewVersions = Object.fromEntries(timedReviews.map(({ id, version }) => [id, version]));
    }
    prs[key] = {
      state: pr.state,
      headSha: pr.headSha,
      labels: [...pr.labels],
      textDigest,
      updatedAt: pr.updatedAt,
      comments,
      ...(commentsFrom === null ? {} : { commentsFrom }),
      ...(knownComments === undefined ? {} : { knownComments }),
      reviews,
      ...(reviewVersions === undefined ? {} : { reviewVersions }),
      ...(threads === undefined ? {} : { threads }),
      ...((useActivity && activity.value.complete) || seen === undefined
        ? { activityAt: observation.observedAt.toISOString() }
        : seen.activityAt === undefined
          ? {}
          : { activityAt: seen.activityAt }),
      ...(turn === 0 ? {} : { turn }),
    };
  }

  const forgetBefore = now - (options.forgetClosedAfterMs ?? 30 * DAY_MS);
  // Compared with `<` so an entry with an unreadable time (NaN) is kept, not forgotten.
  const kept = Object.fromEntries(
    Object.entries(prs).filter(
      ([, seen]) => seen.state === "open" || !(ms(seen.updatedAt) < forgetBefore),
    ),
  );
  const next = (since: string | null, baselineAt: string | null): PollDiff => ({
    events,
    cursor: {
      version: 1,
      since,
      ...(since !== null && cursor?.since != null && cursor.since !== since
        ? { sinceBefore: cursor.since }
        : cursor?.sinceBefore === undefined
          ? {}
          : { sinceBefore: cursor.sinceBefore }),
      baselineAt,
      prs: kept,
    },
    deferred,
    skipped,
  });

  const previous = cursor?.since ?? null;
  const baselineAt = cursor === null ? observation.observedAt.toISOString() : cursor.baselineAt;
  // Something is still unread: `since` must not move past it.
  if (deferred > 0) return next(previous, previous === null ? baselineAt : null);
  if (previous === null) {
    // The first pass is complete. Activity counts from when it began, less the clock margin.
    const started = ms(baselineAt);
    const bound = (Number.isNaN(started) ? now : started) - margin;
    return next(
      new Date(Number.isNaN(newest) ? bound : Math.min(newest, bound)).toISOString(),
      null,
    );
  }
  return next(newestTime !== null && newest > ms(previous) ? newestTime : previous, null);
}
