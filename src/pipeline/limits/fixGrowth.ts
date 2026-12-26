import { TransientError } from "../../core/types.js";
import type { EffectLedger, JsonObject, Logger } from "../../core/types.js";
import { rowInMode } from "../handlers/effect.js";
import { fixClaimsKeys } from "../handlers/fixClaims.js";
import type { FixTotals } from "./sizeTypes.js";

/**
 * Effect ledger rows with the size of the fixer's rounds, one per round, keyed
 * like the round's claims (`fixClaimsKey`). They are bound to no head, so a
 * retry command (`clearHead`) never removes one.
 */
export const FIX_SIZE_EFFECT = "fix-size";

/**
 * One round, as its row has it. `size` is null while the round has made no
 * commit that could be pushed.
 *
 * `unjudged` is set only beside `size: null`, and only from facts of the host:
 * its checks could not run, so nobody knows whether the commit was good.
 */
export interface FixSizeRow {
  readonly unjudged?: "infrastructure";
  readonly size: {
    /** The commit the round made. */
    readonly commit: string;
    /** Added plus removed lines of the round, without what the size limits leave out. */
    readonly lines: number;
    /** The size of the pull request before the first fix. Null: not known. */
    readonly before: number | null;
    /** Whether the commit reached the code host, or was stored in shadow mode. Null: not known. */
    readonly landed: boolean | null;
  } | null;
}

const isCount = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

/** The row as it is stored. */
export function toFixSizeDetail({ size, unjudged }: FixSizeRow): JsonObject {
  if (size !== null) return { size: { ...size } };
  return { size: null, ...(unjudged === undefined ? {} : { unjudged }) };
}

/** Reads a stored row; null for one that does not hold a round whole. */
export function parseFixSizeRow(detail: JsonObject | null | undefined): FixSizeRow | null {
  const size: unknown = detail?.["size"];
  if (size === null) {
    return {
      size,
      ...(detail?.["unjudged"] === "infrastructure" ? { unjudged: "infrastructure" } : {}),
    };
  }
  if (typeof size !== "object") return null;
  const { commit, lines, before, landed } = size as Readonly<Record<string, unknown>>;
  if (typeof commit !== "string" || !isCount(lines)) return null;
  if (before !== null && !isCount(before)) return null;
  if (landed !== null && typeof landed !== "boolean") return null;
  return { size: { commit, lines, before, landed } };
}

/** What {@link readFixTotals} reads. */
export interface FixTotalsDeps {
  readonly effects: Pick<EffectLedger, "get" | "confirm">;
  /**
   * Whether a commit is part of the pull request on the code host now. It
   * takes a checkout, so it is absent on a worker without git.
   */
  isOnCodeHost?(threadKey: string, commit: string): Promise<boolean>;
  readonly log: Pick<Logger, "event">;
}

/** Whose rounds are added up. */
export interface FixTotalsQuery {
  readonly threadKey: string;
  /** The head of the pull request. */
  readonly headSha: string;
  /**
   * `plan`: a job that starts no round asks. `start`: a round is about to
   * start. `push`: a round has run, and its checkout is still held.
   */
  readonly when: "plan" | "start" | "push";
  /** Rounds of the fixer by the commit they started from, as the step ledger counted them. */
  readonly rounds: Readonly<Record<string, number>>;
  /** Commits at which Hail ran a step, so each was the head of the pull request (or stored in shadow mode). */
  readonly seen: ReadonlySet<string>;
  readonly shadow: boolean;
  /** The size of the pull request now, or null when it is not measured. */
  readonly sizeNow: number | null;
}

type StoredSize = NonNullable<FixSizeRow["size"]>;

/**
 * Whether the commit of a round reached the code host.
 *
 * Not known is settled by the cheapest proof there is: Hail ran a step at the
 * commit, or the pull request still is where the round started. Otherwise the
 * commits of the pull request are read, once. A planning job leaves that to
 * the job that runs the round and counts nothing; before a push, where no
 * second checkout may be taken, the round counts.
 */
async function hasLanded(
  deps: FixTotalsDeps,
  { threadKey, headSha, when, seen, shadow }: FixTotalsQuery,
  startSha: string,
  ledgerKey: string,
  size: StoredSize,
): Promise<boolean> {
  if (seen.has(size.commit)) return true;
  if (size.landed !== null) return size.landed;
  if (shadow || headSha === startSha || when === "plan") return false;
  if (when === "push") return true;
  if (deps.isOnCodeHost === undefined) {
    throw new TransientError("whether a fix was pushed is not known, and this worker has no git");
  }
  const landed = await deps.isOnCodeHost(threadKey, size.commit);
  const detail = toFixSizeDetail({ size: { ...size, landed } });
  await deps.effects.confirm(threadKey, FIX_SIZE_EFFECT, ledgerKey, detail);
  deps.log.event("fix.size.settled", { threadKey, commit: size.commit, landed });
  return landed;
}

/**
 * Adds up what the fixer's rounds changed, for `fix.max_growth`.
 *
 * Invariants:
 * - Only rounds of the fixer are in the sum. What people push and what a merge
 *   of the base branch brings in never counts against the fixer.
 * - A round counts once its commit is known to be on the code host; one that
 *   was refused, stopped or overtaken counts nothing. Where a push ended
 *   without an answer, the next round finds out before it starts and stores
 *   it (see {@link hasLanded}).
 * - "Before" is the size when the first fix was pushed. It travels with every
 *   round after it and never moves, whoever pushes in between.
 * - A round without a readable row (lost, or from an earlier version) makes
 *   "before" unknown for good. It is never taken for a round that pushed
 *   nothing, so the limit falls back to its floor instead of starting anew.
 * - A round of shadow mode counts only while the repository is in shadow mode.
 */
export async function readFixTotals(
  deps: FixTotalsDeps,
  query: FixTotalsQuery,
): Promise<FixTotals> {
  const { threadKey, rounds, shadow, sizeNow } = query;
  let lines = 0;
  let missing = 0;
  const landedBefore: (number | null)[] = [];
  for (const [head, count] of Object.entries(rounds)) {
    for (const key of fixClaimsKeys(head, count)) {
      const stored = await rowInMode(
        deps.effects,
        { threadKey, kind: FIX_SIZE_EFFECT, key },
        shadow,
      );
      const row = parseFixSizeRow(stored?.detail);
      if (stored === null || row === null) {
        missing += 1;
        continue;
      }
      if (row.size === null) continue;
      if (!(await hasLanded(deps, query, head, stored.key, row.size))) continue;
      lines += row.size.lines;
      landedBefore.push(row.size.before);
    }
  }
  if (missing > 0) deps.log.event("limit.unknown-growth", { threadKey, rounds: missing });
  const [first = sizeNow] = landedBefore;
  const known = missing === 0 && !landedBefore.includes(null);
  return { changedLinesBefore: known ? first : null, changedLinesByFixes: lines };
}
