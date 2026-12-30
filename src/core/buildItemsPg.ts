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
  BuildResultFacts,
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

const SELECT = `SELECT forge, repo_id, repo, issue, state, reason, opted_by, opted_at, text_hash, text_hash_at, plan,
            plan_number, plan_digest, plan_base, ruling, accepted_comment_id, accepted_text_digest, parts, unread_wait_at,
            bad_answers, plan_turn, plan_turn_at, turns_begun, runs_lost, replans, build_turn, build_base, unchecked_since, unchecked_tries,
            pull_number, branch, marker, attempts, parent_issue, part, waits_for,
            order_kind, order_position, ordered_by, ordered_at, held, failure, failure_run,
            completion, pull_state, result, result_at, result_facts, place_wait_at, round, pull_history,
            question_comment_id, question_at, notices, next_try_at, issue_state, issue_read_at, revision,
            created_at, updated_at, place
     FROM build_item`;

interface Row {
  readonly forge: string;
  readonly repo_id: string;
  readonly repo: string;
  readonly issue: number;
  readonly state: string;
  readonly reason: string | null;
  readonly opted_by: string | null;
  readonly opted_at: Date | string | null;
  readonly text_hash: string | null;
  readonly text_hash_at: Date | string | null;
  readonly plan: JsonValue | null;
  readonly plan_number: number;
  readonly plan_digest: string | null;
  readonly plan_base: string | null;
  readonly ruling: JsonValue | null;
  readonly accepted_comment_id: string | null;
  readonly accepted_text_digest: string | null;
  readonly parts: unknown;
  readonly unread_wait_at: Date | string | null;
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
  readonly bad_answers: number;
  readonly plan_turn: string | null;
  readonly plan_turn_at: Date | string | null;
  readonly turns_begun: number;
  readonly runs_lost: number;
  readonly replans: number;
  readonly build_turn: unknown;
  readonly build_base: string | null;
  readonly unchecked_since: Date | string | null;
  readonly unchecked_tries: number;
  readonly result_facts: unknown;
  readonly round: number;
  readonly pull_history: number[];
  readonly question_comment_id: string | null;
  readonly question_at: Date | string | null;
  readonly notices: unknown;
  readonly next_try_at: Date | string | null;
  readonly issue_state: "open" | "closed" | null;
  readonly issue_read_at: Date | string | null;
  readonly revision: number;
  readonly created_at: Date | string;
  readonly updated_at: Date | string;
  readonly place: number | null;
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

function resultFactsOf(value: unknown): BuildResultFacts | null {
  let parsed: unknown = value;
  if (typeof value === "string") {
    try {
      parsed = JSON.parse(value) as unknown;
    } catch {
      return null;
    }
  }
  if (!isRecord(parsed)) return null;
  const strings = (items: unknown): items is string[] =>
    Array.isArray(items) && items.every((item) => typeof item === "string");
  const tests = parsed["tests"];
  const proof = parsed["proof"];
  const holds = parsed["holds"];
  if (
    typeof parsed["summary"] !== "string" ||
    !strings(parsed["leftOut"]) ||
    !Array.isArray(tests) ||
    tests.some(
      (item) =>
        !isRecord(item) || typeof item["file"] !== "string" || typeof item["name"] !== "string",
    ) ||
    (proof !== null &&
      (!isRecord(proof) ||
        typeof proof["outcome"] !== "string" ||
        typeof proof["reason"] !== "string")) ||
    !Array.isArray(holds) ||
    holds.some(
      (item) =>
        !isRecord(item) || typeof item["kind"] !== "string" || typeof item["text"] !== "string",
    ) ||
    !strings(parsed["rules"])
  )
    return null;
  return parsed as unknown as BuildResultFacts;
}

function buildTurnOf(value: unknown): BuildItem["buildTurn"] {
  let parsed: unknown = value;
  if (typeof value === "string") {
    try {
      parsed = JSON.parse(value) as unknown;
    } catch {
      return null;
    }
  }
  if (!isRecord(parsed) || typeof parsed["of"] !== "string" || typeof parsed["at"] !== "string")
    return null;
  const at = new Date(parsed["at"]);
  return Number.isNaN(at.getTime()) ? null : { of: parsed["of"], at };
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
    place: row.place,
    forge: row.forge,
    repoId: row.repo_id,
    repo: row.repo,
    issue: row.issue,
    state: assertBuildState(row.state),
    reason: row.reason,
    optedBy: row.opted_by,
    optedAt: optionalDate(row.opted_at),
    textHash: row.text_hash,
    textHashAt: optionalDate(row.text_hash_at),
    plan: row.plan,
    planNumber: row.plan_number,
    planDigest: row.plan_digest,
    planBase: row.plan_base,
    ruling: row.ruling,
    acceptedCommentId: row.accepted_comment_id,
    acceptedTextDigest: row.accepted_text_digest,
    parts: parseParts(row.parts),
    unreadWaitAt: optionalDate(row.unread_wait_at),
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
    resultFacts: resultFactsOf(row.result_facts),
    placeWaitAt: optionalDate(row.place_wait_at),
    badAnswers: row.bad_answers,
    planTurn:
      row.plan_turn === null || row.plan_turn_at === null
        ? null
        : { of: row.plan_turn, at: asDate(row.plan_turn_at) },
    turnsBegun: row.turns_begun,
    runsLost: row.runs_lost,
    replans: row.replans,
    buildTurn: buildTurnOf(row.build_turn),
    buildBase: row.build_base,
    uncheckedSince: optionalDate(row.unchecked_since),
    uncheckedTries: row.unchecked_tries,
    round: row.round,
    pullHistory: row.pull_history,
    questionCommentId: row.question_comment_id,
    questionAt: optionalDate(row.question_at),
    notices: parseNotices(row.notices),
    nextTryAt: optionalDate(row.next_try_at),
    issueState: row.issue_state,
    issueReadAt: optionalDate(row.issue_read_at),
    revision: row.revision,
    createdAt: asDate(row.created_at),
    updatedAt: asDate(row.updated_at),
  };
}

function parseParts(value: unknown): BuildItem["parts"] {
  const parsed = typeof value === "string" ? parseJson(value) : value;
  if (!Array.isArray(parsed)) throw new TypeError("build item: stored parts are not an array");
  return parsed.map((part) => {
    if (
      !isRecord(part) ||
      typeof part["number"] !== "number" ||
      typeof part["round"] !== "number" ||
      typeof part["created"] !== "boolean" ||
      typeof part["linked"] !== "boolean" ||
      typeof part["done"] !== "boolean" ||
      (part["issue"] !== null && typeof part["issue"] !== "number")
    ) {
      throw new TypeError("build item: stored part progress is invalid");
    }
    return {
      number: part["number"],
      round: part["round"],
      issue: part["issue"],
      created: part["created"],
      linked: part["linked"],
      done: part["done"],
    };
  });
}

function parseNotices(
  value: unknown,
): readonly { readonly reason: string; readonly round: number }[] {
  const parsed = typeof value === "string" ? parseJson(value) : value;
  if (!Array.isArray(parsed)) throw new TypeError("build item: stored notices are not an array");
  return parsed.map((notice) => {
    if (
      !isRecord(notice) ||
      typeof notice["reason"] !== "string" ||
      typeof notice["round"] !== "number"
    ) {
      throw new TypeError("build item: stored notice is incomplete");
    }
    return { reason: notice["reason"], round: notice["round"] };
  });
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
  const sets = ["state = $4", "repo = $7", "revision = revision + 1", "updated_at = now()"];
  if (patch.reason !== undefined) add(params, sets, "reason", write.reason);
  if (patch.optedBy !== undefined) add(params, sets, "opted_by", write.optedBy);
  if (patch.optedAt !== undefined) add(params, sets, "opted_at", write.optedAt);
  if (patch.textHash !== undefined) add(params, sets, "text_hash", write.textHash);
  if (patch.textHashAt !== undefined) add(params, sets, "text_hash_at", write.textHashAt);
  if (patch.plan !== undefined) add(params, sets, "plan", jsonParam(write.plan), "::jsonb");
  if (patch.planNumber !== undefined) add(params, sets, "plan_number", write.planNumber);
  if (patch.planDigest !== undefined) add(params, sets, "plan_digest", write.planDigest);
  if (patch.planBase !== undefined) add(params, sets, "plan_base", write.planBase);
  if (patch.ruling !== undefined) add(params, sets, "ruling", jsonParam(write.ruling), "::jsonb");
  if (patch.acceptedCommentId !== undefined)
    add(params, sets, "accepted_comment_id", write.acceptedCommentId);
  if (patch.acceptedTextDigest !== undefined)
    add(params, sets, "accepted_text_digest", write.acceptedTextDigest);
  if (patch.parts !== undefined) add(params, sets, "parts", JSON.stringify(write.parts), "::jsonb");
  if (patch.unreadWaitAt !== undefined) add(params, sets, "unread_wait_at", write.unreadWaitAt);
  if (patch.badAnswers !== undefined) add(params, sets, "bad_answers", write.badAnswers);
  if (patch.planTurn !== undefined) {
    add(params, sets, "plan_turn", write.planTurn?.of ?? null);
    add(params, sets, "plan_turn_at", write.planTurn?.at ?? null);
  }
  if (patch.turnsBegun !== undefined) add(params, sets, "turns_begun", write.turnsBegun);
  if (patch.runsLost !== undefined) add(params, sets, "runs_lost", write.runsLost);
  if (patch.replans !== undefined) add(params, sets, "replans", write.replans);
  if (patch.uncheckedTries !== undefined)
    add(params, sets, "unchecked_tries", write.uncheckedTries);
  if (patch.buildTurn !== undefined) {
    add(
      params,
      sets,
      "build_turn",
      write.buildTurn === null ? null : JSON.stringify(write.buildTurn),
      "::jsonb",
    );
  }
  if (patch.buildBase !== undefined) add(params, sets, "build_base", write.buildBase);
  if (patch.uncheckedSince !== undefined)
    add(params, sets, "unchecked_since", write.uncheckedSince);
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
  if (patch.resultFacts !== undefined)
    add(
      params,
      sets,
      "result_facts",
      write.resultFacts === null ? null : JSON.stringify(write.resultFacts),
      "::jsonb",
    );
  if (patch.placeWaitAt !== undefined) add(params, sets, "place_wait_at", write.placeWaitAt);
  if (patch.round !== undefined) add(params, sets, "round", write.round);
  if (patch.pullHistory !== undefined) add(params, sets, "pull_history", write.pullHistory);
  if (patch.questionCommentId !== undefined)
    add(params, sets, "question_comment_id", write.questionCommentId);
  if (patch.questionAt !== undefined) add(params, sets, "question_at", write.questionAt);
  if (patch.notices !== undefined)
    add(params, sets, "notices", JSON.stringify(write.notices), "::jsonb");
  if (patch.nextTryAt !== undefined) add(params, sets, "next_try_at", write.nextTryAt);
  if (patch.issueState !== undefined) add(params, sets, "issue_state", write.issueState);
  if (patch.issueReadAt !== undefined) add(params, sets, "issue_read_at", write.issueReadAt);
  return sets.join(", ");
}

export function createPgBuildItemStore(db: Queryable): BuildItemStore {
  async function get(key: BuildItemKey): Promise<BuildItem | null> {
    assertBuildKey(key);
    const result = await db.query<Row>(
      `${SELECT} WHERE forge = $1 AND repo_id = $2 AND issue = $3`,
      [key.forge, key.repoId, key.issue],
    );
    const row = result.rows[0];
    return row === undefined ? null : asRow(row);
  }

  return {
    get,

    async insert(row: BuildItemInsert) {
      const write = normaliseInsert(row);
      const result = await db.query(
        `INSERT INTO build_item (
           forge, repo_id, repo, issue, state, reason, opted_by, opted_at, text_hash, plan,
           pull_number, branch, marker, attempts, parent_issue, part, waits_for,
           order_kind, order_position, ordered_by, ordered_at, held, failure, failure_run,
           completion, pull_state, result, result_at, place_wait_at,
           text_hash_at, round, pull_history, question_comment_id, question_at,
           notices, next_try_at, issue_state, issue_read_at,
           plan_number, plan_digest, plan_base, ruling, accepted_comment_id, accepted_text_digest, parts, unread_wait_at,
           turns_begun, runs_lost, replans, build_turn, result_facts, build_base, unchecked_since
         ) VALUES (
           $1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb,
           $11, $12, $13, $14, $15, $16, $17,
           $18, $19, $20, $21, $22, $23, $24,
           $25, $26, $27::jsonb, $28, $29,
           $30, $31, $32, $33, $34, $35::jsonb, $36, $37, $38,
           $39, $40, $41, $42::jsonb, $43, $44, $45::jsonb, $46,
           $47, $48, $49, $50::jsonb, $51::jsonb, $52, $53
         )
         ON CONFLICT DO NOTHING
         RETURNING issue`,
        [
          row.forge,
          row.repoId,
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
          write.textHashAt,
          write.round,
          write.pullHistory,
          write.questionCommentId,
          write.questionAt,
          JSON.stringify(write.notices),
          write.nextTryAt,
          write.issueState,
          write.issueReadAt,
          write.planNumber,
          write.planDigest,
          write.planBase,
          jsonParam(write.ruling),
          write.acceptedCommentId,
          write.acceptedTextDigest,
          JSON.stringify(write.parts),
          write.unreadWaitAt,
          write.turnsBegun,
          write.runsLost,
          write.replans,
          write.buildTurn === null ? null : JSON.stringify(write.buildTurn),
          write.resultFacts === null ? null : JSON.stringify(write.resultFacts),
          write.buildBase,
          write.uncheckedSince,
        ],
      );
      if (result.rows.length === 1) return { outcome: "inserted" };
      const existingIssue = await db.query<{ readonly issue: number }>(
        "SELECT issue FROM build_item WHERE forge = $1 AND repo_id = $2 AND issue = $3",
        [row.forge, row.repoId, row.issue],
      );
      if (existingIssue.rows.length > 0) return { outcome: "issue-exists" };
      if (write.parentIssue !== null && write.part !== null) {
        const existingPart = await db.query<{ readonly issue: number }>(
          "SELECT issue FROM build_item WHERE forge = $1 AND repo_id = $2 AND parent_issue = $3 AND part = $4",
          [row.forge, row.repoId, write.parentIssue, write.part],
        );
        const partIssue = existingPart.rows[0]?.issue;
        if (partIssue !== undefined) return { outcome: "part-exists", issue: partIssue };
      }
      if (write.state === "building") {
        const active = await db.query<{ readonly issue: number }>(
          "SELECT issue FROM build_item WHERE forge = $1 AND repo_id = $2 AND state IN ('planning', 'building')",
          [row.forge, row.repoId],
        );
        if (active.rows.length > 0)
          throw new TypeError("build item: the repository already has a build slot");
      }
      throw new Error("build item insert conflict could not be identified");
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
      const params: SqlParam[] = [key.forge, key.repoId, key.issue, to, from, revision, key.repo];
      const set = assignments(write, patch, params);
      try {
        const result = await db.query(
          `UPDATE build_item SET ${set}
           WHERE forge = $1 AND repo_id = $2 AND issue = $3 AND state = $5 AND revision = $6`,
          params,
        );
        return result.rowCount === 1;
      } catch (error) {
        // Inside a transaction the refusal also ends it, so a move into planning
        // is never combined with other writes. Leaving goes through buildSlot.ts.
        if (isPlanningSlotConflict(error)) return false;
        throw error;
      }
    },

    async parts(repo: BuildRepo, parent: number): Promise<readonly BuildItem[]> {
      assertBuildKey({ ...repo, issue: parent });
      const result = await db.query<Row>(
        `${SELECT} WHERE forge = $1 AND repo_id = $2 AND parent_issue = $3 ORDER BY part, issue`,
        [repo.forge, repo.repoId, parent],
      );
      return result.rows.map(asRow);
    },

    async list(repo: BuildRepo): Promise<readonly BuildItem[]> {
      assertBuildRepo(repo.forge, repo.repoId, repo.repo);
      const result = await db.query<Row>(
        `${SELECT} WHERE forge = $1 AND repo_id = $2 ORDER BY issue`,
        [repo.forge, repo.repoId],
      );
      return result.rows.map(asRow);
    },
    async savePlaces(repo: BuildRepo, places: ReadonlyMap<number, number>): Promise<void> {
      assertBuildRepo(repo.forge, repo.repoId, repo.repo);
      for (const [issue, place] of places) {
        if (!Number.isSafeInteger(issue) || issue < 1 || !Number.isSafeInteger(place) || place < 1)
          throw new TypeError("build item: invalid place");
      }
      await db.query(
        `UPDATE build_item b SET place = (
           SELECT p.place FROM unnest($3::integer[], $4::integer[]) AS p(issue, place)
            WHERE p.issue = b.issue
         ) WHERE b.forge = $1 AND b.repo_id = $2 AND b.place IS DISTINCT FROM (
           SELECT p.place FROM unnest($3::integer[], $4::integer[]) AS p(issue, place)
            WHERE p.issue = b.issue
         )`,
        [repo.forge, repo.repoId, [...places.keys()], [...places.values()]],
      );
    },

    async begun(forge: string): Promise<readonly BuildItem[]> {
      const result = await db.query<Row>(
        `${SELECT} WHERE forge = $1 AND (state IN ('opening', 'open')
           OR (state IN ('stopped', 'done') AND branch IS NOT NULL AND next_try_at IS NOT NULL))
          ORDER BY repo_id, issue`,
        [forge],
      );
      return result.rows.map(asRow);
    },

    async byPullNumber(forge: string, number: number): Promise<readonly BuildItem[]> {
      if (forge.length === 0 || !Number.isSafeInteger(number) || number < 1)
        throw new TypeError("build item: invalid pull request lookup");
      const result = await db.query<Row>(
        `${SELECT} WHERE forge = $1 AND pull_number = $2 ORDER BY repo_id, issue`,
        [forge, number],
      );
      return result.rows.map(asRow);
    },
  };
}

function isPlanningSlotConflict(error: unknown): boolean {
  if (typeof error !== "object" || error === null || !("code" in error) || !("constraint" in error))
    return false;
  return error.code === "23505" && error.constraint === "build_item_planning_slot";
}
