import { z } from "zod";

import type { Actor, Comment, IsoTime, PullRequest, RepoRef, Review } from "../../forge/types.js";
import type { ReviewThread } from "../../forge/types.js";
import type { Readable } from "../types.js";

/**
 * How far activity (comments or reviews) of one pull request has been seen.
 * Everything timed before `at` is seen. An item timed at or after it is seen
 * only when `recent` holds its id with the same time. `at` stays a margin
 * behind the newest item, so an item that becomes visible late, with an
 * earlier time than one already read, is still found. `at: null` means
 * nothing is seen yet.
 */
export interface ActivityMark {
  readonly at: IsoTime | null;
  readonly recent: Readonly<Record<string, IsoTime>>;
}

/** What the last poll saw of one pull request. Compared with the next listing to find what changed. */
export interface SeenPr {
  readonly state: "open" | "closed" | "merged";
  readonly headSha: string;
  readonly labels: readonly string[];
  /** Digest of the title, body, base branch and draft flag. Text is never stored in the cursor. */
  readonly textDigest: string;
  readonly updatedAt: IsoTime;
  readonly comments: ActivityMark;
  /**
   * Comments timed before this existed when polling began, and are never
   * reported. Absent in cursors from before this was kept; `comments.at` then
   * decides.
   */
  readonly commentsFrom?: IsoTime | undefined;
  /**
   * A short digest of the id and time of every comment read. A complete read
   * reports a comment that is not among them, however old its time is.
   */
  readonly knownComments?: readonly string[] | undefined;
  readonly reviews: ActivityMark;
  /**
   * The version of every review at the last read, by review id. A dismissal
   * or an edit keeps the submission time, so `reviews` alone cannot show it.
   * Absent until the reviews were read once; `reviews` then decides.
   */
  readonly reviewVersions?: Readonly<Record<string, string>> | undefined;
  /**
   * The review threads at the last read, by thread id: how many published
   * entries each had and a digest of them. Absent until they were read once.
   */
  readonly threads?: Readonly<Record<string, string>> | undefined;
  /** When the activity was last read completely, or taken as seen. Absent in cursors from before this was kept. */
  readonly activityAt?: IsoTime | undefined;
  /** How many changes were seen without `updatedAt` moving; keeps their delivery ids apart. Absent: none. */
  readonly turn?: number | undefined;
}

/**
 * The polling state of one repository. Plain JSON, so it can live in a
 * `jsonb` column. It holds no pull request text and no credential.
 */
export interface RepoCursor {
  readonly version: 1;
  /** The newest update seen. Null until the first full pass completes. Listings do not depend on it. */
  readonly since: IsoTime | null;
  /** `since` before it last moved. Activity of a pull request first met after the first pass is new from here on. */
  readonly sinceBefore?: IsoTime | undefined;
  /** The forge asked not to be read before this. Kept so that the next tick, on any host, obeys it. */
  readonly notBefore?: IsoTime | undefined;
  /** When the first pass started; bounds `since` once that pass completes. Null afterwards. */
  readonly baselineAt: IsoTime | null;
  /** The immutable id of the repository this is about. Absent where the forge adapter cannot read one. */
  readonly repoId?: string | undefined;
  /** Keyed by pull request number in decimal. */
  readonly prs: Readonly<Record<string, SeenPr>>;
}

const markSchema = z.strictObject({
  at: z.string().nullable(),
  recent: z.record(z.string(), z.string()),
});
const seenSchema = z.strictObject({
  state: z.enum(["open", "closed", "merged"]),
  headSha: z.string(),
  labels: z.array(z.string()),
  textDigest: z.string(),
  updatedAt: z.string(),
  comments: markSchema,
  commentsFrom: z.string().optional(),
  knownComments: z.array(z.string()).optional(),
  reviews: markSchema,
  reviewVersions: z.record(z.string(), z.string()).optional(),
  threads: z.record(z.string(), z.string()).optional(),
  activityAt: z.string().optional(),
  turn: z.number().int().positive().optional(),
});
const cursorSchema = z.strictObject({
  version: z.literal(1),
  since: z.string().nullable(),
  sinceBefore: z.string().optional(),
  notBefore: z.string().optional(),
  baselineAt: z.string().nullable(),
  repoId: z.string().optional(),
  prs: z.record(z.string().regex(/^[1-9][0-9]*$/u), seenSchema),
});

/**
 * Validates a cursor read back from storage. Returns null for anything that
 * is not a well-formed version-1 cursor; the caller then starts over from a
 * first pass, which is safe because delivery ids make replays harmless.
 */
export function parseRepoCursor(value: unknown): RepoCursor | null {
  const parsed = cursorSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

/** A cursor as stored, with the revision used for compare-and-set. */
export interface StoredCursor {
  readonly cursor: RepoCursor;
  readonly revision: number;
}

/**
 * Durable polling cursors, one per repository key. Rows live in Postgres;
 * an in-memory fake exists for tests.
 *
 * Invariant: `save` is compare-and-set on the revision, so when two hosts
 * poll the same repository at once only one cursor write wins and the other
 * returns false. Losing is harmless: both ingested the same delivery ids.
 */
export interface PollCursorStore {
  load(repoKey: string): Promise<StoredCursor | null>;
  /** Writes the cursor if the stored revision is still `expectedRevision` (null: no row yet). */
  save(repoKey: string, cursor: RepoCursor, expectedRevision: number | null): Promise<boolean>;
}

/** The comments, reviews and review threads read for one pull request. */
export interface PrActivityRead {
  readonly comments: readonly Comment[];
  readonly reviews: readonly Review[];
  readonly threads: readonly ReviewThread[];
  /** Every comment was listed, not only those from the cursor's mark on. */
  readonly complete: boolean;
}

/** One pull request from the listing, with its activity where that was needed and could be read. */
export interface ObservedPr {
  readonly pr: PullRequest;
  readonly activity: Readable<PrActivityRead>;
  /** Who applied each newly seen label, where the forge names the account. A label left out has no known actor. */
  readonly labelActors?: Readonly<Record<string, Actor>>;
}

/** Everything one poll read about a repository. */
export interface RepoObservation {
  readonly repo: RepoRef;
  /** The host clock when the listing was read. */
  readonly observedAt: Date;
  readonly prs: readonly ObservedPr[];
}

/** Tuning for the diff. Every field has a default. */
export interface DiffOptions {
  /** Emit `pr.opened` for an open pull request seen for the first time. Default true. */
  readonly emitOnFirstSight?: boolean;
  /** Closed pull requests are dropped from the cursor this long after their last update. Default 30 days. */
  readonly forgetClosedAfterMs?: number;
  /** Margin for clock difference between the host and the forge, and for items that become visible late. Default 5 minutes. */
  readonly clockSkewMs?: number;
  /** Comment and review bodies longer than this are left out of the payload. Default 16000. */
  readonly maxBodyChars?: number;
}
