import { isDeepStrictEqual } from "node:util";

import type { Db } from "./db.js";
import { writeState } from "./stateRows.js";
import type { StateStoreOptions } from "./stateRows.js";

/**
 * What a live run would have done.
 *
 * - `would-merge`: every condition holds and none was missing.
 * - `would-merge-if`: every condition that could be judged holds, and
 *   `onlyIf` names what is not known. Never to be read as a pass.
 * - `would-not-merge`: `because` names what does not hold.
 * - `undecided`: a fact could not be read; `because` names it.
 */
export type ShadowOutcome = "would-merge" | "would-merge-if" | "would-not-merge" | "undecided";

/** One condition of a decision, in codes of the host. */
export interface ShadowReason {
  readonly condition: string;
  readonly reason: string;
  /** Who would be asked, for an external review: reviewer names of the configuration. */
  readonly names?: readonly string[];
  /** What a wait for approvals lacks and who can give it, in the host's own wording. */
  readonly missing?: string;
  /** The base branch it is about, its name cleaned, and the open pull request that is waited for. */
  readonly base?: { readonly branch: string; readonly stackedOn: number | null };
}

/** The notice a live run would have posted, in the host's own wording. It was not posted. */
export interface ShadowNotice {
  readonly posted: false;
  readonly kind: string;
  readonly reason: string;
  readonly what: string;
  readonly why: string;
  readonly actions: readonly string[];
}

/** A review the decision used, and the commit it is about. */
export interface ShadowReviewUsed {
  readonly source: string;
  readonly commit: string;
  readonly verdict: string;
}

/** What Hail would have done with a pull request at one head. */
export interface ShadowDecision {
  readonly threadKey: string;
  /** The head on the code host. */
  readonly headSha: string;
  /** The commit that was judged: `headSha`, or a stored fix built on it. */
  readonly commitSha: string;
  readonly outcome: ShadowOutcome;
  readonly because: readonly ShadowReason[];
  readonly onlyIf: readonly ShadowReason[];
  readonly review: ShadowReviewUsed | null;
  /** The external verdict that was used. Null: none was. */
  readonly external: ShadowReviewUsed | null;
  /**
   * The commit whose dependencies were really checked for known
   * vulnerabilities, and the result, for a stored fix. It is the pushed head
   * when the fix changed no dependency file. Absent: no result was used.
   */
  readonly vulnerabilities?: { readonly commit: string; readonly outcome: string };
  /** Open threads that do not count, because the fix answered them and a live run would have resolved them. */
  readonly resolvedByFix: number;
  readonly notice: ShadowNotice | null;
}

/** A stored decision, with its history in short. */
export interface StoredShadowDecision extends ShadowDecision {
  readonly firstAt: Date;
  readonly decidedAt: Date;
  /** How many different decisions were made at this head, this one included. */
  readonly decisions: number;
}

/** Which standing decision a new one may take the place of. */
export type ReplaceOnly = "any" | "same-commit";

/** True when `decision`, made at `at`, may be written where `known` stands. Pure. */
export function mayReplace(
  known: { readonly commitSha: string; readonly decidedAt: Date } | null,
  decision: Pick<ShadowDecision, "commitSha">,
  at: Date,
  onlyReplace: ReplaceOnly | undefined,
): boolean {
  if (known === null) return onlyReplace === undefined;
  if (known.decidedAt > at) return false;
  return onlyReplace !== "same-commit" || known.commitSha === decision.commitSha;
}

/** The decisions of shadow mode. Written for people; no rule of the pipeline reads them. */
export interface ShadowDecisionStore {
  /**
   * Stores a decision in place of an earlier one at the same head. What
   * stands there is read in the same write.
   *
   * Invariant: a decision never replaces one with a later `at`, so a worker
   * that lost its job and writes late changes nothing. Known gap: an equal
   * decision does not move the time, so a late answer still lands when the
   * jobs before and after it agreed; the gate's next look corrects it.
   *
   * @param at When the job that decided was taken up.
   * @param onlyReplace Writes only in place of a decision that stands at the
   * head: `any` one, or one about the `same-commit`.
   * @returns false when nothing was written: the same or a newer decision
   * stands, there is nothing to replace, or the repository is not in shadow mode.
   */
  record(decision: ShadowDecision, at: Date, onlyReplace?: ReplaceOnly): Promise<boolean>;
  /** The decision at a head, or null. */
  read(threadKey: string, headSha: string): Promise<StoredShadowDecision | null>;
}

type Detail = Omit<ShadowDecision, "threadKey" | "headSha" | "commitSha" | "outcome">;

interface Row {
  readonly commit_sha: string;
  readonly outcome: ShadowOutcome;
  readonly detail: Detail;
  readonly first_at: Date;
  readonly decided_at: Date;
  readonly decisions: number;
}

const COLUMNS = "commit_sha, outcome, detail, first_at, decided_at, decisions";

/** Shadow decisions on Postgres. Requires `migrations/200_shadow_decision.sql`. */
export class PgShadowDecisionStore implements ShadowDecisionStore {
  constructor(
    private readonly db: Db,
    private readonly options: StateStoreOptions,
  ) {}

  record(decision: ShadowDecision, at: Date, onlyReplace?: ReplaceOnly): Promise<boolean> {
    const { threadKey, headSha, commitSha, outcome, ...detail } = decision;
    // As the database hands it back, so that an equal decision compares equal.
    const stored = JSON.parse(JSON.stringify(detail)) as Detail;
    return writeState(this.db, this.options, threadKey, "replay-safe", async (tx, shadow) => {
      if (!shadow) return false;
      const { rows } = await tx.query<Row>(
        `SELECT ${COLUMNS} FROM shadow_decision WHERE thread_key = $1 AND head_sha = $2`,
        [threadKey, headSha],
      );
      const known = rows[0];
      // `writeState` lets one write per pull request run at a time, so this still holds below.
      const stands =
        known === undefined ? null : { commitSha: known.commit_sha, decidedAt: known.decided_at };
      if (!mayReplace(stands, decision, at, onlyReplace)) return false;
      const same =
        known?.commit_sha === commitSha &&
        known.outcome === outcome &&
        isDeepStrictEqual(known.detail, stored);
      if (same) return false;
      await tx.query(
        `INSERT INTO shadow_decision
           (thread_key, head_sha, commit_sha, outcome, detail, first_at, decided_at)
         VALUES ($1, $2, $3, $4, $5::jsonb, $6, $6)
         ON CONFLICT (thread_key, head_sha) DO UPDATE
           SET commit_sha = EXCLUDED.commit_sha, outcome = EXCLUDED.outcome,
               detail = EXCLUDED.detail, decided_at = EXCLUDED.decided_at,
               decisions = shadow_decision.decisions + 1`,
        [threadKey, headSha, commitSha, outcome, JSON.stringify(stored), at],
      );
      return true;
    });
  }

  async read(threadKey: string, headSha: string): Promise<StoredShadowDecision | null> {
    const { rows } = await this.db.query<Row>(
      `SELECT ${COLUMNS} FROM shadow_decision WHERE thread_key = $1 AND head_sha = $2`,
      [threadKey, headSha],
    );
    const row = rows[0];
    if (row === undefined) return null;
    return {
      ...{ threadKey, headSha, commitSha: row.commit_sha, outcome: row.outcome },
      ...row.detail,
      ...{ firstAt: row.first_at, decidedAt: row.decided_at, decisions: row.decisions },
    };
  }
}
