import type { QueueRemovalReason } from "../../forge/types.js";
import { findFailingLine } from "../checks/failingLine.js";
import type { FailingLine } from "../checks/failingLine.js";

import { readCheckOutputs } from "./checkLogs.js";
import type { FailingCheck } from "./fixPorts.js";
import type { MergeRun } from "./mergeRun.js";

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

/** Checks a notice names. The rest is only counted. */
export const MAX_CHECKS_NAMED = 3;
const MAX_NAME_CHARS = 60;
const MAX_LINE_CHARS = 110;
/** Room for what the checks printed. A notice field is cut at 1000 characters, and the ways out come last in it. */
const MAX_DETAIL_CHARS = 420;

/** Untrusted text as one code span: it can neither end the span nor run on. */
function code(text: string, maxChars: number): string {
  const chars = Array.from(text.replace(/[\s`]+/gu, " ").trim());
  const kept =
    chars.length > maxChars ? `${chars.slice(0, maxChars - 1).join("")}…` : chars.join("");
  return `\`${kept === "" ? "?" : kept}\``;
}

/** The first failed checks by name, each with its failed test and error while there is room. */
function describe(failed: readonly FailedInQueue[]): string {
  let room = MAX_DETAIL_CHARS;
  const named = failed.slice(0, MAX_CHECKS_NAMED).map(({ name, line }) => {
    const said = [line?.test, line?.error].filter((part) => part !== undefined);
    const detail = said.map((part) => code(part, MAX_LINE_CHARS)).join(": ");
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
export function evictionText({ reason, failed }: EvictionFacts): string {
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
    `${opening}${cause}. Failed on the commit it tested: ${describe(failed)}. ` +
    "That commit can hold other pull requests too, so the cause may be in one of them."
  );
}

/** The failed test or error in the output of a check, without the header lines Hail's readers add. */
function lineOf(output: string | null): FailingLine | null {
  if (output === null) return null;
  return findFailingLine(output.replace(/^=== job .*$/gmu, ""));
}

async function readFailed(
  run: MergeRun,
  batchSha: string,
): Promise<readonly FailedInQueue[] | null> {
  const { deps, ctx, scope } = run;
  const { facts } = deps;
  if (facts.queueChecks === undefined) return null;
  const { baseBranch } = await scope.host.prs.get(scope.pr);
  const failing: readonly FailingCheck[] = await facts.queueChecks(
    scope.repo,
    batchSha,
    baseBranch,
  );
  const settings = facts.checkLog?.(scope.repo);
  const described = failing.slice(0, MAX_CHECKS_NAMED);
  const outputs =
    settings === undefined
      ? []
      : await readCheckOutputs({
          host: scope.host,
          repo: scope.repo,
          clock: deps.clock,
          log: ctx.log,
          signal: ctx.signal,
          checks: described,
          settings,
          maxBytes: settings.maxBytes,
        });
  return failing.map(({ name }, index) => ({ name, line: lineOf(outputs[index] ?? null) }));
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
export async function readEviction(run: MergeRun, enqueuedAt: string): Promise<EvictionFacts> {
  const { ctx, scope, head } = run;
  let reason: QueueRemovalReason = "unknown";
  let failed: readonly FailedInQueue[] | null = null;
  try {
    const removal = (await scope.host.mergeQueue?.lastRemoval?.(scope.pr)) ?? null;
    if (removal !== null && Date.parse(removal.at) >= Date.parse(enqueuedAt)) {
      // The pull request is open, so "merged" is not about how things stand now.
      reason = removal.reason === "merged" ? "unknown" : removal.reason;
      const tested = reason !== "conflict" && reason !== "manual";
      if (tested && removal.batchSha !== undefined) {
        failed = await readFailed(run, removal.batchSha);
      }
    }
  } catch {
    ctx.signal.throwIfAborted();
  }
  const checks = failed === null ? "unread" : String(failed.length);
  ctx.log.event("merge.queue-removal", { head, reason, failed: checks });
  return { reason, failed };
}
