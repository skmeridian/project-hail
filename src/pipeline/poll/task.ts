import { ingestOnce } from "../../core/processedEvents.js";
import type { JobStore, ProcessedEventStore } from "../../core/types.js";
import type { TickContext, TickResult, TickTask } from "../../core/types.js";
import { RateLimited, deliveryOf, isHostError, jobOf } from "../../forge/types.js";
import { repoKeyFor, threadKeyFor } from "../../forge/types.js";
import type { Actor, Comment, PrFilter, PrRef, PullRequest } from "../../forge/types.js";
import type { RepoRef, Review, ReviewThread, Target } from "../../forge/types.js";
import type { OptInStore } from "../handlers/deps.js";
import { readable, unreadable } from "../types.js";
import { diffRepo, completeReadDue, needsActivity } from "./diff.js";
import type { DiffOptions, ObservedPr, PollCursorStore } from "./types.js";
import type { RepoCursor, RepoObservation } from "./types.js";

/** The forge reads polling makes. `CodeHost.prs.list`, `prs.get`, `comments.list`, `reviews.list` and `threads.list` satisfy it. */
export interface PollSource {
  /** Every match, or a thrown `HostError("truncated")`. */
  listPrs(repo: RepoRef, filter: PrFilter): Promise<PullRequest[]>;
  getPr(pr: PrRef): Promise<PullRequest>;
  listComments(target: Target, options?: { since?: string }): Promise<Comment[]>;
  listReviews(pr: PrRef): Promise<Review[]>;
  listThreads(pr: PrRef): Promise<ReviewThread[]>;
  /**
   * The forge's immutable id of the repository that has the name now. Absent where the adapter
   * cannot read one; a cursor is then taken for the repository's by its name alone.
   */
  stableId?(repo: RepoRef): Promise<string>;
  /** Who applied a label the pull request carries (`EditHistory.labelAppliedBy`). Absent where the forge cannot say. */
  labelAppliedBy?(pr: PrRef, label: string): Promise<Actor | null>;
}

/** Tuning for one poll. */
export interface PollOptions extends DiffOptions {
  /**
   * Most pull requests whose activity is read per repository per poll, and
   * separately most that are read because the listing lacks them; the rest
   * wait for the next poll. Default 50.
   */
  readonly maxActivityReads?: number;
  /**
   * The activity of an opted-in pull request is read again, completely, this
   * long after the last complete read, although its update time did not move.
   * Default 1 hour.
   */
  readonly rereadActivityMs?: number;
}

/** What the polling task is built from. */
export interface PollDeps {
  /** The repositories to poll, read each tick so configuration changes apply. */
  repos(): readonly RepoRef[];
  /** The source for a forge id. May throw for an unknown id; that repository is then reported as failed. */
  sourceFor(forgeId: string): PollSource;
  readonly cursors: PollCursorStore;
  readonly jobs: Pick<JobStore, "ingest">;
  /**
   * The record of object versions already taken in, shared with webhook
   * ingest, so a comment that also arrived by webhook is enqueued once.
   */
  readonly processedEvents: ProcessedEventStore;
  readonly defaultForgeId: string;
  /**
   * The opt-in records. Only opted-in pull requests are read again every
   * hour. Required, so that no composition re-reads every open pull request
   * because it forgot to say which ones matter.
   */
  readonly optIns: Pick<OptInStore, "get">;
  /**
   * Asks for the sole right to poll a repository now. Null: another process
   * is polling it, and this pass leaves it out. It saves requests; two polls
   * at once would still queue each change once.
   */
  readonly claimRepo?: (repoKey: string) => Promise<(() => Promise<void>) | null>;
  /**
   * The id of the repository a name is held for, because it is not the one
   * an operator agreed to; null when the name is not held. No job of a held
   * repository runs, so it is polled once, for a cursor to start from, and
   * then left alone. Absent: nothing is ever held.
   */
  readonly heldId?: (repo: RepoRef) => Promise<string | null>;
  readonly options?: PollOptions;
}

/**
 * True while polling a held repository would only pile up jobs that cannot
 * run. Its cursor stays where the first pass left it, so the first poll after
 * the confirmation finds everything that happened meanwhile.
 */
async function waitsForConfirmation(deps: PollDeps, repo: RepoRef): Promise<boolean> {
  const heldId = (await deps.heldId?.(repo)) ?? null;
  if (heldId === null) return false;
  const stored = await deps.cursors.load(repoKeyFor(repo, deps.defaultForgeId));
  return stored?.cursor.repoId === heldId && stored.cursor.baselineAt === null;
}

/** What one repository's poll did. */
export interface RepoPollResult {
  readonly events: number;
  /** Events that created or refreshed a job. */
  readonly enqueued: number;
  /** Events whose delivery id, or whose comment or review version, was already recorded. */
  readonly duplicates: number;
  readonly deferred: number;
  readonly skipped: number;
  /** False when another host advanced the cursor first. */
  readonly cursorSaved: boolean;
  /** Set when the forge said "not now"; the rest of that forge is left for a later tick. */
  readonly rateLimitedUntil?: Date;
}

/** How one observation is bounded. */
export interface ObserveLimits {
  /** Most activity reads, and separately most reads of pull requests missing from the listing. */
  readonly maxReads: number;
  /** A complete read older than this is repeated although nothing seems to have changed. */
  readonly rereadMs: number;
  /** How far before the last known point the activity of a pull request met for the first time is listed. */
  readonly marginMs: number;
}

/** The time comments are listed from: the pull request's own mark, else where the diff starts a new one. */
function listFrom(cursor: RepoCursor | null, number: number, marginMs: number): string | undefined {
  const own = cursor?.prs[String(number)]?.comments.at;
  if (own != null) return own;
  const from = Date.parse(cursor?.sinceBefore ?? cursor?.since ?? "");
  return Number.isNaN(from) ? undefined : new Date(from - marginMs).toISOString();
}

/** Longest a stored "not before" holds, so a wrong reset time cannot stop polling for good. */
const MAX_PAUSE_MS = 60 * 60_000;

/** The time a rate-limited forge is left alone until. */
function pauseUntil(resetAt: Date, now: Date): Date {
  return new Date(Math.min(resetAt.getTime(), now.getTime() + MAX_PAUSE_MS));
}

const NO_CURSOR: RepoCursor = { version: 1, since: null, baselineAt: null, prs: {} };

/**
 * Reads the listing and the activity the diff needs.
 *
 * Invariants:
 * - Every open pull request is listed on every poll, without a time bound.
 *   Nothing here relies on the order of a listing or on when a forge says a
 *   pull request was updated, so none can stay unseen behind another one.
 * - An open pull request the cursor knows and the listing lacks is read on
 *   its own: it was closed, or the forge's paging skipped it.
 * - A failed read leaves out, or marks unreadable, that one pull request;
 *   the next poll tries again. A rate limit stops further reads. A failed
 *   listing throws.
 * - Pull requests that changed are read before those read again for age.
 * - A read for age lists every comment, whatever the mark says. So does the
 *   read of a changed pull request once it is due, or a busy one would never
 *   be read completely.
 */
export async function observeRepo(
  source: PollSource,
  cursor: RepoCursor | null,
  repo: RepoRef,
  observedAt: Date,
  limits: ObserveLimits,
  optedIn: (pr: PrRef) => Promise<boolean>,
): Promise<{ observation: RepoObservation; rateLimitedUntil?: Date }> {
  // Keyed by number: a pull request that moves while the listing is paged can be listed twice.
  const found = new Map<number, PullRequest>();
  for (const pr of await source.listPrs(repo, { state: "open" })) found.set(pr.ref.number, pr);
  let limited: Date | undefined;

  // Its own budget: one that can never be read must not hold up those that changed.
  let singles = 0;
  for (const [number, seen] of Object.entries(cursor?.prs ?? {})) {
    const ref: PrRef = { repo, number: Number(number) };
    if (seen.state !== "open" || found.has(ref.number)) continue;
    if (limited !== undefined || singles >= limits.maxReads) break;
    singles += 1;
    try {
      found.set(ref.number, await source.getPr(ref));
    } catch (err) {
      if (err instanceof RateLimited) limited = err.resetAt;
    }
  }

  let reads = 0;
  const activity = new Map<number, ObservedPr["activity"]>();
  const listed = [...found.values()];
  const changed = listed.filter((pr) => needsActivity(cursor, pr));
  const lastRead = (pr: PullRequest): string =>
    cursor?.prs[String(pr.ref.number)]?.activityAt ?? "";
  const due = (pr: PullRequest): boolean =>
    completeReadDue(cursor, pr, observedAt, limits.rereadMs);
  const aged = listed
    .filter((pr) => !needsActivity(cursor, pr) && due(pr))
    .sort((a, b) => (lastRead(a) < lastRead(b) ? -1 : lastRead(a) > lastRead(b) ? 1 : 0));
  for (const pr of [...changed, ...aged]) {
    const { number } = pr.ref;
    if (limited !== undefined) {
      activity.set(number, unreadable("rate-limited"));
      continue;
    }
    if (reads >= limits.maxReads) {
      activity.set(number, unreadable("unreadable", "deferred to the next poll"));
      continue;
    }
    if (!needsActivity(cursor, pr) && !(await optedIn(pr.ref))) continue;
    reads += 1;
    const mark = due(pr) ? undefined : listFrom(cursor, number, limits.marginMs);
    try {
      const [comments, reviews, threads] = await Promise.all([
        source.listComments({ kind: "pr", ...pr.ref }, mark === undefined ? {} : { since: mark }),
        source.listReviews(pr.ref),
        source.listThreads(pr.ref),
      ]);
      activity.set(number, readable({ comments, reviews, threads, complete: mark === undefined }));
    } catch (err) {
      if (err instanceof RateLimited) limited = err.resetAt;
      const why = err instanceof RateLimited ? "rate-limited" : "unreadable";
      activity.set(number, unreadable(why));
    }
  }
  const prs: ObservedPr[] = [];
  for (const pr of listed) {
    const read = activity.get(pr.ref.number) ?? unreadable("unreadable", "not needed");
    const before = cursor?.prs[String(pr.ref.number)];
    const labelActors: Record<string, Actor> = {};
    // A pull request left for the next poll reports no label now, so nothing is read for it.
    const reported = before !== undefined && (read.ok || !needsActivity(cursor, pr));
    for (const label of reported ? pr.labels : []) {
      if (source.labelAppliedBy === undefined || before?.labels.includes(label) === true) continue;
      if (limited !== undefined || reads >= limits.maxReads) break;
      reads += 1;
      try {
        const by = await source.labelAppliedBy(pr.ref, label);
        if (by !== null) labelActors[label] = by;
      } catch (err) {
        // Not known is reported as not known; the event itself is not held back.
        if (err instanceof RateLimited) limited = err.resetAt;
      }
    }
    prs.push({ pr, activity: read, labelActors });
  }
  const observation = { repo, observedAt, prs };
  return limited === undefined ? { observation } : { observation, rateLimitedUntil: limited };
}

/**
 * Polls one repository: load the cursor, observe, diff, ingest every event,
 * then store the cursor.
 *
 * The cursor is written only after every event was ingested, and with
 * compare-and-set. A crash in between, or a second host doing the same poll,
 * replays events whose delivery ids are already recorded, so nothing runs
 * twice and nothing is lost.
 *
 * The cursor is stored under the repository's name but belongs to its
 * immutable id. When another repository has taken the name, what the last
 * poll saw is not about it: it starts with a first pass.
 */
export async function pollRepo(deps: PollDeps, repo: RepoRef, now: Date): Promise<RepoPollResult> {
  const repoKey = repoKeyFor(repo, deps.defaultForgeId);
  const stored = await deps.cursors.load(repoKey);
  let cursor = stored?.cursor ?? null;
  let repoId: string | undefined;
  const source = deps.sourceFor(repo.forgeId);
  const { optIns } = deps;
  const optedIn = async (pr: PrRef): Promise<boolean> => {
    try {
      return (await optIns.get(threadKeyFor(pr, deps.defaultForgeId))) !== null;
    } catch {
      return true; // Unknown: one read too many is harmless, a missed change is not.
    }
  };
  const limits = {
    maxReads: deps.options?.maxActivityReads ?? 50,
    rereadMs: deps.options?.rereadActivityMs ?? 60 * 60_000,
    marginMs: deps.options?.clockSkewMs ?? 5 * 60_000,
  };
  const observe = async () => {
    repoId = await source.stableId?.(repo);
    if (repoId !== undefined && cursor?.repoId !== repoId) cursor = null;
    return observeRepo(source, cursor, repo, now, limits, optedIn);
  };
  const { observation, rateLimitedUntil } = await observe().catch(async (err: unknown) => {
    if (err instanceof RateLimited) {
      const notBefore = pauseUntil(err.resetAt, now).toISOString();
      const paused = { ...(cursor ?? NO_CURSOR), notBefore };
      await deps.cursors.save(repoKey, paused, stored?.revision ?? null);
    }
    throw err;
  });
  const diff = diffRepo(cursor, observation, deps.defaultForgeId, deps.options);
  let enqueued = 0;
  let duplicates = 0;
  const ingest = { jobs: deps.jobs, processed: deps.processedEvents, now: () => now };
  for (const event of diff.events) {
    const result = await ingestOnce(ingest, deliveryOf(event), [jobOf(event)]);
    if (result.duplicate) duplicates += 1;
    else enqueued += 1;
  }
  const next: RepoCursor = {
    ...diff.cursor,
    ...(repoId === undefined ? {} : { repoId }),
    ...(rateLimitedUntil === undefined
      ? {}
      : { notBefore: pauseUntil(rateLimitedUntil, now).toISOString() }),
  };
  const cursorSaved = await deps.cursors.save(repoKey, next, stored?.revision ?? null);
  const result = {
    events: diff.events.length,
    enqueued,
    duplicates,
    deferred: diff.deferred,
    skipped: diff.skipped,
    cursorSaved,
  };
  return rateLimitedUntil === undefined ? result : { ...result, rateLimitedUntil };
}

/** The id of the polling tick task. A process that polls several forges adds the forge id to it. */
export const POLL_TASK_ID = "ingest.poll";

/**
 * The polling ingest as a tick task: the forge-neutral baseline for an
 * installation without inbound webhooks, and a safety net beside them.
 *
 * Like webhook ingest it decides nothing: it turns observed changes into
 * deliveries and jobs. It keeps no state in the process, needs no file
 * system, and is safe to run late, twice or on several hosts at once. One
 * repository failing does not stop the others. A rate limit skips the rest
 * of that forge, and the time it ends is kept in the cursor, so later ticks
 * on any host leave the forge alone until then (at most an hour).
 */
export function createPollTask(deps: PollDeps): TickTask {
  return {
    id: POLL_TASK_ID,
    needs: [],
    async run(ctx: TickContext): Promise<TickResult> {
      const counts = { repos: 0, failed: 0, events: 0, enqueued: 0, duplicates: 0, deferred: 0 };
      const limitedForges = new Set<string>();
      const now = ctx.clock.now().getTime();
      for (const repo of deps.repos()) {
        if (limitedForges.has(repo.forgeId)) continue;
        // A cursor that cannot be loaded fails its own repository below.
        const stored = await deps.cursors
          .load(repoKeyFor(repo, deps.defaultForgeId))
          .catch(() => null);
        const until = Date.parse(stored?.cursor.notBefore ?? "");
        if (!(until > now)) continue;
        limitedForges.add(repo.forgeId);
        const fields = { repo: repo.slug, forge: repo.forgeId, until: new Date(until) };
        ctx.log.event("poll.rate-limited", fields);
      }
      for (const repo of deps.repos()) {
        if (ctx.signal.aborted) break;
        if (limitedForges.has(repo.forgeId)) continue;
        const fields = { repo: repo.slug, forge: repo.forgeId };
        let release: (() => Promise<void>) | null | undefined;
        try {
          release = await deps.claimRepo?.(repoKeyFor(repo, deps.defaultForgeId));
          if (release === null) {
            ctx.log.event("poll.repo.busy", fields);
            continue;
          }
          if (await waitsForConfirmation(deps, repo)) {
            ctx.log.event("poll.repo.held", fields);
            continue;
          }
          const result = await pollRepo(deps, repo, ctx.clock.now());
          counts.repos += 1;
          counts.events += result.events;
          counts.enqueued += result.enqueued;
          counts.duplicates += result.duplicates;
          counts.deferred += result.deferred;
          if (!result.cursorSaved) ctx.log.event("poll.cursor.conflict", fields);
          if (result.rateLimitedUntil !== undefined) {
            limitedForges.add(repo.forgeId);
            ctx.log.event("poll.rate-limited", { ...fields, until: result.rateLimitedUntil });
          }
          const { events, enqueued, duplicates, deferred, skipped } = result;
          ctx.log.event("poll.repo.done", {
            ...fields,
            events,
            enqueued,
            duplicates,
            deferred,
            skipped,
          });
        } catch (err) {
          if (err instanceof RateLimited) {
            limitedForges.add(repo.forgeId);
            ctx.log.event("poll.rate-limited", { ...fields, until: err.resetAt });
            continue;
          }
          counts.failed += 1;
          // The error kind only: a message could carry text from the forge.
          ctx.log.event("poll.repo.failed", {
            ...fields,
            error: isHostError(err) ? err.kind : "error",
          });
        } finally {
          // A lock whose connection was lost is gone already, and nothing done under it depends on it.
          await release?.().catch(() => undefined);
        }
      }
      const summary = `polled ${String(counts.repos)} repositories, ${String(counts.enqueued)} new events`;
      return { summary, counts };
    },
  };
}
