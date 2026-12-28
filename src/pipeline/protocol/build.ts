/**
 * The planner's plan and the builder's result. Pure. Nothing calls this yet.
 *
 * One nonce-sealed block, as for every other role. No valid block means the
 * call did not happen. Unknown keys are dropped. Every string is capped, and
 * a string over its cap is refused, not shortened. Paths are normalised and
 * refused when they would leave the repository.
 */
import { z } from "zod";

import { isRepoFilePath } from "../../util/repoFilePath.js";
import type {
  BuildAnswer,
  BuiltTest,
  ParsedResult,
  PlanAnswer,
  PlanEvidence,
  PlanPart,
  ProvingTest,
} from "../types.js";
import { extractResultBlock } from "./extract.js";
import type { ExtractOptions } from "./extract.js";
import { MAX_ITEMS, MAX_LINE_CHARS, MAX_TEXT_CHARS } from "./schemas.js";

/** Largest accepted estimate of changed lines. A larger number is invalid. */
export const MAX_ESTIMATED_LINES = 1_000_000;

/** Largest accepted evidence line number. A larger number is invalid. */
export const MAX_EVIDENCE_LINE = 10_000_000;

/**
 * Rewrites a path to a repository-relative form, or null when it cannot stay
 * inside the repository.
 *
 * `\` becomes `/`. `.` and empty segments are dropped, and `..` is resolved.
 * An absolute path, a drive path, a control character, a path that `..` would
 * carry above the root, or a result that is not one file inside the
 * repository is null. The trimmed input is at most {@link MAX_LINE_CHARS}.
 */
export function normaliseRepoPath(raw: string): string | null {
  const trimmed = raw.trim();
  if (trimmed === "" || trimmed.length > MAX_LINE_CHARS) return null;
  // eslint-disable-next-line no-control-regex -- rejecting control characters is the point
  if (/[\u0000-\u001f\u007f]/u.test(trimmed)) return null;
  if (/^[A-Za-z]:/u.test(trimmed) || /^[\\/]/u.test(trimmed)) return null;
  const parts: string[] = [];
  for (const part of trimmed.replace(/\\/gu, "/").split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") {
      if (parts.length === 0) return null;
      parts.pop();
      continue;
    }
    parts.push(part);
  }
  const path = parts.join("/");
  return isRepoFilePath(path) ? path : null;
}

const repoPath = z
  .string()
  .trim()
  .max(MAX_LINE_CHARS)
  .refine((value) => normaliseRepoPath(value) !== null, "expected a path inside the repository");

const line = z.string().trim().min(1).max(MAX_LINE_CHARS);
const text = z.string().trim().min(1).max(MAX_TEXT_CHARS);
const estimate = z.number().int().nonnegative().max(MAX_ESTIMATED_LINES);

const provingTest = z.object({ file: repoPath, name: line });

const builtTest = provingTest.extend({ needsAddedModule: z.boolean() });

const planPart = z.object({
  change: text,
  files: z.array(repoPath).max(MAX_ITEMS).default([]),
  test: provingTest.nullish(),
  estimatedLines: estimate,
});

const planRule = z.object({ file: repoPath, quote: text });

const planEvidence = z.object({
  file: repoPath,
  line: z.number().int().positive().max(MAX_EVIDENCE_LINE),
  quote: text,
});

const planConcern = z.enum(["money", "art", "legal", "security", "approval"]);

const premise = z
  .string()
  .trim()
  .toLowerCase()
  .pipe(z.enum(["still-true", "partly-done", "already-done"]));

/** The planner's result object. `rule` needs `question`. `already-done` needs evidence. Lists may be omitted. */
export const planSchema = z
  .object({
    change: text,
    files: z.array(repoPath).max(MAX_ITEMS).default([]),
    test: provingTest.nullish(),
    estimatedLines: estimate,
    parts: z.array(planPart).max(MAX_ITEMS).default([]),
    question: z.string().trim().max(MAX_TEXT_CHARS).optional(),
    rule: planRule.nullish(),
    premise,
    evidence: z.array(planEvidence).max(MAX_ITEMS).default([]),
    concerns: z.array(planConcern).max(MAX_ITEMS).default([]),
  })
  .superRefine((value, ctx) => {
    if (
      value.rule !== null &&
      value.rule !== undefined &&
      (value.question === undefined || value.question === "")
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["question"],
        message: "required when rule is set",
      });
    }
    if (value.premise === "already-done" && value.evidence.length === 0) {
      ctx.addIssue({
        code: "custom",
        path: ["evidence"],
        message: "required when premise is already-done",
      });
    }
  });

const completion = z
  .string()
  .trim()
  .toLowerCase()
  .pipe(z.enum(["full", "partial"]));

/**
 * The builder's result object. `outcome` and `completion` are case-folded.
 * A missing or other `completion` is invalid, and so is a test that does not
 * say `needsAddedModule`. Lists may be omitted.
 */
export const buildSchema = z.object({
  outcome: z
    .string()
    .trim()
    .toLowerCase()
    .pipe(z.enum(["built", "blocked", "too-large", "no-change"])),
  completion,
  summary: text,
  tests: z.array(builtTest).max(MAX_ITEMS).default([]),
  leftOut: z.array(line).max(MAX_ITEMS).default([]),
});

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

/** A path the schema already accepted. Schema and {@link normaliseRepoPath} agree, or this throws. */
function requireRepoPath(value: string): string {
  const path = normaliseRepoPath(value);
  if (path === null) throw new TypeError("a path passed the schema and then did not normalise");
  return path;
}

function toTest(
  value: { readonly file: string; readonly name: string } | null | undefined,
): ProvingTest | undefined {
  if (value === null || value === undefined) return undefined;
  return { file: requireRepoPath(value.file), name: value.name };
}

function toPart(value: z.infer<typeof planPart>): PlanPart {
  const test = toTest(value.test);
  return {
    change: value.change,
    files: value.files.map(requireRepoPath),
    ...(test === undefined ? {} : { test }),
    estimatedLines: value.estimatedLines,
  };
}

function toEvidence(value: z.infer<typeof planEvidence>): PlanEvidence {
  return { file: requireRepoPath(value.file), line: value.line, quote: value.quote };
}

function toPlan(value: z.infer<typeof planSchema>): PlanAnswer {
  const test = toTest(value.test);
  const question =
    value.question === undefined || value.question === "" ? undefined : value.question;
  const rule = value.rule === null || value.rule === undefined ? undefined : value.rule;
  return {
    change: value.change,
    files: value.files.map(requireRepoPath),
    ...(test === undefined ? {} : { test }),
    estimatedLines: value.estimatedLines,
    parts: value.parts.map(toPart),
    ...(question === undefined ? {} : { question }),
    ...(rule === undefined
      ? {}
      : { rule: { file: requireRepoPath(rule.file), quote: rule.quote } }),
    premise: value.premise,
    evidence: value.evidence.map(toEvidence),
    concerns: value.concerns,
  };
}

function toBuiltTest(value: z.infer<typeof builtTest>): BuiltTest {
  return {
    file: requireRepoPath(value.file),
    name: value.name,
    needsAddedModule: value.needsAddedModule,
  };
}

function toBuild(value: z.infer<typeof buildSchema>): BuildAnswer {
  return {
    outcome: value.outcome,
    completion: value.completion,
    summary: value.summary,
    tests: value.tests.map(toBuiltTest),
    leftOut: value.leftOut,
  };
}

/**
 * Reads one plan from an answer.
 *
 * Invariant: `ok: true` only for exactly one well-formed block. Anything else
 * means the plan did not happen. Paths are the normalised form.
 *
 * @throws {TypeError} if `options.nonce` is missing or not a valid nonce.
 */
export function parsePlan(answer: string, options: ExtractOptions): ParsedResult<PlanAnswer> {
  const block = extractResultBlock(answer, options);
  if (!block.ok) return block;
  const parsed = planSchema.safeParse(block.value);
  return parsed.success ? { ok: true, value: toPlan(parsed.data) } : invalid(parsed.error);
}

/**
 * Reads one build result from an answer.
 *
 * Invariant: `ok: true` only for exactly one well-formed block. Anything else
 * means the build did not happen.
 *
 * @throws {TypeError} if `options.nonce` is missing or not a valid nonce.
 */
export function parseBuild(answer: string, options: ExtractOptions): ParsedResult<BuildAnswer> {
  const block = extractResultBlock(answer, options);
  if (!block.ok) return block;
  const parsed = buildSchema.safeParse(block.value);
  return parsed.success ? { ok: true, value: toBuild(parsed.data) } : invalid(parsed.error);
}
