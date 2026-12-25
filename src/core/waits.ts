import { randomUUID } from "node:crypto";

import type { Db } from "./db.js";
import { asJsonObject, isRecord } from "./jobRow.js";
import { fencedWrite, OwnershipLostError } from "./ownershipFence.js";
import type { FencedStoreOptions, WriteFence } from "./ownershipFence.js";
import { upsertJobs } from "./queueSql.js";
import { isJobKind } from "./types.js";
import type { NewJob, PayloadMergers, WaitExpiryAction, WaitFollowUp } from "./types.js";
import type { WaitOptions, WaitRecord, WaitStore, WaitTrigger } from "./types.js";

const COLUMNS = `thread_key, head, reason, resume_on, created_at, expires_at, on_expiry, follow_up`;

interface WaitRow {
  readonly thread_key: string;
  readonly head: string;
  readonly reason: string;
  readonly resume_on: readonly string[];
  readonly created_at: Date;
  readonly expires_at: Date | null;
  readonly on_expiry: string;
  readonly follow_up: unknown;
}

function toFollowUp(value: unknown): WaitFollowUp | undefined {
  if (!isRecord(value)) return undefined;
  const kind = value["kind"];
  if (typeof kind !== "string" || !isJobKind(kind)) return undefined;
  const dedupeKey = value["dedupeKey"];
  return {
    kind,
    payload: asJsonObject(value["payload"]),
    ...(typeof dedupeKey === "string" ? { dedupeKey } : {}),
  };
}

function toRecord(row: WaitRow): WaitRecord {
  const followUp = toFollowUp(row.follow_up);
  const onExpiry: WaitExpiryAction = row.on_expiry === "notice" ? "notice" : "resume";
  return {
    threadKey: row.thread_key,
    head: row.head,
    reason: row.reason,
    // Triggers are an open vocabulary in the row; a trigger this version does
    // not know simply never matches a resume it performs.
    resumeOn: row.resume_on as readonly WaitTrigger[],
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    onExpiry,
    ...(followUp !== undefined ? { followUp } : {}),
  };
}

/**
 * The job a wait hands over to. The dedupe key defaults to
 * `<threadKey>:<kind>`, so two waits of one thread ending at once queue one job.
 */
export function followUpJob(wait: Pick<WaitRecord, "threadKey" | "followUp">): NewJob | null {
  const followUp = wait.followUp;
  if (followUp === undefined) return null;
  return {
    kind: followUp.kind,
    threadKey: wait.threadKey,
    dedupeKey: followUp.dedupeKey ?? `${wait.threadKey}:${followUp.kind}`,
    payload: followUp.payload,
  };
}

/**
 * Why a wait may not be stored, or null. A wait that resumes on expiry (the
 * default) must name the job it resumes; without one the thread would be left
 * with no wait, no job and no notice when it runs out. A refusal is a
 * programming error in the caller.
 */
export function waitRefusal(reason: string, options: WaitOptions): TypeError | null {
  if ((options.onExpiry ?? "resume") !== "resume" || options.followUp !== undefined) return null;
  return new TypeError(
    `the wait ${JSON.stringify(reason)} resumes on expiry but names no follow-up job`,
  );
}

/** Orders waits by expiry (soonest first), then by age and reason, so results are deterministic. */
export function byExpiryThenAge(a: WaitRecord, b: WaitRecord): number {
  const expiry = (a.expiresAt?.getTime() ?? Infinity) - (b.expiresAt?.getTime() ?? Infinity);
  if (expiry !== 0 && !Number.isNaN(expiry)) return expiry;
  const age = a.createdAt.getTime() - b.createdAt.getTime();
  if (age !== 0) return age;
  return a.reason < b.reason ? -1 : a.reason > b.reason ? 1 : 0;
}

/** Options for {@link PgWaitStore}. */
export interface WaitStoreOptions {
  /**
   * Expiry given to a wait whose caller named none, in seconds. Every wait
   * gets an expiry: a wait on an event that never comes must end on its own.
   */
  readonly defaultExpirySeconds?: number;
  /** Per-kind payload merges, for a follow-up that lands on a queued twin. */
  readonly payloadMerge?: PayloadMergers;
  /** Builds the notice job of an expired `notice` wait. Defaults to {@link expiryNoticeJob}. */
  readonly expiryNotice?: (wait: WaitRecord) => NewJob;
}

/** Options for {@link PgWaitStore}: the shared ones and the required ownership fence. */
export type PgWaitStoreOptions = WaitStoreOptions & FencedStoreOptions;

/** The notice kind carried by the job of a wait that ran out. */
export const WAIT_EXPIRED_NOTICE = "wait-expired";

/**
 * The `run.notice` job for a wait that expired with `onExpiry: "notice"`.
 * Its dedupe key names the wait's reason and head, so the same wait running
 * out twice at one head yields one notice. The payload is host-written; its
 * `notice` is the pipeline's notice kind of the same name.
 */
export function expiryNoticeJob(wait: WaitRecord): NewJob {
  return {
    kind: "run.notice",
    threadKey: wait.threadKey,
    dedupeKey: `${wait.threadKey}:run.notice:${WAIT_EXPIRED_NOTICE}:${wait.reason}:${wait.head}`,
    payload: {
      notice: WAIT_EXPIRED_NOTICE,
      reason: wait.reason,
      headSha: wait.head,
      detail: `The wait "${wait.reason}" ran out before anything it was waiting for happened.`,
    },
  };
}

/** A thread with a wait that ran out, and when the first of them did. */
interface DueThread {
  readonly thread_key: string;
  readonly due: string;
}

/** Threads looked up at a time by {@link PgWaitStore.takeExpired}. */
const DUE_PAGE = 100;

/** Default lifetime of a wait whose caller named no expiry: one day. */
export const DEFAULT_WAIT_EXPIRY_SECONDS = 86_400;

/**
 * Parked threads on Postgres. Removing a wait and enqueueing its follow-up
 * job are one transaction, so a crash between "woke up" and "enqueued"
 * cannot strand a thread; and each wait is handed to exactly one caller.
 * Every write runs behind the ownership fence, in the fence's transaction.
 */
export class PgWaitStore implements WaitStore {
  private readonly fence: WriteFence;
  private readonly defaultExpirySeconds: number;
  private readonly merges: PayloadMergers;
  private readonly expiryNotice: (wait: WaitRecord) => NewJob;

  constructor(
    private readonly db: Db,
    options: PgWaitStoreOptions,
  ) {
    this.fence = options.fence;
    this.defaultExpirySeconds = Math.max(
      1,
      options.defaultExpirySeconds ?? DEFAULT_WAIT_EXPIRY_SECONDS,
    );
    this.merges = options.payloadMerge ?? {};
    this.expiryNotice = options.expiryNotice ?? expiryNoticeJob;
  }

  async wait(
    threadKey: string,
    head: string,
    reason: string,
    resumeOn: readonly WaitTrigger[],
    expiresAt?: Date,
    options: WaitOptions = {},
  ): Promise<void> {
    const refusal = waitRefusal(reason, options);
    if (refusal !== null) throw refusal;
    await fencedWrite(this.db, this.fence, threadKey, "replay-safe", (tx) =>
      tx.query(
        `INSERT INTO thread_wait (thread_key, head, reason, resume_on, expires_at, on_expiry, follow_up)
         VALUES ($1, $2, $3, $4::text[],
                 COALESCE($5::timestamptz, now() + make_interval(secs => $6)), $7, $8::jsonb)
         ON CONFLICT (thread_key, head, reason) DO UPDATE
           SET resume_on = EXCLUDED.resume_on,
               expires_at = LEAST(thread_wait.expires_at, EXCLUDED.expires_at),
               on_expiry = EXCLUDED.on_expiry, follow_up = EXCLUDED.follow_up`,
        [
          threadKey,
          head,
          reason,
          [...resumeOn],
          expiresAt ?? null,
          this.defaultExpirySeconds,
          options.onExpiry ?? "resume",
          options.followUp === undefined ? null : JSON.stringify(options.followUp),
        ],
      ),
    );
  }

  /**
   * Replaying after a lost connection is safe for the thread: the follow-ups
   * were enqueued with the removal. The replay returns no records, which the
   * caller must read as "nothing left to resume here".
   */
  async resume(threadKey: string, trigger: WaitTrigger, head: string): Promise<WaitRecord[]> {
    // Every wait that listens for the trigger is removed, but only those
    // decided on the current head hand over and are returned: a decision
    // parked at an old commit must never resume against a new one.
    const removed = await this.take(
      threadKey,
      `DELETE FROM thread_wait WHERE thread_key = $1 AND $2 = ANY(resume_on) RETURNING ${COLUMNS}`,
      [threadKey, trigger],
      (wait) => (wait.head === head ? followUpJob(wait) : null),
    );
    return removed.filter((wait) => wait.head === head);
  }

  /**
   * A wait with `onExpiry: "notice"` hands over to its notice job, enqueued
   * in the transaction that removes it, and so does a stored wait with no
   * usable follow-up (written before {@link waitRefusal} existed): a
   * thread whose wait ran out is never left with no wait, no job and no notice.
   *
   * One transaction per thread, each behind that thread's fence: the waits of
   * a repository another instance owns are left for that instance and do not
   * use up `limit`. A hand-over that fails keeps its own waits, does not stop
   * the threads after it, and is thrown at the end.
   */
  async takeExpired(now: Date, limit: number): Promise<WaitRecord[]> {
    const taken: WaitRecord[] = [];
    const wanted = Math.max(0, Math.floor(limit));
    let failure: { readonly error: unknown } | null = null;
    let after: DueThread | null = null;
    while (taken.length < wanted) {
      const page: DueThread[] = await this.dueThreads(now, after);
      for (const due of page) {
        if (taken.length >= wanted) break;
        try {
          taken.push(...(await this.takeDue(due.thread_key, now, wanted - taken.length)));
        } catch (error) {
          if (!(error instanceof OwnershipLostError)) failure ??= { error };
        }
      }
      after = page.at(-1) ?? null;
      if (after === null || page.length < DUE_PAGE) break;
    }
    if (failure !== null) throw failure.error;
    return taken;
  }

  /** The next threads with a wait that ran out, longest overdue first. Nothing is locked. */
  private async dueThreads(now: Date, after: DueThread | null): Promise<DueThread[]> {
    // The time travels as text: a Date would cut it to milliseconds and lose the place.
    const result = await this.db.retry("replay-safe", () =>
      this.db.query<DueThread>(
        `SELECT thread_key, due::text AS due FROM (
           SELECT thread_key, min(expires_at) AS due FROM thread_wait
           WHERE expires_at <= $1 GROUP BY thread_key
         ) t
         WHERE $2::text IS NULL OR (due, thread_key) > ($2::timestamptz, $3::text)
         ORDER BY due, thread_key LIMIT $4`,
        [now, after?.due ?? null, after?.thread_key ?? null, DUE_PAGE],
      ),
    );
    return result.rows;
  }

  private takeDue(threadKey: string, now: Date, limit: number): Promise<WaitRecord[]> {
    return this.take(
      threadKey,
      `DELETE FROM thread_wait w
       USING (
         SELECT thread_key, head, reason FROM thread_wait
         WHERE expires_at <= $1 AND thread_key = $3
         ORDER BY expires_at
         LIMIT $2
         FOR UPDATE SKIP LOCKED
       ) due
       WHERE w.thread_key = due.thread_key AND w.head = due.head AND w.reason = due.reason
       RETURNING w.thread_key, w.head, w.reason, w.resume_on, w.created_at, w.expires_at,
                 w.on_expiry, w.follow_up`,
      [now, limit, threadKey],
      (wait) => (wait.onExpiry === "notice" ? null : followUpJob(wait)) ?? this.expiryNotice(wait),
    );
  }

  async list(threadKey: string): Promise<WaitRecord[]> {
    const result = await this.db.retry("replay-safe", () =>
      this.db.query<WaitRow>(
        `SELECT ${COLUMNS} FROM thread_wait WHERE thread_key = $1 ORDER BY created_at, head, reason`,
        [threadKey],
      ),
    );
    return result.rows.map(toRecord);
  }

  async clear(threadKey: string): Promise<number> {
    const result = await fencedWrite(this.db, this.fence, threadKey, "replay-safe", (tx) =>
      tx.query(`DELETE FROM thread_wait WHERE thread_key = $1`, [threadKey]),
    );
    return result.rowCount;
  }

  /** Removes waits and, in the same transaction, enqueues the job each one hands over to. */
  private take(
    threadKey: string,
    sql: string,
    params: readonly (string | number | Date)[],
    jobFor: (wait: WaitRecord) => NewJob | null,
  ): Promise<WaitRecord[]> {
    return fencedWrite(this.db, this.fence, threadKey, "replay-safe", async (tx) => {
      const removed = await tx.query<WaitRow>(sql, params);
      const waits = removed.rows.map(toRecord).sort(byExpiryThenAge);
      const jobs = waits.map(jobFor).filter((job): job is NewJob => job !== null);
      await upsertJobs(tx, jobs, this.merges, randomUUID);
      return waits;
    });
  }
}
