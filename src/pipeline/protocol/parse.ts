import type { z } from "zod";

import type {
  Disposition,
  Finding,
  FixResult,
  ParsedResult,
  ResolveResult,
  ResultRole,
  ReviewResult,
} from "../types.js";
import { beginLine, endLine, extractResultBlock } from "./extract.js";
import type { ExtractOptions } from "./extract.js";
import { fixSchema, resolveSchema, reviewSchema } from "./schemas.js";

/**
 * A deferral as this protocol accepts it: the contract's `deferred`
 * disposition plus the reference under which the finding stays tracked (an
 * issue reference or URL, or the word `follow-up` to ask the host to record
 * it in the pull request's follow-up issue).
 */
export type TrackedDeferral = Extract<Disposition, { kind: "deferred" }> & {
  readonly tracking: string;
};

/** A disposition as this protocol returns it. Every deferral is a {@link TrackedDeferral}. */
export type CheckedDisposition = Exclude<Disposition, { kind: "deferred" }> | TrackedDeferral;

/**
 * A fix result as this protocol returns it: the contract shape plus the
 * commit the fixer started from. The host compares `startHead` with the head
 * the run was planned on before it accepts any commit.
 */
export interface CheckedFixResult extends FixResult {
  readonly startHead: string;
  readonly dispositions: readonly CheckedDisposition[];
}

/** The result type each role hands back. */
export interface ResultByRole {
  readonly review: ReviewResult;
  readonly fix: CheckedFixResult;
  readonly resolve: ResolveResult;
}

const MAX_ISSUES = 5;

/** Describes schema issues by field path and rule only; received values are never included. */
function describeIssues(error: z.ZodError): string {
  const shown = error.issues.slice(0, MAX_ISSUES).map((issue) => {
    const path = issue.path.map((part) => String(part)).join(".");
    return path === "" ? issue.message : `${path}: ${issue.message}`;
  });
  const more = error.issues.length - shown.length;
  if (more > 0) shown.push(`and ${String(more)} more`);
  return shown.join("; ");
}

function invalid(error: z.ZodError): ParsedResult<never> {
  return { ok: false, why: "invalid", detail: describeIssues(error) };
}

function toFinding(item: z.infer<typeof reviewSchema>["findings"][number]): Finding {
  return {
    id: item.id,
    severity: item.severity,
    title: item.title,
    body: item.body,
    ...(item.file === undefined ? {} : { file: item.file }),
    ...(item.line === undefined ? {} : { line: item.line }),
    ...(item.category === undefined ? {} : { category: item.category }),
  };
}

function toDisposition(
  item: z.infer<typeof fixSchema>["dispositions"][number],
): CheckedDisposition {
  switch (item.kind) {
    case "fixed":
      return {
        finding: item.finding,
        kind: "fixed",
        sha: item.sha,
        ...(item.test === undefined ? {} : { test: item.test }),
        ...(item.testName === undefined ? {} : { testName: item.testName }),
      };
    case "declined":
      return {
        finding: item.finding,
        kind: "declined",
        reason: item.reason,
        specRef: item.specRef,
      };
    case "deferred":
      return {
        finding: item.finding,
        kind: "deferred",
        note: item.note,
        tracking: item.tracking,
      };
    case "no-change":
      return {
        finding: item.finding,
        kind: "no-change",
        ground: item.ground,
        reason: item.reason,
        source: item.source,
      };
  }
}

/**
 * Validates an already-extracted JSON value against one role's schema.
 *
 * Invariant: the returned value is exactly the contract type for the role,
 * bounded in size, with unknown keys dropped. Anything else is `invalid`
 * with a detail that names fields and rules but never repeats a value. Use
 * it directly when a runner returns structured output without a text block.
 */
export function validateResult<R extends ResultRole>(
  role: R,
  value: unknown,
): ParsedResult<ResultByRole[R]>;
export function validateResult(
  role: ResultRole,
  value: unknown,
): ParsedResult<ReviewResult | CheckedFixResult | ResolveResult> {
  switch (role) {
    case "review": {
      const parsed = reviewSchema.safeParse(value);
      if (!parsed.success) return invalid(parsed.error);
      const { verdict, head, summary, findings } = parsed.data;
      return { ok: true, value: { verdict, head, summary, findings: findings.map(toFinding) } };
    }
    case "fix": {
      const parsed = fixSchema.safeParse(value);
      if (!parsed.success) return invalid(parsed.error);
      const { summary, startHead, commits, dispositions, evidence, threadReplies } = parsed.data;
      return {
        ok: true,
        value: {
          summary,
          startHead,
          commits,
          dispositions: dispositions.map(toDisposition),
          evidence,
          threadReplies,
        },
      };
    }
    case "resolve": {
      const parsed = resolveSchema.safeParse(value);
      if (!parsed.success) return invalid(parsed.error);
      const { resolved, summary, files, choices, reason } = parsed.data;
      return {
        ok: true,
        value: {
          resolved,
          summary,
          files,
          choices,
          ...(reason === undefined ? {} : { reason }),
        },
      };
    }
  }
}

/**
 * Extracts and validates the result block of one role from an agent's final
 * answer.
 *
 * Invariant: `ok: true` only for exactly one well-formed, schema-valid
 * block. Every other answer, whatever its prose says, is a failure, and the
 * step counts as not having happened.
 */
export function parseResult<R extends ResultRole>(
  role: R,
  answer: string,
  options: ExtractOptions,
): ParsedResult<ResultByRole[R]> {
  const block = extractResultBlock(answer, options);
  return block.ok ? validateResult(role, block.value) : block;
}

/** {@link parseResult} for the reviewer. */
export function parseReviewResult(
  answer: string,
  options: ExtractOptions,
): ParsedResult<ReviewResult> {
  return parseResult("review", answer, options);
}

/** {@link parseResult} for the fixer. */
export function parseFixResult(answer: string, options: ExtractOptions): ParsedResult<FixResult> {
  return parseResult("fix", answer, options);
}

/** {@link parseResult} for the conflict resolver. */
export function parseResolveResult(
  answer: string,
  options: ExtractOptions,
): ParsedResult<ResolveResult> {
  return parseResult("resolve", answer, options);
}

/**
 * Serialises a result value as a block. Used by in-process runners, fakes and
 * documentation; `parseResult` reads back what this writes.
 *
 * @throws {TypeError} if `nonce` is missing or not a valid nonce.
 */
export function formatResultBlock(value: unknown, nonce: string): string {
  return `${beginLine(nonce)}\n${JSON.stringify(value, null, 2)}\n${endLine(nonce)}`;
}

/**
 * The message for the one bounded repair turn after a missing or invalid
 * block. It carries only the host's own description of the problem, so the
 * turn costs a few tokens and repeats neither the context nor the agent's
 * text.
 *
 * @throws {TypeError} if `nonce` is missing or not a valid nonce.
 */
export function repairMessage(
  failure: Extract<ParsedResult<never>, { ok: false }>,
  nonce: string,
): string {
  return [
    `Your answer had no usable result block (${failure.why}): ${failure.detail}.`,
    "Reply with the corrected block only, in this form, and nothing else:",
    beginLine(nonce),
    "{ ...one JSON object, same fields as instructed... }",
    endLine(nonce),
  ].join("\n");
}
