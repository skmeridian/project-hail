import { createHash } from "node:crypto";

import { reviewEditVersion } from "../../forge/reviewVersion.js";
import type { Actor, Comment, NormalisedEvent, PullRequest, Review } from "../../forge/types.js";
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
  const at = ms(mark.at);
  const t = ms(time);
  // An unreadable time is offered again every poll; its delivery id makes the repeat a duplicate.
  if (Number.isNaN(at) || Number.isNaN(t)) return true;
  if (t !== at) return t > at;
  return mark.ids !== null && !mark.ids.includes(id);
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

interface Timed {
  readonly id: string;
  readonly time: string;
}

function advance(mark: ActivityMark, items: readonly Timed[]): ActivityMark {
  let at = mark.at;
  let ids = mark.ids;
  for (const item of items) {
    const t = ms(item.time);
    if (Number.isNaN(t)) continue;
    const current = ms(at);
    if (Number.isNaN(current) || t > current) {
      at = item.time;
      ids = [item.id];
    } else if (t === current && ids !== null && !ids.includes(item.id)) {
      ids = [...ids, item.id];
    }
  }
  return { at, ids };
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
 * True when the comments and reviews of an unchanged open pull request are to
 * be read again because the last read is `rereadMs` old. A forge that does
 * not move the update time for a comment or a review change is caught here.
 */
export function rereadDue(
  cursor: RepoCursor | null,
  pr: PullRequest,
  now: Date,
  rereadMs: number,
): boolean {
  const seen = cursor?.prs[String(pr.ref.number)];
  if (seen === undefined || pr.state !== "open" || needsActivity(cursor, pr)) return false;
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
  const events: NormalisedEvent[] = [];
  const prs: Record<string, SeenPr> = { ...(cursor?.prs ?? {}) };
  let deferred = 0;
  let skipped = 0;
  let newest = Number.NaN;
  let newestTime: string | null = null;

  for (const { pr, activity } of observation.prs) {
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
        emit({ kind: "pr.labeled", action: "labeled", pin, payload: { ...head, label } });
      }
      for (const label of seen.labels.filter((name) => !pr.labels.includes(name))) {
        const pin = `${label}:${stamp}`;
        emit({ kind: "pr.unlabeled", action: "unlabeled", pin, payload: { ...head, label } });
      }
    }

    // A pull request first met after the first pass may already have activity. The poll before
    // may have missed it (a listing can skip a row while it is paged), so it counts from there.
    const from = cursor?.sinceBefore ?? cursor?.since ?? pr.updatedAt;
    const start: ActivityMark = { at: from, ids: null };
    let comments = seen?.comments ?? start;
    let reviews = seen?.reviews ?? start;
    let reviewVersions = seen?.reviewVersions;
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
      for (const { comment, id, time } of timedComments) {
        if (!isNew(comments, time, id)) continue;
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
      comments = advance(comments, timedComments);
      reviews = advance(reviews, timedReviews);
      reviewVersions = Object.fromEntries(timedReviews.map(({ id, version }) => [id, version]));
    }
    prs[key] = {
      state: pr.state,
      headSha: pr.headSha,
      labels: [...pr.labels],
      textDigest,
      updatedAt: pr.updatedAt,
      comments,
      reviews,
      ...(reviewVersions === undefined ? {} : { reviewVersions }),
      ...(useActivity || seen === undefined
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
    const skew = options.clockSkewMs ?? 5 * 60_000;
    const started = ms(baselineAt);
    const bound = (Number.isNaN(started) ? now : started) - skew;
    return next(
      new Date(Number.isNaN(newest) ? bound : Math.min(newest, bound)).toISOString(),
      null,
    );
  }
  return next(newestTime !== null && newest > ms(previous) ? newestTime : previous, null);
}
