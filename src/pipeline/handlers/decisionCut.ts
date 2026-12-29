/**
 * A trusted `bot:fix` or `bot:retry` ends reuse of decision facts given before
 * it. One row per comment, not bound to a head, so a retry cannot clear it.
 * `n` is assigned once. The fixer job that owns the request writes `job`.
 */
import type { EffectRecord, JsonObject } from "../../core/types.js";
import { writeModeOf } from "../../forge/writeGuard.js";
import type { FindingFingerprint } from "../types.js";
import { NOTICE_EFFECT } from "./common.js";
import type { Scope } from "./common.js";
import type { HandlerDeps } from "./deps.js";
import { describeEffect, isShadowRow, markDone, standingRow } from "./effect.js";

/** Kept for good: without it an old decision would withhold again. The row names no person. */
export const FIX_DECISION_CUT_EFFECT = "fix-decision-cut";

export interface ToldName {
  readonly key: string;
  readonly print?: FindingFingerprint;
}

function live(scope: Scope): boolean {
  return writeModeOf(scope.host, scope.repo) === "live";
}

/** A shadow row stands only while the repository is not live. */
function counts(row: EffectRecord, isLive: boolean): boolean {
  if (row.state !== "confirmed") return false;
  if (!isShadowRow(row)) return true;
  return !isLive;
}

function cutNumber(detail: JsonObject | null): number | null {
  const n = detail?.["n"];
  return typeof n === "number" && Number.isInteger(n) && n > 0 ? n : null;
}

function cutJob(detail: JsonObject | null): string | undefined {
  const job = detail?.["job"];
  return typeof job === "string" && job !== "" ? job : undefined;
}

/**
 * A stored decision answer still applies: the `Spec:` hash matches, and the
 * answer was not given before a person's fix or retry. A missing hash is asked
 * again.
 */
export function decisionStands(
  spec: string | undefined,
  epoch: number | undefined,
  currentSpec: string,
  latest: number,
): boolean {
  if (spec === undefined || spec !== currentSpec) return false;
  return (epoch ?? 0) >= latest;
}

async function cuts(deps: HandlerDeps, scope: Scope, threadKey: string): Promise<EffectRecord[]> {
  const isLive = live(scope);
  const rows = await deps.effects.list(FIX_DECISION_CUT_EFFECT, { threadKey });
  return rows.filter((row) => counts(row, isLive));
}

/**
 * Records that this comment ends reuse of earlier decision facts.
 * The same comment again does not move `n`.
 */
export async function recordDecisionCut(
  deps: HandlerDeps,
  scope: Scope,
  threadKey: string,
  commentId: string,
): Promise<void> {
  const key = { threadKey, kind: FIX_DECISION_CUT_EFFECT, key: commentId };
  const standing = await standingRow(deps, scope, key);
  if (standing?.state === "confirmed" && cutNumber(standing.detail) !== null) return;
  let n = 0;
  for (const row of await cuts(deps, scope, threadKey)) {
    const found = cutNumber(row.detail);
    if (found !== null && found > n) n = found;
  }
  await markDone(deps, scope, key, { n: n + 1 });
}

/** The newest cut. Facts and notices from before it are not reused. Zero when nobody has asked. */
export async function latestDecisionEpoch(
  deps: HandlerDeps,
  scope: Scope,
  threadKey: string,
): Promise<number> {
  let n = 0;
  for (const row of await cuts(deps, scope, threadKey)) {
    const found = cutNumber(row.detail);
    if (found !== null && found > n) n = found;
  }
  return n;
}

/**
 * The fixer round of a `bot:fix` or `bot:retry` skips the decision.
 * This job claims every cut nobody owns yet, and a repeat of the same job still skips.
 * A later job does not.
 */
export async function claimDecisionSkip(
  deps: HandlerDeps,
  scope: Scope,
  threadKey: string,
  jobId: string,
): Promise<boolean> {
  let skip = false;
  for (const row of await cuts(deps, scope, threadKey)) {
    const n = cutNumber(row.detail);
    if (n === null) continue;
    const job = cutJob(row.detail);
    if (job === jobId) {
      skip = true;
      continue;
    }
    if (job !== undefined) continue;
    await describeEffect(
      deps,
      scope,
      { threadKey, kind: FIX_DECISION_CUT_EFFECT, key: row.key },
      { n, job: jobId },
    );
    skip = true;
  }
  return skip;
}

function storedPrint(value: JsonObject): FindingFingerprint | null {
  const source = value["source"];
  const path = value["path"];
  const line = value["line"];
  const titleHash = value["titleHash"];
  if (source !== "internal" && source !== "external") return null;
  if (path !== null && typeof path !== "string") return null;
  if (line !== null && typeof line !== "number") return null;
  if (typeof titleHash !== "string" || titleHash === "") return null;
  return { source, path, line, titleHash };
}

/** Names a posted notice stored. A counted finding has no entry. Absent or malformed is nothing. */
export function storedNames(value: unknown): readonly ToldName[] | null {
  if (!Array.isArray(value)) return null;
  const names: ToldName[] = [];
  for (const item of value) {
    if (typeof item !== "object" || item === null) return null;
    const row = item as JsonObject;
    const key = row["key"];
    const print = row["print"];
    if (typeof key !== "string" || key === "") return null;
    if (typeof print !== "object" || print === null) return null;
    const read = storedPrint(print as JsonObject);
    if (read === null) return null;
    names.push({ key, print: read });
  }
  return names;
}

/**
 * Findings a posted notice named, from notices at or after `latest`.
 * A shadow row is not a posted notice while the repository is live.
 * The terminal row is not read: it does not say which findings were named.
 */
export async function namesTold(
  deps: HandlerDeps,
  scope: Scope,
  threadKey: string,
  latest: number,
): Promise<readonly ToldName[]> {
  const isLive = live(scope);
  const rows = await deps.effects.list(NOTICE_EFFECT, { threadKey });
  const names: ToldName[] = [];
  for (const row of rows) {
    if (!counts(row, isLive)) continue;
    const epoch = row.detail?.["epoch"];
    const at = typeof epoch === "number" ? epoch : 0;
    if (at < latest) continue;
    const named = storedNames(row.detail?.["named"]);
    if (named === null) continue;
    names.push(...named);
  }
  return names;
}
