/**
 * Ingest-side deduplication by object version, shared by webhook ingest and
 * polling ingest.
 *
 * A comment that arrives by webhook and is then seen by a poll (or the other
 * way round) carries two different delivery ids, and the queue's dedupe key
 * only merges jobs that are still queued. Once the first job has finished,
 * the second delivery used to enqueue the same work again. Both ingest paths
 * go through {@link ingestOnce}, which writes one durable record keyed by
 * forge, repository, object and edit version in the transaction that
 * enqueues the job.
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

function sameKey(a: ProcessedEventKey, b: ProcessedEventKey): boolean {
  return (
    a.forgeId === b.forgeId &&
    a.repo === b.repo &&
    a.objectId === b.objectId &&
    a.editVersion === b.editVersion
  );
}

/** Distinct keys in one fixed order, so two transactions never take the same rows in opposite orders. */
function distinctSorted(keys: readonly ProcessedEventKey[]): ProcessedEventKey[] {
  const spelled = (key: ProcessedEventKey): string =>
    JSON.stringify([key.forgeId, key.repo, key.objectId, key.editVersion]);
  const distinct = keys.filter((key, index) => keys.findIndex((k) => sameKey(k, key)) === index);
  return distinct.sort((a, b) => {
    const left = spelled(a);
    const right = spelled(b);
    return left < right ? -1 : left > right ? 1 : 0;
  });
}

/**
 * Records a delivery and enqueues its jobs unless every job is about an
 * object version that was already taken in, by whichever ingest path.
 *
 * Invariants:
 * - Recording the keys and enqueueing the jobs is ONE transaction of the job
 *   store: each key is inserted (doing nothing on conflict) on the ingest
 *   transaction, and the jobs are enqueued only when that admits them. Any
 *   number of simultaneous arrivals of one object version, by webhook and by
 *   poll, therefore enqueue it once; there is no window between "is it
 *   recorded?" and "record it".
 * - A duplicate is reported (`duplicate: true`, nothing enqueued) only when
 *   every job has a key and none of the keys was new. A job without a key is
 *   always ingested.
 * - A failure anywhere rolls back keys and jobs together, so it loses
 *   nothing: the next delivery of the same object version is ingested.
 * - An error from either store propagates. The caller answers "not now"
 *   (webhook: 503; poll: the cursor is not advanced) and the event comes back.
 * - A job store that returns without having consulted the admission is
 *   refused with an error: it cannot give the guarantee above.
 */
export async function ingestOnce(
  deps: IngestOnceDeps,
  delivery: NewDelivery,
  jobs: readonly NewJob[],
): Promise<IngestResult> {
  const keys = jobs.map(processedEventKeyOf);
  const threadOf = (key: ProcessedEventKey): string | null =>
    jobs.find((job) => {
      const own = processedEventKeyOf(job);
      return own !== null && sameKey(own, key);
    })?.threadKey ?? null;
  const present = distinctSorted(keys.filter((key) => key !== null));
  if (present.length === 0) return deps.jobs.ingest(delivery, jobs);
  const everyJobKeyed = keys.every((key) => key !== null);
  const at = deps.now();
  let consulted = false;
  const result = await deps.jobs.ingest(delivery, jobs, async (tx) => {
    consulted = true;
    const processed = deps.processed.within(tx);
    let anyNew = false;
    for (const key of present) {
      if (await processed.record(key, delivery.deliveryId, at, threadOf(key))) anyNew = true;
    }
    return anyNew || !everyJobKeyed;
  });
  if (!consulted) {
    throw new Error("job store ingested without consulting the admission; atomic ingest required");
  }
  return result;
}
