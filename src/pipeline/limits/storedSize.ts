import { createHash } from "node:crypto";

import type { EffectLedger, JsonObject } from "../../core/types.js";
import { TransientError } from "../../core/types.js";
import { LIMIT_BOUNDS } from "../../util/limitBounds.js";
import type { LoopQuestion } from "../handlers/deps.js";
import type { LoopLimitsConfig } from "./loopTypes.js";
import type {
  ChangeMeasure,
  MeasuredFile,
  MeasuredPull,
  SizeExclusions,
  SizeReading,
} from "./sizeTypes.js";
import type { UnmeasuredSize } from "./sizeTypes.js";
import { NOT_MEASURED_YET } from "./sizeTypes.js";

/** Effect ledger rows that hold a measured size, one per head and set of exclusions. The newest wins. */
export const SIZE_EFFECT = "size-measure";

/** The base branch of a pull request, and the commit it points at now. */
export interface BaseTip {
  readonly branch: string;
  readonly sha: string;
}

/** What {@link sizeReader} reads and writes. */
export interface SizeReaderDeps {
  readonly effects: Pick<EffectLedger, "get" | "confirm">;
  /** Asks the code host. */
  baseOf(threadKey: string): Promise<BaseTip>;
  /** `measurePullRequest` over a checkout. Absent on a worker without git or a workspace. */
  measure?(
    question: LoopQuestion,
    limits: LoopLimitsConfig,
  ): Promise<MeasuredPull | UnmeasuredSize>;
}

const isCount = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

/** The figures depend on what is left out, so a changed setting finds no old row. */
function rowKey(headSha: string, { lockfiles, excludedPaths }: SizeExclusions): string {
  const rules = JSON.stringify([lockfiles.map((r) => [r.lockfile, r.manifests]), excludedPaths]);
  return `${headSha}:${createHash("sha256").update(rules).digest("hex").slice(0, 16)}`;
}

/** The measured pull request of a row, or null when the row does not hold one whole. */
function parseRow(detail: JsonObject | null | undefined): MeasuredPull | null {
  if (detail === null || detail === undefined) return null;
  const { baseBranch, baseSha, changedLines, files, excludedLines, excludedFiles } = detail;
  const raw: unknown = detail["counted"];
  if (typeof baseBranch !== "string" || typeof baseSha !== "string") return null;
  if (!isCount(changedLines) || !isCount(files)) return null;
  if (!isCount(excludedLines) || !isCount(excludedFiles) || !Array.isArray(raw)) return null;
  const counted: MeasuredFile[] = [];
  for (const item of raw as readonly unknown[]) {
    if (!Array.isArray(item)) return null;
    const [path, changed, before, after] = item as readonly unknown[];
    if (typeof path !== "string" || !isCount(changed)) return null;
    if (before !== null && !isCount(before)) return null;
    if (after !== null && !isCount(after)) return null;
    counted.push({ path, changedLines: changed, linesBefore: before, linesAfter: after });
  }
  let largestFile: ChangeMeasure["largestFile"] = null;
  for (const { path, changedLines: lines } of counted) {
    if (largestFile === null || lines > largestFile.changedLines) {
      largestFile = { path, changedLines: lines };
    }
  }
  const totals = { changedLines, files, excludedLines, excludedFiles };
  return { baseBranch, baseSha, pr: { ...totals, largestFile, counted } };
}

function toRow({ baseBranch, baseSha, pr }: MeasuredPull): JsonObject {
  const { changedLines, files, excludedLines, excludedFiles } = pr;
  // Past the ceiling the number of files alone stops the loop, so the list is not worth its room.
  const listed = files > LIMIT_BOUNDS["pr.max_files"].ceiling ? [] : pr.counted;
  return {
    ...{ baseBranch, baseSha, changedLines, files, excludedLines, excludedFiles },
    counted: listed.map((f) => [f.path, f.changedLines, f.linesBefore, f.linesAfter]),
  };
}

/**
 * The size of a change for one question, measured once per base and head.
 *
 * Which jobs may measure: only one that runs where there is a checkout. A
 * job that merely plans (the router, the gate; `question.planning`) runs on
 * any worker, also one without git.
 *
 * Invariants:
 * - A stored measure answers when it is of exactly this head and this tip of
 *   the base branch, with the same exclusions. It is a fact about commits, so
 *   it holds in shadow mode and live alike.
 * - A planning question is never measured for. Without a stored measure it
 *   gets {@link NOT_MEASURED_YET}, which plans the step and starts no model.
 * - Every other question gets figures, a reason why there are none, or a
 *   throw: unmeasured means that no model is called.
 * - A request to an external reviewer comes from a job that needs no
 *   checkout. When its own base tip was never measured and this worker cannot
 *   measure, it accepts a measure of the same head against an earlier tip of
 *   the same base branch: the commits of the pull request are the same ones.
 * - Before a push the round has run, and only the size from before the first
 *   fix is of interest: the stored measure of the head answers, whatever the
 *   base branch did meanwhile, and nothing is measured again.
 * - Only whole measures are stored; a failure is tried again.
 */
export function sizeReader(
  deps: SizeReaderDeps,
): (question: LoopQuestion, limits: LoopLimitsConfig) => Promise<SizeReading> {
  return async (question, limits) => {
    const { threadKey, headSha, step, planning } = question;
    const key = rowKey(headSha, limits.size);
    if (question.push !== undefined) {
      const known = parseRow((await deps.effects.get(threadKey, SIZE_EFFECT, key))?.detail);
      return known === null ? NOT_MEASURED_YET : { pr: known.pr };
    }
    const [row, base] = await Promise.all([
      deps.effects.get(threadKey, SIZE_EFFECT, key),
      deps.baseOf(threadKey),
    ]);
    const stored = parseRow(row?.detail);
    if (stored !== null && stored.baseBranch === base.branch && stored.baseSha === base.sha) {
      return { pr: stored.pr };
    }
    if (planning === true) return NOT_MEASURED_YET;
    if (deps.measure !== undefined) {
      const reading = await deps.measure(question, limits);
      if ("unmeasured" in reading) return reading;
      await deps.effects.confirm(threadKey, SIZE_EFFECT, key, toRow(reading));
      return { pr: reading.pr };
    }
    if (step === "external" && stored?.baseBranch === base.branch) return { pr: stored.pr };
    throw new TransientError("the change is not measured, and this worker has no checkout");
  };
}
