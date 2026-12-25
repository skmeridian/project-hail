/**
 * Ingest-side deduplication by object version, shared by webhook ingest and
 * polling ingest.
 *
 * A comment that arrives by webhook and is then seen by a poll (or the other
 * way round) carries two different delivery ids, and the queue's dedupe key
 * only merges jobs that are still queued. Once the first job has finished,
 * the second delivery used to enqueue the same work again. Both ingest paths
 * now go through {@link ingestOnce}, which consults one durable record keyed
 * by forge, repository, object and edit version.
 */
import type { IngestResult, JobStore, NewDelivery, NewJob } from "./types.js";
import type { ProcessedEventKey, ProcessedEventStore } from "./types.js";

/** The payload field that names each discrete object kind, and the prefix of its object id. */
const OBJECTS: Readonly<Record<string, { readonly field: string; readonly prefix: string }>> = {
  comment: { field: "commentId", prefix: "comment" },
  review: { field: "reviewId", prefix: "review" },
};

function text(value: unknown): string | null {
  return typeof value === "string" && value !== "" ? value : null;
}

/**
 * One spelling per instant: a forge can state the same time as
 * `2026-01-01T00:00:00Z` in one API and `2026-01-01T00:00:00.000+00:00` in
 * another. A value that is not a time is kept as it is (some forges version
 * by a counter).
 */
export function normaliseEditVersion(version: string): string {
  const trimmed = version.trim();
  if (!/^\d{4}-\d{2}-\d{2}[Tt ]/u.test(trimmed)) return trimmed;
  const ms = Date.parse(trimmed);
  return Number.isNaN(ms) ? trimmed : new Date(ms).toISOString();
}

/**
 * The object version a job is about, or null when the job has none. Pure.
 *
 * Only discrete events have one: a comment or a review, with the object's
 * id, its edit version, its forge and its repository all present in the
 * payload. A deletion has no version to compare and is never deduplicated
 * here. State-shaped events (a push, a head change, a label) are keyed
 * without an event id on purpose and are left to the queue. Null means
 * "ingest as before", never "duplicate".
 */
export function processedEventKeyOf(
  job: Pick<NewJob, "kind" | "payload">,
): ProcessedEventKey | null {
  const object = OBJECTS[job.kind];
  if (object === undefined) return null;
  if (job.payload["action"] === "deleted") return null;
  const forgeId = text(job.payload["forgeId"]);
  const repo = text(job.payload["repo"]);
  const id = text(job.payload[object.field]);
  const version = text(job.payload["editVersion"]);
  if (forgeId === null || repo === null || id === null || version === null) return null;
  const editVersion = normaliseEditVersion(version);
  if (editVersion === "") return null;
  return { forgeId, repo, objectId: `${object.prefix}:${id}`, editVersion };
}

/** What {@link ingestOnce} needs. */
export interface IngestOnceDeps {
  readonly jobs: Pick<JobStore, "ingest">;
  readonly processed: ProcessedEventStore;
  readonly now: () => Date;
}

/**
 * Records a delivery and enqueues its jobs unless every job is about an
 * object version that was already taken in, by whichever ingest path.
 *
 * Invariants:
 * - A duplicate is reported (`duplicate: true`, nothing enqueued) only when
 *   every job has a key and every key is recorded. A job without a key is
 *   always ingested.
 * - Keys are recorded after the store accepted the delivery, never before,
 *   so a failure in between loses nothing: the next delivery of the same
 *   object version is ingested again.
 * - An error from either store propagates. The caller answers "not now"
 *   (webhook: 503; poll: the cursor is not advanced) and the event comes back.
 */
export async function ingestOnce(
  deps: IngestOnceDeps,
  delivery: NewDelivery,
  jobs: readonly NewJob[],
): Promise<IngestResult> {
  const keys = jobs.map(processedEventKeyOf);
  if (keys.length > 0 && keys.every((key) => key !== null)) {
    let seen = true;
    for (const key of keys) {
      if (key !== null && !(await deps.processed.has(key))) {
        seen = false;
        break;
      }
    }
    if (seen) return { duplicate: true, deliveryId: delivery.deliveryId, jobs: [] };
  }
  const result = await deps.jobs.ingest(delivery, jobs);
  const at = deps.now();
  for (const key of keys) {
    if (key !== null) await deps.processed.record(key, delivery.deliveryId, at);
  }
  return result;
}
