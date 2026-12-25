import { ingestOnce } from "../../core/processedEvents.js";
import type { JobStore, ProcessedEventStore } from "../../core/types.js";
import type { TickContext, TickResult, TickTask } from "../../core/types.js";
import { RateLimited, deliveryOf, isHostError, jobOf, repoKeyFor } from "../../forge/types.js";
import type { Comment, PrFilter, PrRef, PullRequest } from "../../forge/types.js";
import type { RepoRef, Review, Target } from "../../forge/types.js";
import { readable, unreadable } from "../types.js";
import { diffRepo, needsActivity } from "./diff.js";
import type { DiffOptions, ObservedPr, PollCursorStore } from "./types.js";
import type { RepoCursor, RepoObservation } from "./types.js";

/** The forge reads polling makes. `CodeHost.prs.list`, `comments.list` and `reviews.list` satisfy it. */
export interface PollSource {
  /** Every match, or a thrown `HostError("truncated")`. */
  listPrs(repo: RepoRef, filter: PrFilter): Promise<PullRequest[]>;
  listComments(target: Target, options?: { since?: string }): Promise<Comment[]>;
  listReviews(pr: PrRef): Promise<Review[]>;
}

/** Tuning for one poll. */
export interface PollOptions extends DiffOptions {
  /** Most pull requests whose activity is read per repository per poll; the rest wait for the next poll. Default 50. */
  readonly maxActivityReads?: number;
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
  readonly options?: PollOptions;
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

/**
 * Reads the listing and the activity the diff needs. A failed activity read
 * marks that one pull request unreadable and the others carry on; a rate
 * limit stops further activity reads. A failed listing throws.
 */
export async function observeRepo(
  source: PollSource,
  cursor: RepoCursor | null,
  repo: RepoRef,
  observedAt: Date,
  maxActivityReads: number,
): Promise<{ observation: RepoObservation; rateLimitedUntil?: Date }> {
  const since = cursor?.since ?? null;
  // The first pass looks at open pull requests only; afterwards every state, bounded by time.
  const filter: PrFilter =
    since === null ? { state: "open" } : { state: "all", updatedSince: since };
  const listed = await source.listPrs(repo, filter);
  const prs: ObservedPr[] = [];
  let reads = 0;
  let limited: Date | undefined;
  for (const pr of listed) {
    if (!needsActivity(cursor, pr)) {
      prs.push({ pr, activity: unreadable("unreadable", "not needed") });
    } else if (limited !== undefined) {
      prs.push({ pr, activity: unreadable("rate-limited") });
    } else if (reads >= maxActivityReads) {
      prs.push({ pr, activity: unreadable("unreadable", "deferred to the next poll") });
    } else {
      reads += 1;
      const mark = cursor?.prs[String(pr.ref.number)]?.comments.at ?? since;
      try {
        const [comments, reviews] = await Promise.all([
          source.listComments({ kind: "pr", ...pr.ref }, mark === null ? {} : { since: mark }),
          source.listReviews(pr.ref),
        ]);
        prs.push({ pr, activity: readable({ comments, reviews }) });
      } catch (err) {
        if (err instanceof RateLimited) limited = err.resetAt;
        const why = err instanceof RateLimited ? "rate-limited" : "unreadable";
        prs.push({ pr, activity: unreadable(why) });
      }
    }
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
 */
export async function pollRepo(deps: PollDeps, repo: RepoRef, now: Date): Promise<RepoPollResult> {
  const repoKey = repoKeyFor(repo, deps.defaultForgeId);
  const stored = await deps.cursors.load(repoKey);
  const cursor = stored?.cursor ?? null;
  const { observation, rateLimitedUntil } = await observeRepo(
    deps.sourceFor(repo.forgeId),
    cursor,
    repo,
    now,
    deps.options?.maxActivityReads ?? 50,
  );
  const diff = diffRepo(cursor, observation, deps.defaultForgeId, deps.options);
  let enqueued = 0;
  let duplicates = 0;
  const ingest = { jobs: deps.jobs, processed: deps.processedEvents, now: () => now };
  for (const event of diff.events) {
    const result = await ingestOnce(ingest, deliveryOf(event), [jobOf(event)]);
    if (result.duplicate) duplicates += 1;
    else enqueued += 1;
  }
  const cursorSaved = await deps.cursors.save(repoKey, diff.cursor, stored?.revision ?? null);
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

/** The id of the polling tick task. */
export const POLL_TASK_ID = "ingest.poll";

/**
 * The polling ingest as a tick task: the forge-neutral baseline for an
 * installation without inbound webhooks, and a safety net beside them.
 *
 * Like webhook ingest it decides nothing: it turns observed changes into
 * deliveries and jobs. It keeps no state in the process, needs no file
 * system, and is safe to run late, twice or on several hosts at once. One
 * repository failing does not stop the others; a rate limit skips the rest
 * of that forge until a later tick.
 */
export function createPollTask(deps: PollDeps): TickTask {
  return {
    id: POLL_TASK_ID,
    needs: [],
    async run(ctx: TickContext): Promise<TickResult> {
      const counts = { repos: 0, failed: 0, events: 0, enqueued: 0, duplicates: 0, deferred: 0 };
      const limitedForges = new Set<string>();
      for (const repo of deps.repos()) {
        if (ctx.signal.aborted) break;
        if (limitedForges.has(repo.forgeId)) continue;
        const fields = { repo: repo.slug, forge: repo.forgeId };
        try {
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
        }
      }
      const summary = `polled ${String(counts.repos)} repositories, ${String(counts.enqueued)} new events`;
      return { summary, counts };
    },
  };
}
