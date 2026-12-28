import { z } from "zod";
import { isCommitId, isFullCommitId } from "../../util/commitId.js";

/**
 * Zod schemas for the JSON object inside a result block, one per role.
 *
 * The schemas are strict about meaning and lenient about form: text is
 * trimmed, severities and commit ids are case-folded, omitted lists are
 * empty, and unknown keys are dropped. Every string and list is bounded, so
 * a runaway answer is invalid instead of flooding a comment or a prompt.
 */

/** Longest accepted finding or thread-reply body, summary, reason or note. */
export const MAX_TEXT_CHARS = 4_000;
/** Longest accepted title, command or one-line field. */
export const MAX_LINE_CHARS = 300;
/** Most findings, dispositions, replies, commits, evidence entries or files in one result. */
export const MAX_ITEMS = 50;

const line = z.string().trim().min(1).max(MAX_LINE_CHARS);
const text = z.string().trim().min(1).max(MAX_TEXT_CHARS);

/** A full commit id: 40 (SHA-1) or 64 (SHA-256) hex digits, folded to lower case. */
const fullSha = z
  .string()
  .trim()
  .toLowerCase()
  .refine(isFullCommitId, "expected a full commit id (40 or 64 hex digits)");

/** A commit id the host will look up in the workspace: 7 to 64 hex digits. */
const anySha = z
  .string()
  .trim()
  .toLowerCase()
  .refine(isCommitId, "expected a commit id (7 to 64 hex digits)");

/** True for a repository-relative path that cannot point outside the repository. */
function isSafeRelativePath(path: string): boolean {
  if (path === "" || path.length > 400) return false;
  // Control characters, absolute paths, drive letters and parent segments.
  // eslint-disable-next-line no-control-regex -- rejecting control characters is the point
  if (/[\u0000-\u001f\u007f]/u.test(path)) return false;
  if (/^[\\/]/u.test(path) || /^[A-Za-z]:/u.test(path)) return false;
  return !path.split(/[\\/]/u).includes("..");
}

const relativePath = z
  .string()
  .trim()
  .refine(isSafeRelativePath, "expected a path relative to the repository root");

const findingId = z
  .string()
  .trim()
  .regex(/^[A-Za-z][A-Za-z0-9_-]{0,31}$/u, "expected an id such as F1");

/**
 * What a disposition answers: a finding id, or the id of a review thread as
 * the code host spells it (a number, a node id, a hash).
 */
const answeredId = z
  .string()
  .trim()
  .regex(/^[A-Za-z0-9][A-Za-z0-9_:/.=+-]{0,127}$/u, "expected a finding id or a thread id");

const severity = z
  .string()
  .trim()
  .toUpperCase()
  .pipe(z.enum(["BLOCKER", "MAJOR", "MINOR"]));

const finding = z.object({
  id: findingId,
  severity,
  title: line,
  body: text,
  file: relativePath.optional(),
  line: z.number().int().positive().optional(),
  category: z
    .string()
    .trim()
    .toLowerCase()
    .regex(/^[a-z][a-z0-9-]{0,39}$/u, "expected a short lowercase category such as security")
    .optional(),
});

function duplicates(values: readonly string[]): string[] {
  const seen = new Set<string>();
  const twice = new Set<string>();
  for (const value of values) (seen.has(value) ? twice : seen).add(value);
  return [...twice];
}

/** The reviewer's result object. Finding ids are unique within one review. */
export const reviewSchema = z
  .object({
    verdict: z
      .string()
      .trim()
      .toLowerCase()
      .pipe(z.enum(["pass", "changes"])),
    head: fullSha,
    summary: text,
    findings: z.array(finding).max(MAX_ITEMS).default([]),
  })
  .superRefine((value, ctx) => {
    for (const id of duplicates(value.findings.map((item) => item.id))) {
      ctx.addIssue({
        code: "custom",
        path: ["findings"],
        message: `finding id ${id} is used twice`,
      });
    }
  });

const disposition = z.discriminatedUnion("kind", [
  z.object({
    ...{ finding: answeredId, kind: z.literal("fixed"), sha: anySha },
    ...{ test: line.optional(), testName: line.optional() },
  }),
  z.object({ finding: answeredId, kind: z.literal("declined"), reason: text, specRef: line }),
  z.object({ finding: answeredId, kind: z.literal("deferred"), note: text, tracking: line }),
  // `source` is judged against the checkout later. A path that leaves the tree is a rejected answer, not an invalid result.
  z.object({
    finding: answeredId,
    kind: z.literal("no-change"),
    ground: z.enum(["not-ours", "needs-person", "repo-rule", "not-a-problem"]),
    reason: text,
    source: line,
  }),
]);

/**
 * The fixer's result object. At most one disposition per finding. `startHead`
 * is the commit the fixer started from, so the host can tell a run planned on
 * a head that has since moved. A `deferred` disposition must carry a
 * `tracking` reference: a deferral nobody can find again is a dropped finding.
 */
export const fixSchema = z
  .object({
    summary: text,
    startHead: fullSha,
    commits: z.array(anySha).max(MAX_ITEMS).default([]),
    dispositions: z.array(disposition).max(MAX_ITEMS).default([]),
    evidence: z
      .array(z.object({ command: line, outcome: text }))
      .max(MAX_ITEMS)
      .default([]),
    threadReplies: z
      .array(z.object({ threadId: line, body: text, resolves: z.boolean().default(false) }))
      .max(MAX_ITEMS)
      .default([]),
  })
  .superRefine((value, ctx) => {
    for (const id of duplicates(value.dispositions.map((item) => item.finding))) {
      ctx.addIssue({
        code: "custom",
        path: ["dispositions"],
        message: `finding ${id} has more than one disposition`,
      });
    }
  });

/** The conflict resolver's result object. Not resolved needs a reason. The host makes the merge commit, so none is asked for. */
export const resolveSchema = z
  .object({
    resolved: z.boolean(),
    summary: text,
    files: z.array(relativePath).max(MAX_ITEMS).default([]),
    choices: z
      .array(z.object({ path: relativePath, choice: z.enum(["keep", "delete"]) }))
      .max(MAX_ITEMS)
      .default([]),
    reason: text.optional(),
  })
  .superRefine((value, ctx) => {
    if (duplicates(value.choices.map(({ path }) => path)).length > 0) {
      ctx.addIssue({ code: "custom", path: ["choices"], message: "a file is named twice" });
    }
    if (!value.resolved && value.reason === undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["reason"],
        message: "required when resolved is false",
      });
    }
  });
