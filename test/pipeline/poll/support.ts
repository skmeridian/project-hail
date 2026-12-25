import type { IngestAdmission, IngestResult } from "../../../src/core/types.js";
import type { JobStore, NewDelivery, NewJob } from "../../../src/core/types.js";
import type { Comment, PullRequest, RepoRef, Review } from "../../../src/forge/types.js";
import type { ObservedPr, PrActivityRead } from "../../../src/pipeline/poll/index.js";
import type { RepoCursor, RepoObservation } from "../../../src/pipeline/poll/index.js";
import { readable, unreadable } from "../../../src/pipeline/types.js";
import { inMemoryTransaction } from "../../fakes/memoryTx.js";

export const DEFAULT_FORGE = "main";
export const widgets: RepoRef = { forgeId: DEFAULT_FORGE, slug: "octo-org/widgets" };
export const SHA_A = "a".repeat(40);
export const SHA_B = "b".repeat(40);

export const at = (minute: number, second = 0): string =>
  `2026-03-01T10:${String(minute).padStart(2, "0")}:${String(second).padStart(2, "0")}Z`;

export function pull(
  number: number,
  patch: Partial<PullRequest> = {},
  repo = widgets,
): PullRequest {
  return {
    ref: { repo, number },
    hostId: `opaque-${String(number)}`,
    state: "open",
    draft: false,
    title: "Add a widget",
    body: "Adds one widget.",
    author: { login: "alice" },
    headBranch: "feature/widget",
    headSha: SHA_A,
    headIsFork: false,
    baseBranch: "main",
    labels: [],
    requestedReviewers: [],
    updatedAt: at(0),
    url: `https://forge.example/${repo.slug}/pulls/${String(number)}`,
    ...patch,
  };
}

export function comment(id: string, createdAt: string, patch: Partial<Comment> = {}): Comment {
  return { id, author: { login: "bob" }, body: "bot:review", createdAt, ...patch };
}

export function review(id: string, submittedAt: string, patch: Partial<Review> = {}): Review {
  return {
    id,
    author: { login: "bob" },
    state: "changes_requested",
    body: "One thing to fix.",
    commit: SHA_A,
    submittedAt,
    ...patch,
  };
}

export function seen(pr: PullRequest, activity: Partial<PrActivityRead> = {}): ObservedPr {
  return {
    pr,
    activity: readable({ comments: [], reviews: [], threads: [], complete: false, ...activity }),
  };
}

export function unread(pr: PullRequest): ObservedPr {
  return { pr, activity: unreadable() };
}

export function observe(prs: readonly ObservedPr[], minute = 30, repo = widgets): RepoObservation {
  return { repo, observedAt: new Date(at(minute)), prs };
}

/** A cursor must survive storage as JSON unchanged. */
export function stored(cursor: RepoCursor): RepoCursor {
  return JSON.parse(JSON.stringify(cursor)) as RepoCursor;
}

/**
 * The two queue rules polling relies on, and nothing else: a delivery id is
 * recorded once, and at most one queued job exists per dedupe key (the
 * newest payload wins).
 */
export class IngestRecorder implements Pick<JobStore, "ingest"> {
  readonly deliveries = new Set<string>();
  readonly queued = new Map<string, NewJob>();
  /** Rejects the next `ingest` call. */
  failNext = false;

  ingest(
    delivery: NewDelivery,
    jobs: readonly NewJob[],
    admit?: IngestAdmission,
  ): Promise<IngestResult> {
    return inMemoryTransaction(async (tx) => {
      if (admit !== undefined && !(await admit(tx))) {
        return { duplicate: true, deliveryId: delivery.deliveryId, jobs: [] };
      }
      if (this.failNext) {
        this.failNext = false;
        throw new Error("store unavailable");
      }
      const deliveryId = delivery.deliveryId;
      if (this.deliveries.has(deliveryId)) return { duplicate: true, deliveryId, jobs: [] };
      this.deliveries.add(deliveryId);
      const results = jobs.map((job) => {
        const created = !this.queued.has(job.dedupeKey);
        this.queued.set(job.dedupeKey, job);
        return { jobId: job.dedupeKey, created };
      });
      return { duplicate: false, deliveryId, jobs: results };
    });
  }
}
