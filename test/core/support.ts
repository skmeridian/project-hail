import { setImmediate } from "node:timers";
import type { ClaimedJob, Job, JobKind, JsonObject, NewJob } from "../../src/core/types.js";

/** Lets every pending promise continuation run. Uses the event loop, not time. */
export async function flush(turns = 5): Promise<void> {
  for (let i = 0; i < turns; i += 1) {
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
  }
}

/** A promise with its resolver, for holding a fake handler open. */
export interface Deferred<T> {
  readonly promise: Promise<T>;
  resolve(value: T): void;
  reject(error: unknown): void;
}

/** Creates a {@link Deferred}. */
export function deferred<T>(): Deferred<T> {
  let resolve: (value: T) => void = () => undefined;
  let reject: (error: unknown) => void = () => undefined;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** An invented job for a pull request of `octo-org/widgets`. */
export function newJob(kind: JobKind, pr = 1, payload: JsonObject = {}, suffix = ""): NewJob {
  const threadKey = `octo-org/widgets#${String(pr)}`;
  return { kind, threadKey, dedupeKey: `${threadKey}:${kind}${suffix}`, payload };
}

/** A claimed job that never touched a store, for loop tests that fake the claim. */
export function claimedJob(id: string, kind: JobKind, pr = 1): ClaimedJob {
  const at = new Date("2026-01-01T00:00:00.000Z");
  const threadKey = `octo-org/widgets#${String(pr)}`;
  const job: Job = {
    id,
    kind,
    dedupeKey: `${threadKey}:${kind}`,
    threadKey,
    payload: {},
    state: "claimed",
    attempts: 1,
    availableAt: at,
    claimedBy: "host-a:1:g1",
    claimedAt: at,
    heartbeatAt: at,
    lastActivityAt: null,
    finishedAt: null,
    error: null,
    outcome: null,
    deliveryId: null,
    createdAt: at,
  };
  return { job, lease: { jobId: id, workerId: "host-a:1:g1", attempt: 1 } };
}
