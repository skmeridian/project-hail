/**
 * Whose failure a removal of another program's merge queue is. Pure: no
 * clock, no code host and no ledger. The handler in `queueElsewhere` reads
 * and then calls these.
 *
 * A file of this pull request, or the same check passing on the parent
 * commit, belongs here. The same check failing on the parent does not. The
 * workflow run's conclusion is never the verdict: a run can be cancelled
 * although a test failed.
 */
import type { JsonObject, JsonValue } from "../../core/types.js";
import type { QueueCheckView } from "./gateFacts.js";
import type { QueueFailure } from "./queueEviction.js";

/** Fixer rounds at one head. The next removal asks a person. */
export const MAX_ROUNDS = 2;

export const UNCLEAR = "queue-removal-unclear";
export const REPEATED = "queue-failure-repeated";

export const UNFIXED = "queue-failure-open";

export type PersonReason = typeof UNCLEAR | typeof REPEATED | typeof UNFIXED;

/** A check kept on the failure row. No log text. */
export interface StoredCheck {
  readonly name: string;
  readonly url?: string;
  readonly pipelineId?: string;
  readonly annotationsId?: string;
}

export interface FailureDetail {
  readonly batchSha: string;
  readonly removalAt: string;
  readonly rounds: number;
  /** The fixer's round ended at this head without a push. */
  readonly tried: boolean;
  /** A person was told, so nothing is being fixed any more. */
  readonly told: boolean;
  readonly checks: readonly StoredCheck[];
}

export type Judgement =
  | { readonly kind: "skip"; readonly why: string }
  | { readonly kind: "wait"; readonly ms: number }
  | { readonly kind: "notice"; readonly reason: PersonReason }
  | { readonly kind: "fix"; readonly rounds: number; readonly checks: readonly StoredCheck[] };

/**
 * Whose failure the checks are. `ours` keeps only the checks that belong to
 * this pull request.
 *
 * A parent check that is cancelled, absent or unreadable asks a person,
 * unless some check already belongs here. One that is still running waits,
 * until `expired`, and then asks a person.
 */
type Blame =
  | { readonly kind: "skip"; readonly why: string }
  | { readonly kind: "wait"; readonly ms: number }
  | { readonly kind: "notice"; readonly reason: PersonReason }
  | { readonly kind: "ours"; readonly checks: readonly StoredCheck[] };

/** A repository path: backslashes become slashes, and one leading `./` is dropped. */
export function repoPath(path: string): string {
  const slash = path.replaceAll("\\", "/");
  return slash.startsWith("./") ? slash.slice(2) : slash;
}

function storedCheck(check: QueueFailure): StoredCheck {
  return {
    name: check.name,
    ...(check.url === undefined ? {} : { url: check.url }),
    ...(check.pipelineId === undefined ? {} : { pipelineId: check.pipelineId }),
    ...(check.annotationsId === undefined ? {} : { annotationsId: check.annotationsId }),
  };
}

function text(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

/** The failure row, or null when it is missing or not one this module wrote. */
export function failureDetail(detail: JsonObject | null | undefined): FailureDetail | null {
  if (detail === null || detail === undefined) return null;
  const batchSha = text(detail["batchSha"]);
  const removalAt = text(detail["removalAt"]);
  const rounds = detail["rounds"];
  const checks = detail["checks"];
  if (batchSha === undefined || removalAt === undefined || typeof rounds !== "number") return null;
  if (!Array.isArray(checks)) return null;
  const parsed: StoredCheck[] = [];
  for (const check of checks) {
    if (typeof check !== "object" || check === null || Array.isArray(check)) return null;
    const item = check as JsonObject;
    const name = text(item["name"]);
    if (name === undefined) return null;
    const url = text(item["url"]);
    const pipelineId = text(item["pipelineId"]);
    const annotationsId = text(item["annotationsId"]);
    parsed.push({
      name,
      ...(url === undefined ? {} : { url }),
      ...(pipelineId === undefined ? {} : { pipelineId }),
      ...(annotationsId === undefined ? {} : { annotationsId }),
    });
  }
  const [tried, told] = [detail["tried"] === true, detail["told"] === true];
  return { batchSha, removalAt, rounds, tried, told, checks: parsed };
}

/** The checks as JSON. Absent fields are left out, so the row stores no `undefined`. */
export function checksDetail(checks: readonly StoredCheck[]): JsonValue {
  const rows: JsonValue[] = [];
  for (const check of checks) {
    const item: { [key: string]: JsonValue } = { name: check.name };
    if (check.url !== undefined) item["url"] = check.url;
    if (check.pipelineId !== undefined) item["pipelineId"] = check.pipelineId;
    if (check.annotationsId !== undefined) item["annotationsId"] = check.annotationsId;
    rows.push(item);
  }
  return rows;
}

/** Whose failure the checks are. See {@link Blame}. */
export function attribute(
  failed: readonly QueueFailure[],
  changed: ReadonlySet<string>,
  parent: "unread" | readonly QueueCheckView[],
  expired: boolean,
): Blame {
  const inCode = failed.filter((check) => !check.outsideCode);
  if (failed.length > 0 && inCode.length === 0) return { kind: "skip", why: "outside" };
  const ours: StoredCheck[] = [];
  let wait = false;
  let unclear = false;
  let elsewhere = false;
  for (const check of inCode) {
    const file = check.line?.file;
    if (file !== undefined && changed.has(repoPath(file))) {
      ours.push(storedCheck(check));
      continue;
    }
    if (parent === "unread") {
      unclear = true;
      continue;
    }
    // The same check: its name and its producer. Two results that differ say nothing.
    const same = parent.filter(
      ({ name, sourceId }) => name === check.name && sourceId === check.sourceId,
    );
    const [there, ...more] = new Set(same.map(({ state }) => state));
    if (there === undefined || there === "cancelled" || more.length > 0) unclear = true;
    else if (there === "pending") wait = true;
    else if (there === "passed") ours.push(storedCheck(check));
    else elsewhere = true;
  }
  if (ours.length > 0) return { kind: "ours", checks: ours };
  if (wait && !expired) return { kind: "wait", ms: 0 };
  if (wait || unclear || inCode.length === 0) return { kind: "notice", reason: UNCLEAR };
  return elsewhere ? { kind: "skip", why: "parent" } : { kind: "notice", reason: UNCLEAR };
}
