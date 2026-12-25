import { randomUUID } from "node:crypto";

import type { Db } from "./db.js";
import { asJsonObject, isRecord } from "./jobRow.js";
import { writeState } from "./stateRows.js";
import type { StateStoreOptions } from "./stateRows.js";
import type { JobWriteMode, ReviewCoverage, VerdictLog, VerdictRecord } from "./types.js";

const COLUMNS = `thread_key, seq, head_sha, source, verdict, cycle, recorded_at, detail,
  carried_from, anchor_head, runner, model, effort, prompt_version, spec_lines, coverage`;

interface VerdictRow {
  readonly thread_key: string;
  readonly seq: number;
  readonly head_sha: string;
  readonly source: string;
  readonly verdict: "pass" | "changes";
  readonly cycle: number;
  readonly recorded_at: Date;
  readonly detail: unknown;
  readonly carried_from: string | null;
  readonly anchor_head: string | null;
  readonly runner: string | null;
  readonly model: string | null;
  readonly effort: string | null;
  readonly prompt_version: string | null;
  readonly spec_lines: string[] | null;
  readonly coverage: unknown;
}

/** Stored coverage, or undefined when it is not whole: coverage that cannot be read is not coverage. */
function toCoverage(value: unknown): ReviewCoverage | undefined {
  if (!isRecord(value)) return undefined;
  const { filesInDiff, filesRead, truncated } = value;
  return typeof filesInDiff === "number" &&
    typeof filesRead === "number" &&
    typeof truncated === "boolean"
    ? { filesInDiff, filesRead, truncated }
    : undefined;
}

function toRecord(row: VerdictRow): VerdictRecord {
  const coverage = toCoverage(row.coverage);
  return {
    threadKey: row.thread_key,
    seq: row.seq,
    headSha: row.head_sha,
    source: row.source,
    verdict: row.verdict,
    cycle: row.cycle,
    recordedAt: row.recorded_at,
    detail: asJsonObject(row.detail),
    ...(row.carried_from === null ? {} : { carriedFrom: row.carried_from }),
    ...(row.anchor_head === null ? {} : { anchorHead: row.anchor_head }),
    ...(row.runner === null ? {} : { runner: row.runner }),
    ...(row.model === null ? {} : { model: row.model }),
    ...(row.effort === null ? {} : { effort: row.effort }),
    ...(row.prompt_version === null ? {} : { promptVersion: row.prompt_version }),
    ...(row.spec_lines === null ? {} : { specLines: row.spec_lines }),
    ...(coverage === undefined ? {} : { coverage }),
  };
}

/** Postgres stores neither NUL nor half a surrogate pair; findings quote model output, which may hold either. */
function storable(text: string): string {
  return text.replace(/\0|\p{Surrogate}/gu, "\uFFFD");
}

function storableJson(value: object): string {
  return JSON.stringify(value, (_key, entry: unknown) =>
    typeof entry === "string" ? storable(entry) : entry,
  );
}

/**
 * The verdict log on Postgres. Append-only: this class has no way to change
 * or remove a record. Appends to one thread take turns, so `seq` has neither
 * a gap nor a duplicate, and an append whose answer was lost is recognised
 * by its id and not made twice.
 *
 * A verdict recorded in shadow mode is never returned once the repository is
 * live: a merge is decided only on verdicts recorded live.
 */
export class PgVerdictLog implements VerdictLog {
  constructor(
    private readonly db: Db,
    private readonly options: StateStoreOptions,
  ) {}

  async record(
    verdict: Omit<VerdictRecord, "recordedAt" | "seq">,
    writes?: JobWriteMode,
  ): Promise<void> {
    const id = randomUUID();
    await writeState(
      this.db,
      this.options,
      verdict.threadKey,
      "replay-safe",
      (tx, shadow) =>
        tx.query(
          `INSERT INTO verdict (id, thread_key, shadow, seq, head_sha, source, verdict, cycle, detail,
                              carried_from, anchor_head, runner, model, effort, prompt_version,
                              spec_lines, coverage)
         SELECT $1::uuid, $2::text, $3::boolean, COALESCE(max(seq), 0) + 1, $4, $5, $6, $7::int,
                $8::jsonb, $9, $10, $11, $12, $13, $14, $15::text[], $16::jsonb
         FROM verdict WHERE thread_key = $2::text AND shadow = $3::boolean
         ON CONFLICT (id) DO NOTHING`,
          [
            id,
            verdict.threadKey,
            shadow,
            verdict.headSha,
            verdict.source,
            verdict.verdict,
            verdict.cycle,
            storableJson(verdict.detail),
            verdict.carriedFrom ?? null,
            verdict.anchorHead ?? null,
            verdict.runner ?? null,
            verdict.model ?? null,
            verdict.effort ?? null,
            verdict.promptVersion ?? null,
            verdict.specLines?.map(storable) ?? null,
            verdict.coverage === undefined ? null : storableJson(verdict.coverage),
          ],
        ),
      writes,
    );
  }

  atHead(threadKey: string, headSha: string): Promise<VerdictRecord[]> {
    return this.select(
      `SELECT DISTINCT ON (source) ${COLUMNS} FROM verdict
       WHERE thread_key = $1 AND shadow = $2 AND head_sha = $3
       ORDER BY source, seq DESC`,
      threadKey,
      headSha,
    );
  }

  async latest(threadKey: string, source: string): Promise<VerdictRecord | null> {
    const rows = await this.select(
      `SELECT ${COLUMNS} FROM verdict
       WHERE thread_key = $1 AND shadow = $2 AND source = $3
       ORDER BY seq DESC LIMIT 1`,
      threadKey,
      source,
    );
    return rows[0] ?? null;
  }

  history(threadKey: string, source?: string): Promise<VerdictRecord[]> {
    return this.select(
      `SELECT ${COLUMNS} FROM verdict
       WHERE thread_key = $1 AND shadow = $2 AND ($3::text IS NULL OR source = $3::text)
       ORDER BY seq`,
      threadKey,
      source ?? null,
    );
  }

  private async select(
    sql: string,
    threadKey: string,
    third: string | null,
  ): Promise<VerdictRecord[]> {
    const shadow = await this.options.isShadow(threadKey);
    const result = await this.db.retry("replay-safe", () =>
      this.db.query<VerdictRow>(sql, [threadKey, shadow, third]),
    );
    return result.rows.map(toRecord);
  }
}
