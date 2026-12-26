import type { Db } from "./db.js";
import type { JsonValue } from "./types.js";
import { fencedWrite } from "./ownershipFence.js";
import type { FencedStoreOptions } from "./ownershipFence.js";

/**
 * Which scan a stored result is of. `scripts`: whether the change touches a
 * script that CI calls. `base-changes`: whether a merge of the base branch in
 * it left out a change of the base.
 */
export type ScanKind = "secrets" | "vulnerabilities" | "scripts" | "base-changes";

/**
 * Everything a scan result depends on. A result counts only where all of it
 * is equal: another head, a base that moved or was replaced, or a changed
 * scanner configuration is a scan that has not been made.
 */
export interface ScanSubject {
  /** The immutable id of the repository, never its name: a renamed or re-created one is told apart. */
  readonly repoId: string;
  readonly pr: number;
  readonly kind: ScanKind;
  readonly head: string;
  /** The tip of the base branch the head was compared with. */
  readonly base: string;
  /** A digest of the scanner's rules and settings. */
  readonly configHash: string;
}

/**
 * One stored finding: names and numbers. A base-changes finding may also carry
 * the bounded text of lines that were not found. Matched secrets are never among it.
 */
export type StoredFinding = Readonly<Record<string, string | number | boolean | readonly string[]>>;

/** A conclusive result. A scan that failed or saw only part has none. */
export interface ScanResult {
  readonly outcome: "clean" | "blocked";
  readonly findings: readonly StoredFinding[];
}

/** The remembered outcomes of the security scans. */
export interface ScanResultStore {
  /**
   * The result for exactly this subject, or null. With `maxAgeMs`, a result
   * of a scan that started longer ago counts as absent, by the store's clock.
   */
  find(subject: ScanSubject, maxAgeMs?: number): Promise<ScanResult | null>;
  /**
   * When the scan behind the stored result for exactly this subject started,
   * whatever its age, as an opaque text; null when there is no result.
   */
  scannedAt(subject: ScanSubject): Promise<string | null>;
  /**
   * The base of a stored `clean` result that differs from the subject only in
   * its base and is no older than `maxAgeMs`; null when there is none.
   */
  cleanAtOtherBase(subject: ScanSubject, maxAgeMs?: number): Promise<string | null>;
  /**
   * Makes the `clean` result for the base `from` the one for the subject's
   * base. False when it is no longer there. The caller has shown that a scan
   * would be given nothing new. The time of the scan stays, so moving a
   * result never makes it younger.
   */
  moveToBase(threadKey: string, subject: ScanSubject, from: string): Promise<boolean>;
  /**
   * Remembers a result in place of the pull request's older one of the same
   * kind. `elapsedMs` is how long ago the scan started. `threadKey` names
   * the thread the ownership fence is checked for; it is not stored. `kept`
   * is what the next scan can use whatever the head and the base are then.
   */
  save(
    threadKey: string,
    subject: ScanSubject,
    result: ScanResult,
    elapsedMs: number,
    kept?: JsonValue,
  ): Promise<void>;
  /** What the newest scan of this kind and configuration kept, for any head and base; null when nothing. */
  kept(subject: Omit<ScanSubject, "head" | "base">): Promise<unknown>;
  /**
   * Remembers what a scan learned about single merges, without an answer for
   * the head. A row that holds only this is not a result.
   */
  keep(
    threadKey: string,
    subject: Omit<ScanSubject, "head" | "base">,
    kept: JsonValue,
  ): Promise<void>;
}

/** Findings kept of one scan: only the newest facts matter, and a pull request can hold very many. */
export const MAX_FINDINGS = 200;
/** Characters kept of each text of a finding. */
export const MAX_TEXT = 300;

/** Postgres stores neither NUL nor half a surrogate pair; paths and package names are untrusted. */
function storable(finding: StoredFinding): StoredFinding {
  return Object.fromEntries(
    Object.entries(finding).map(([name, value]) => [
      name,
      typeof value === "string"
        ? value.slice(0, MAX_TEXT).replace(/\0|\p{Surrogate}/gu, "\uFFFD")
        : value,
    ]),
  );
}

/**
 * Scan results on Postgres.
 *
 * Invariants: a write commits only while this instance owns the repository;
 * writing the same result twice, or two results at once, leaves one row, the
 * one of the scan that started last; a stored result is never returned for
 * anything but the subject it was made for; an age that is not a positive
 * number finds nothing.
 */
export class PgScanResultStore implements ScanResultStore {
  constructor(
    private readonly db: Db,
    private readonly options: FencedStoreOptions,
  ) {}

  async find(subject: ScanSubject, maxAgeMs?: number): Promise<ScanResult | null> {
    if (maxAgeMs !== undefined && !(Number.isFinite(maxAgeMs) && maxAgeMs > 0)) return null;
    const { rows } = await this.db.retry("replay-safe", () =>
      this.db.query<ScanResult>(
        `SELECT outcome, findings FROM scan_result
          WHERE repo_id = $1 AND pr = $2 AND kind = $3
            AND head_sha = $4 AND base_sha = $5 AND config_hash = $6
            AND outcome IS NOT NULL
            AND ($7::float8 IS NULL
                 OR scanned_at > clock_timestamp() - $7::float8 * interval '1 millisecond')`,
        [...keyOf(subject), maxAgeMs ?? null],
      ),
    );
    const row = rows[0];
    return row === undefined ? null : { outcome: row.outcome, findings: row.findings };
  }

  async scannedAt(subject: ScanSubject): Promise<string | null> {
    const { rows } = await this.db.retry("replay-safe", () =>
      this.db.query<{ at: string }>(
        `SELECT extract(epoch FROM scanned_at)::text AS at FROM scan_result
          WHERE repo_id = $1 AND pr = $2 AND kind = $3
            AND head_sha = $4 AND base_sha = $5 AND config_hash = $6
            AND outcome IS NOT NULL`,
        keyOf(subject),
      ),
    );
    return rows[0]?.at ?? null;
  }

  async cleanAtOtherBase(subject: ScanSubject, maxAgeMs?: number): Promise<string | null> {
    if (maxAgeMs !== undefined && !(Number.isFinite(maxAgeMs) && maxAgeMs > 0)) return null;
    const { rows } = await this.db.retry("replay-safe", () =>
      this.db.query<{ base: string }>(
        `SELECT base_sha AS base FROM scan_result
          WHERE repo_id = $1 AND pr = $2 AND kind = $3
            AND head_sha = $4 AND base_sha <> $5 AND config_hash = $6
            AND outcome = 'clean'
            AND ($7::float8 IS NULL
                 OR scanned_at > clock_timestamp() - $7::float8 * interval '1 millisecond')`,
        [...keyOf(subject), maxAgeMs ?? null],
      ),
    );
    return rows[0]?.base ?? null;
  }

  async moveToBase(threadKey: string, subject: ScanSubject, from: string): Promise<boolean> {
    return fencedWrite(this.db, this.options.fence, threadKey, "replay-safe", async (tx) => {
      const { rows } = await tx.query(
        `UPDATE scan_result SET base_sha = $5
          WHERE repo_id = $1 AND pr = $2 AND kind = $3
            AND head_sha = $4 AND base_sha IN ($5, $7) AND config_hash = $6
            AND outcome = 'clean'
          RETURNING 1`,
        [...keyOf(subject), from],
      );
      return rows.length === 1;
    });
  }

  async save(
    threadKey: string,
    subject: ScanSubject,
    result: ScanResult,
    elapsedMs: number,
    kept?: JsonValue,
  ): Promise<void> {
    const findings = JSON.stringify(result.findings.slice(0, MAX_FINDINGS).map(storable));
    await fencedWrite(this.db, this.options.fence, threadKey, "replay-safe", (tx) =>
      tx.query(
        `INSERT INTO scan_result
           (repo_id, pr, kind, head_sha, base_sha, config_hash, outcome, findings, scanned_at, kept)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb,
                 clock_timestamp() - $9::float8 * interval '1 millisecond', $10::jsonb)
         ON CONFLICT (repo_id, pr, kind) DO UPDATE
           SET head_sha = EXCLUDED.head_sha, base_sha = EXCLUDED.base_sha,
               config_hash = EXCLUDED.config_hash, outcome = EXCLUDED.outcome,
               findings = EXCLUDED.findings, scanned_at = EXCLUDED.scanned_at,
               kept = EXCLUDED.kept
           WHERE scan_result.outcome IS NULL
              OR scan_result.scanned_at <= EXCLUDED.scanned_at`,
        [
          ...[...keyOf(subject), result.outcome, findings, Math.max(0, elapsedMs)],
          kept === undefined ? null : JSON.stringify(kept),
        ],
      ),
    );
  }

  async kept(subject: Omit<ScanSubject, "head" | "base">): Promise<unknown> {
    const { repoId, pr, kind, configHash } = subject;
    const { rows } = await this.db.retry("replay-safe", () =>
      this.db.query<{ kept: unknown }>(
        `SELECT kept FROM scan_result
          WHERE repo_id = $1 AND pr = $2 AND kind = $3 AND config_hash = $4`,
        [repoId, pr, kind, configHash],
      ),
    );
    return rows[0]?.kept ?? null;
  }

  async keep(
    threadKey: string,
    subject: Omit<ScanSubject, "head" | "base">,
    kept: JsonValue,
  ): Promise<void> {
    const { repoId, pr, kind, configHash } = subject;
    // The head column cannot be empty, and this row is not an answer: outcome stays null.
    await fencedWrite(this.db, this.options.fence, threadKey, "replay-safe", (tx) =>
      tx.query(
        `INSERT INTO scan_result
           (repo_id, pr, kind, head_sha, base_sha, config_hash, outcome, findings, scanned_at, kept)
         VALUES ($1, $2, $3, $4, $4, $5, NULL, '[]'::jsonb, clock_timestamp(), $6::jsonb)
         ON CONFLICT (repo_id, pr, kind) DO UPDATE
           SET kept = EXCLUDED.kept,
               config_hash = CASE
                 WHEN scan_result.outcome IS NULL THEN EXCLUDED.config_hash
                 ELSE scan_result.config_hash
               END
           WHERE scan_result.outcome IS NULL
              OR scan_result.config_hash = EXCLUDED.config_hash`,
        [repoId, pr, kind, "-", configHash, JSON.stringify(kept)],
      ),
    );
  }
}

function keyOf(subject: ScanSubject): (string | number)[] {
  const { repoId, pr, kind, head, base, configHash } = subject;
  return [repoId, pr, kind, head, base, configHash];
}
