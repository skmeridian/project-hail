import type { Queryable, SqlParam } from "./db.js";
import type { JsonValue } from "./types.js";
import type {
  BuildItem,
  BuildItemInsert,
  BuildItemKey,
  BuildItemPatch,
  BuildItemState,
  BuildItemStore,
  BuildItemWrite,
  BuildOrder,
  BuildPullState,
  BuildRepo,
  BuildResult,
} from "./buildItems.js";
import {
  assertBuildKey,
  assertBuildPatch,
  assertBuildRepo,
  assertBuildState,
  assertOpeningPatch,
  assertRevision,
  normaliseInsert,
  normaliseTransition,
} from "./buildItems.js";

/**
 * Postgres store for `build_item` (`migrations/250_build_item.sql`).
 * The compare-and-set is one `UPDATE ... WHERE state = $from AND revision = $revision`,
 * so an order change and a state change cannot both land from the same read.
 * Nothing calls this yet.
 */

const SELECT = `SELECT forge, repo, issue, state, reason, opted_by, opted_at, text_hash, plan,
            pull_number, branch, marker, attempts, parent_issue, part, waits_for,
            order_kind, order_position, ordered_by, ordered_at, held, failure, failure_run,
            completion, pull_state, result, result_at, place_wait_at, revision,
            created_at, updated_at
     FROM build_item`;

interface Row {
  readonly forge: string;
  readonly repo: string;
  readonly issue: number;
  readonly state: string;
  readonly reason: string | null;
  readonly opted_by: string | null;
  readonly opted_at: Date | string | null;
  readonly text_hash: string | null;
  readonly plan: JsonValue | null;
  readonly pull_number: number | null;
  readonly branch: string | null;
  readonly marker: string | null;
  readonly attempts: number;
  readonly parent_issue: number | null;
  readonly part: number | null;
  readonly waits_for: number | null;
  readonly order_kind: string | null;
  readonly order_position: number | null;
  readonly ordered_by: string | null;
  readonly ordered_at: Date | string | null;
  readonly held: string | null;
  readonly failure: string | null;
  readonly failure_run: number;
  readonly completion: string | null;
  readonly pull_state: string | null;
  readonly result: unknown;
  readonly result_at: Date | string | null;
  readonly place_wait_at: Date | string | null;
  readonly revision: number;
  readonly created_at: Date | string;
  readonly updated_at: Date | string;
}

function asDate(value: Date | string): Date {
  return value instanceof Date ? value : new Date(value);
}

function optionalDate(value: Date | string | null): Date | null {
  return value === null ? null : asDate(value);
}

function completionOf(value: string | null): BuildItem["completion"] {
  if (value === null) return null;
  if (value === "full" || value === "partial") return value;
  throw new TypeError("build item: stored completion is not full or partial");
}

function pullStateOf(value: string | null): BuildPullState | null {
  if (value === null) return null;
  if (value === "open" || value === "closed" || value === "merged") return value;
  throw new TypeError("build item: stored pull state is not open, closed or merged");
}

function orderOf(row: Row): BuildOrder | null {
  if (
    row.order_kind === null &&
    row.order_position === null &&
    row.ordered_by === null &&
    row.ordered_at === null
  ) {
    return null;
  }
  const kind = row.order_kind;
  if (
    (kind === "next" || kind === "position" || kind === "not-now") &&
    row.ordered_by !== null &&
    row.ordered_at !== null &&
    (kind === "position" ? row.order_position !== null : row.order_position === null)
  ) {
    return {
      kind,
      position: row.order_position,
      by: row.ordered_by,
      at: asDate(row.ordered_at),
    };
  }
  throw new TypeError("build item: stored order is incomplete");
}

function failureOf(row: Row): BuildItem["failure"] {
  if (row.failure === null && row.failure_run === 0) return null;
  if (row.failure !== null && row.failure_run >= 1) {
    return { reason: row.failure, run: row.failure_run };
  }
  throw new TypeError("build item: stored failure is incomplete");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function resultOf(
  value: unknown,
  at: Date | string | null,
): Pick<BuildItem, "result" | "resultAt"> {
  if (value === null && at === null) return { result: null, resultAt: null };
  const parsed = typeof value === "string" ? parseJson(value) : value;
  if (!isRecord(parsed) || at === null)
    throw new TypeError("build item: stored result is incomplete");
  const commit = parsed["commit"];
  const planDigest = parsed["planDigest"];
  const base = parsed["base"];
  if (typeof commit !== "string" || typeof planDigest !== "string" || typeof base !== "string") {
    throw new TypeError("build item: stored result is incomplete");
  }
  const result: BuildResult = { commit, planDigest, base };
  return { result, resultAt: asDate(at) };
}

function parseJson(value: string): unknown {
  try {
    return JSON.parse(value) as unknown;
  } catch {
    throw new TypeError("build item: stored result is not JSON");
  }
}

function asRow(row: Row): BuildItem {
  const saved = resultOf(row.result, row.result_at);
  return {
    forge: row.forge,
    repo: row.repo,
    issue: row.issue,
    state: assertBuildState(row.state),
    reason: row.reason,
    optedBy: row.opted_by,
    optedAt: optionalDate(row.opted_at),
    textHash: row.text_hash,
    plan: row.plan,
    pullNumber: row.pull_number,
    branch: row.branch,
    marker: row.marker,
    attempts: row.attempts,
    parentIssue: row.parent_issue,
    part: row.part,
    waitsFor: row.waits_for,
    order: orderOf(row),
    held: row.held,
    failure: failureOf(row),
    completion: completionOf(row.completion),
    pullState: pullStateOf(row.pull_state),
    result: saved.result,
    resultAt: saved.resultAt,
    placeWaitAt: optionalDate(row.place_wait_at),
    revision: row.revision,
    createdAt: asDate(row.created_at),
    updatedAt: asDate(row.updated_at),
  };
}

function jsonParam(value: JsonValue | null): string | null {
  return value === null ? null : JSON.stringify(value);
}

function resultParam(value: BuildResult | null): string | null {
  if (value === null) return null;
  return JSON.stringify({ commit: value.commit, planDigest: value.planDigest, base: value.base });
}

function add(params: SqlParam[], sets: string[], column: string, value: SqlParam, cast = ""): void {
  params.push(value);
  sets.push(`${column} = $${String(params.length)}${cast}`);
}

function assignments(write: BuildItemWrite, patch: BuildItemPatch, params: SqlParam[]): string {
  const sets = ["state = $4", "revision = revision + 1", "updated_at = now()"];
  if (patch.reason !== undefined) add(params, sets, "reason", write.reason);
  if (patch.optedBy !== undefined) add(params, sets, "opted_by", write.optedBy);
  if (patch.optedAt !== undefined) add(params, sets, "opted_at", write.optedAt);
  if (patch.textHash !== undefined) add(params, sets, "text_hash", write.textHash);
  if (patch.plan !== undefined) add(params, sets, "plan", jsonParam(write.plan), "::jsonb");
  if (patch.pullNumber !== undefined) add(params, sets, "pull_number", write.pullNumber);
  if (patch.branch !== undefined) add(params, sets, "branch", write.branch);
  if (patch.marker !== undefined) add(params, sets, "marker", write.marker);
  if (patch.attempts !== undefined) add(params, sets, "attempts", write.attempts);
  if (patch.asPart !== undefined) {
    add(params, sets, "parent_issue", write.parentIssue);
    add(params, sets, "part", write.part);
  }
  if (patch.waitsFor !== undefined) add(params, sets, "waits_for", write.waitsFor);
  if (patch.order !== undefined) {
    add(params, sets, "order_kind", write.order?.kind ?? null);
    add(params, sets, "order_position", write.order?.position ?? null);
    add(params, sets, "ordered_by", write.order?.by ?? null);
    add(params, sets, "ordered_at", write.order?.at ?? null);
  }
  if (patch.held !== undefined) add(params, sets, "held", write.held);
  if (patch.failure !== undefined) {
    add(params, sets, "failure", write.failure?.reason ?? null);
    add(params, sets, "failure_run", write.failure?.run ?? 0);
  }
  if (patch.completion !== undefined) add(params, sets, "completion", write.completion);
  if (patch.pullState !== undefined) add(params, sets, "pull_state", write.pullState);
  if (patch.result !== undefined) {
    add(params, sets, "result", resultParam(write.result), "::jsonb");
    add(params, sets, "result_at", write.resultAt);
  }
  if (patch.placeWaitAt !== undefined) add(params, sets, "place_wait_at", write.placeWaitAt);
  return sets.join(", ");
}

export function createPgBuildItemStore(db: Queryable): BuildItemStore {
  async function get(key: BuildItemKey): Promise<BuildItem | null> {
    assertBuildKey(key);
    const result = await db.query<Row>(`${SELECT} WHERE forge = $1 AND repo = $2 AND issue = $3`, [
      key.forge,
      key.repo,
      key.issue,
    ]);
    const row = result.rows[0];
    return row === undefined ? null : asRow(row);
  }

  return {
    get,

    async insert(row: BuildItemInsert): Promise<boolean> {
      const write = normaliseInsert(row);
      const result = await db.query(
        `INSERT INTO build_item (
           forge, repo, issue, state, reason, opted_by, opted_at, text_hash, plan,
           pull_number, branch, marker, attempts, parent_issue, part, waits_for,
           order_kind, order_position, ordered_by, ordered_at, held, failure, failure_run,
           completion, pull_state, result, result_at, place_wait_at
         ) VALUES (
           $1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb,
           $10, $11, $12, $13, $14, $15, $16,
           $17, $18, $19, $20, $21, $22, $23,
           $24, $25, $26::jsonb, $27, $28
         )
         ON CONFLICT (forge, repo, issue) DO NOTHING`,
        [
          row.forge,
          row.repo,
          row.issue,
          write.state,
          write.reason,
          write.optedBy,
          write.optedAt,
          write.textHash,
          jsonParam(write.plan),
          write.pullNumber,
          write.branch,
          write.marker,
          write.attempts,
          write.parentIssue,
          write.part,
          write.waitsFor,
          write.order?.kind ?? null,
          write.order?.position ?? null,
          write.order?.by ?? null,
          write.order?.at ?? null,
          write.held,
          write.failure?.reason ?? null,
          write.failure?.run ?? 0,
          write.completion,
          write.pullState,
          resultParam(write.result),
          write.resultAt,
          write.placeWaitAt,
        ],
      );
      return result.rowCount === 1;
    },

    async compareAndSet(
      key: BuildItemKey,
      from: BuildItemState,
      revision: number,
      to: BuildItemState,
      patch: BuildItemPatch = {},
    ): Promise<boolean> {
      assertBuildKey(key);
      assertBuildState(from);
      assertRevision(revision);
      assertBuildState(to);
      assertBuildPatch(patch);
      assertOpeningPatch(to, patch);
      const current = await get(key);
      if (current === null || current.state !== from || current.revision !== revision) return false;
      const write = normaliseTransition(current, to, patch);
      const params: SqlParam[] = [key.forge, key.repo, key.issue, to, from, revision];
      const set = assignments(write, patch, params);
      const result = await db.query(
        `UPDATE build_item SET ${set}
         WHERE forge = $1 AND repo = $2 AND issue = $3 AND state = $5 AND revision = $6`,
        params,
      );
      return result.rowCount === 1;
    },

    async parts(repo: BuildRepo, parent: number): Promise<readonly BuildItem[]> {
      assertBuildKey({ ...repo, issue: parent });
      const result = await db.query<Row>(
        `${SELECT} WHERE forge = $1 AND repo = $2 AND parent_issue = $3 ORDER BY part, issue`,
        [repo.forge, repo.repo, parent],
      );
      return result.rows.map(asRow);
    },

    async inFlight(repo: BuildRepo): Promise<readonly BuildItem[]> {
      assertBuildRepo(repo.forge, repo.repo);
      const result = await db.query<Row>(
        `${SELECT} WHERE forge = $1 AND repo = $2 AND state IN ('opening', 'open') ORDER BY issue`,
        [repo.forge, repo.repo],
      );
      return result.rows.map(asRow);
    },
  };
}
