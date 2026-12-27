import { isHostError } from "../../forge/types.js";
import type { BrokenOffJob, QueueRemovalReason } from "../../forge/types.js";
import { failurePlaces, withPlace } from "../checks/annotations.js";
import type { FailurePlace } from "../checks/annotations.js";
import { findFailingLine } from "../checks/failingLine.js";
import type { FailingLine } from "../checks/failingLine.js";
import { plainLogText, redactLogText } from "../checks/failureText.js";
import type { SecretLocator } from "../checks/failureText.js";
import { failedOutsideCode } from "../checks/noise.js";
import type { RerunCandidate } from "../merge/rerun.js";

import { readCheckOutputs } from "./checkLogs.js";
import type { FailingCheck } from "./fixPorts.js";
import type { MergeJob, MergeRun } from "./mergeRun.js";

/** A check that failed on the commit the queue tested, with what its output says. All text is untrusted. */
export interface FailedInQueue {
  readonly name: string;
  /** Null: its output could not be read, or no line in it says what failed. */
  readonly line: FailingLine | null;
}

/** What could be established about an eviction. */
export interface EvictionFacts {
  /** `unknown` also when the code host has no record of this eviction, or it could not be read. */
  readonly reason: QueueRemovalReason;
  /** The failed checks; null: they could not be read, or were not asked for. */
  readonly failed: readonly FailedInQueue[] | null;
}

/** A failed check of the queue's commit: what the notice says of it, and what a re-run is decided on. */
export interface QueueFailure extends FailedInQueue, RerunCandidate {
  /** Where the check published its result. Kept for the fixer; never logged. */
  readonly url?: string;
  /** `CheckRun.sourceId`: who produced it. */
  readonly sourceId?: string;
  /** `CheckRun.annotationsId`. Kept for the fixer; never logged. */
  readonly annotationsId?: string;
}

/** {@link EvictionFacts} with what a re-run is decided on. */
export interface Eviction extends EvictionFacts {
  readonly failed: readonly QueueFailure[] | null;
  /** Whether a check at the queue's commit has not finished. */
  readonly running: boolean;
  /** The commit the queue had tested, where it is known. */
  readonly batchSha?: string;
}

/** Checks whose output is read. One beyond that is taken for a failure of the code. */
const MAX_CHECKS_READ = 10;
/** Output kept of each of them, in bytes. */
const OUTPUT_BYTES = 8 * 1024;
/** Checks a notice names. The rest is only counted. */
export const MAX_CHECKS_NAMED = 3;
const MAX_NAME_CHARS = 60;
const MAX_LINE_CHARS = 110;
/** Room for what the checks printed. A notice field is cut at 1000 characters, and the ways out come last in it. */
const MAX_DETAIL_CHARS = 420;
/** The same where the notice also says what became of a re-run. */
export const DETAIL_CHARS_WITH_RERUN = 300;

/** Untrusted text as one code span: it can neither end the span nor run on. */
function code(text: string, maxChars: number): string {
  const chars = Array.from(text.replace(/[\s`]+/gu, " ").trim());
  const kept =
    chars.length > maxChars ? `${chars.slice(0, maxChars - 1).join("")}…` : chars.join("");
  return `\`${kept === "" ? "?" : kept}\``;
}

/** What failed, its error unless left out, and where, as far as each is known. */
function describeLine(failure: FailingLine, withError: boolean): string {
  const { test, file, line, loadFailed } = failure;
  const error = withError ? failure.error : undefined;
  const place = file === undefined || line === undefined ? file : `${file}:${String(line)}`;
  const where = place === undefined ? "" : code(place, MAX_LINE_CHARS);
  const why = error === undefined ? "" : code(error, MAX_LINE_CHARS);
  if (loadFailed === true) {
    const what = where === "" ? "a test file did not load" : `${where} did not load`;
    return why === "" ? what : `${what}: ${why}`;
  }
  const what = [test === undefined ? "" : code(test, MAX_LINE_CHARS), why]
    .filter((part) => part !== "")
    .join(": ");
  // A runner that names the file in the test's name has said it already.
  const known = where === "" || (line === undefined && test?.startsWith(file ?? "") === true);
  return known ? what : what === "" ? `at ${where}` : `${what} at ${where}`;
}

/** The first failed checks by name, each with its failed test and error while there is room. */
function describe(failed: readonly FailedInQueue[], maxChars: number): string {
  let room = maxChars;
  const named = failed.slice(0, MAX_CHECKS_NAMED).map(({ name, line }) => {
    let detail = line === null ? "" : describeLine(line, true);
    // Without room for all of it, the place is worth more than the error.
    if (detail.length > room && line?.file !== undefined) detail = describeLine(line, false);
    if (detail === "" || detail.length > room) return code(name, MAX_NAME_CHARS);
    room -= detail.length;
    return `${code(name, MAX_NAME_CHARS)} (${detail})`;
  });
  const rest = failed.length - named.length;
  return named.join("; ") + (rest > 0 ? `; and ${String(rest)} more` : "");
}

/**
 * The sentences of the notice that say why the queue let go. Pure.
 *
 * Invariants: a cause is stated only when the code host named it; what could
 * not be read is said to be unread, never left out; and because a queue can
 * test several pull requests together, a failed check is never called the
 * fault of this one.
 */
export function evictionText(
  { reason, failed }: EvictionFacts,
  maxChars = MAX_DETAIL_CHARS,
): string {
  const opening = "The merge queue removed the pull request";
  if (reason === "conflict") return `${opening} because of a merge conflict.`;
  if (reason === "manual") return `${opening} because somebody took it out.`;
  const cause =
    reason === "checks-failed"
      ? " because checks failed"
      : reason === "checks-timed-out"
        ? " because its checks did not finish in time"
        : "";
  if (failed === null) {
    const unread = cause === "" ? "Why, and which checks failed," : "Which checks failed";
    return `${opening}${cause}. ${unread} could not be read.`;
  }
  if (failed.length === 0) {
    return `${opening}${cause}. No check is reported as failed on the commit it tested.`;
  }
  return (
    `${opening}${cause}. Failed on the commit it tested: ${describe(failed, maxChars)}. ` +
    "That commit can hold other pull requests too, so the cause may be in one of them."
  );
}

/** The failed test or error in the output of a check, without the header lines Hail's readers add. */
function lineOf(output: string | null): FailingLine | null {
  if (output === null) return null;
  return findFailingLine(output.replace(/^=== job .*$/gmu, ""));
}

/** Where the check itself says that it failed; empty when it says nothing or cannot be read. */
async function readPlaces(
  { ctx, scope }: MergeJob,
  { annotationsId }: FailingCheck,
  locate: SecretLocator,
): Promise<readonly FailurePlace[]> {
  const { checks } = scope.host;
  if (annotationsId === undefined || checks.annotations === undefined) return [];
  try {
    const found = await checks.annotations(scope.repo, annotationsId, ctx.signal);
    return failurePlaces(found, (text) => redactLogText(plainLogText(text), locate));
  } catch (error) {
    ctx.signal.throwIfAborted();
    const reason = isHostError(error) ? error.kind : "failed";
    ctx.log.event("merge.queue-annotations-unavailable", { reason });
    return [];
  }
}

/**
 * How the job of each check was broken off, by the id of its run and its name.
 * A run that cannot be read has no entry, so its checks count as real failures.
 */
async function readBrokenOff(
  { ctx, scope }: MergeJob,
  runIds: ReadonlySet<string>,
): Promise<ReadonlyMap<string, BrokenOffJob["step"]>> {
  const found = new Map<string, BrokenOffJob["step"]>();
  for (const id of runIds) {
    try {
      const jobs = (await scope.host.ci?.brokenOff?.(scope.repo, id, ctx.signal)) ?? [];
      for (const { name, step } of jobs) found.set(`${id} ${name}`, step);
    } catch {
      ctx.signal.throwIfAborted();
    }
  }
  return found;
}

export async function readFailed(
  run: MergeJob,
  batchSha: string,
): Promise<{ failed: readonly QueueFailure[]; running: boolean } | null> {
  const { deps, ctx, scope } = run;
  const { facts } = deps;
  if (facts.queueChecks === undefined) return null;
  const { baseBranch } = await scope.host.prs.get(scope.pr);
  const { failed, running } = await facts.queueChecks(scope.repo, batchSha, baseBranch);
  const settings = facts.checkLog?.(scope.repo);
  const read = failed.slice(0, MAX_CHECKS_READ);
  const outputs =
    settings === undefined
      ? []
      : await readCheckOutputs({
          host: scope.host,
          repo: scope.repo,
          clock: deps.clock,
          log: ctx.log,
          signal: ctx.signal,
          checks: read,
          settings,
          maxBytes: OUTPUT_BYTES * read.length,
        });
  const runIds = new Set(read.flatMap(({ pipelineId }) => pipelineId ?? []));
  const brokenOff = await readBrokenOff(run, runIds);
  const failures: QueueFailure[] = [];
  for (const [index, check] of failed.entries()) {
    const step = brokenOff.get(`${check.pipelineId ?? ""} ${check.name}`) ?? null;
    const noise = index < MAX_CHECKS_READ && failedOutsideCode(outputs[index]?.job ?? null, step);
    const places =
      settings === undefined || (index >= MAX_CHECKS_NAMED && !noise)
        ? []
        : await readPlaces(run, check, settings.locateSecrets);
    failures.push({
      name: check.name,
      line: withPlace(lineOf(outputs[index]?.text ?? null), places),
      // A check that names a file of the repository failed because of the code.
      outsideCode: noise && places.length === 0,
      ...(check.url === undefined ? {} : { url: check.url }),
      ...(check.pipelineId === undefined ? {} : { pipelineId: check.pipelineId }),
      ...(check.annotationsId === undefined ? {} : { annotationsId: check.annotationsId }),
      ...(check.sourceId === undefined ? {} : { sourceId: check.sourceId }),
    });
  }
  return { running, failed: failures };
}

/**
 * Reads why the queue let go of the entry that Hail made at `enqueuedAt`.
 *
 * Invariants:
 * - Reads only. It changes nothing on the code host and records nothing.
 * - Only a removal later than the entry counts. An older one is about an
 *   earlier entry and says nothing about this one.
 * - A failed read never fails the job and never becomes "no check failed":
 *   the answer then says that it is not known. Only the end of the job itself
 *   is passed on.
 */
export async function readEviction(run: MergeRun, enqueuedAt: string): Promise<Eviction> {
  const { ctx, scope, head } = run;
  let found: Eviction = { reason: "unknown", failed: null, running: false };
  try {
    const removal = (await scope.host.mergeQueue?.lastRemoval?.(scope.pr)) ?? null;
    if (removal !== null && Date.parse(removal.at) >= Date.parse(enqueuedAt)) {
      // The pull request is open, so "merged" is not about how things stand now.
      const reason = removal.reason === "merged" ? "unknown" : removal.reason;
      const { batchSha } = removal;
      found = { ...found, reason, ...(batchSha === undefined ? {} : { batchSha }) };
      if (reason !== "conflict" && reason !== "manual" && batchSha !== undefined) {
        found = { ...found, ...(await readFailed(run, batchSha)) };
      }
    }
  } catch {
    ctx.signal.throwIfAborted();
  }
  const { reason, failed, running } = found;
  const checks = failed === null ? "unread" : String(failed.length);
  ctx.log.event("merge.queue-removal", { head, reason, failed: checks, running });
  return found;
}
