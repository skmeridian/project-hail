/**
 * The two model calls that turn an issue into a change: a read-only plan,
 * then a build of the accepted plan. Pure: text in, prompt out.
 * Nothing calls either yet.
 */
import { isAccountId } from "../../reviewers/shared.js";
import { fitDataText, renderPrompt } from "../prompts.js";
import type { DataBlock, DataKind, RenderedPrompt } from "../prompts.js";
import { MAX_ESTIMATED_LINES } from "../protocol/build.js";
import { MAX_ITEMS, MAX_LINE_CHARS, MAX_TEXT_CHARS } from "../protocol/schemas.js";
import type { ParsedResult, PlanAnswer } from "../types.js";
import type { TrustedInstructions } from "./ports.js";
import { checkOutputRoom } from "./fixPrompt.js";
import { repairPrompt } from "./reviewPrompt.js";
import { repoInstructionParts } from "./repoInstructions.js";

/** Cap on the issue title, in characters. The rest is cut and marked. */
export const ISSUE_TITLE_CAP = 300;
/** Cap on the issue description, in characters. */
export const ISSUE_BODY_CAP = 16_000;
/** Cap on one comment, in characters. */
export const ISSUE_COMMENT_CAP = 2_000;
/** Cap on the saved-work block, in characters. Over this, the prompt is refused. */
export const SAVED_WORK_CAP = 8_000;
/** How many comments are shown. The rest are counted in `omittedComments`. */
export const MAX_ISSUE_COMMENTS = 30;

/**
 * When a comment was posted, with a timezone, as a code host writes it.
 * Fractional seconds are optional.
 */
const POSTED_AT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/u;

/** One comment. The host says whether it comes from a maintainer; the text stays untrusted. */
export interface IssueComment {
  /** The author's account id. A login is not an id. */
  readonly authorId: string;
  /** When the comment was posted. */
  readonly at: string;
  readonly maintainer: boolean;
  /**
   * True only for a maintainer's comment that clarifies the issue.
   * Any other comment cannot be one.
   */
  readonly clarification?: boolean;
  readonly text: string;
}

/** The issue text a prompt may quote. All of it is untrusted. */
export interface IssueBrief {
  readonly title: string;
  readonly description: string;
  readonly comments: readonly IssueComment[];
}

/**
 * A maintainer comment the prompt did not show whole. The host says so;
 * the account id and the time are enough to name it.
 */
export interface OmittedMaintainerComment {
  readonly authorId: string;
  readonly at: string;
}

/**
 * The plan the host accepted. Its words are model output and stay in a data
 * block. A plan the builder is asked to do has a test, or a `noTest` reason.
 * `already-done` has neither and is not rendered.
 */
export type AcceptedPlan = Pick<
  PlanAnswer,
  "change" | "files" | "test" | "noTest" | "estimatedLines"
>;

/** Why a build prompt was not rendered. The plan and saved work are never cut. */
export type BuildPromptRefusal = "accepted-plan" | "saved-work";

/**
 * A build prompt, or a refusal when the accepted plan or the saved work would
 * have been cut. There is no prompt in the refusal: nothing partial is shown.
 */
export type BuildPromptResult =
  | { readonly ok: true; readonly prompt: IssuePrompt }
  | { readonly ok: false; readonly why: BuildPromptRefusal };

/** What an earlier build left in the workspace. Commit text stays untrusted. */
export interface SavedWork {
  /** Paths the host found already changed. */
  readonly files: readonly string[];
  /** Commit subjects the host found, oldest first. */
  readonly commits: readonly string[];
}

/** What a plan prompt is built from. */
export interface PlanPromptInput {
  readonly issue: IssueBrief;
  readonly template: string;
  readonly maxDataChars: number;
  readonly nonce: string;
  /** The host's line cap, when it has one. Shown as a run parameter, never taken from the issue. */
  readonly maxChangedLines?: number;
  /** Repository rules, from configuration or a branch the host merges into. */
  readonly instructions?: TrustedInstructions;
}

/** What a build prompt is built from. */
export interface BuildPromptInput extends PlanPromptInput {
  readonly plan: AcceptedPlan;
  /** Why the host did not take the earlier commits, which are still in the workspace. */
  readonly failed?: { readonly code: BuildCorrection; readonly output: string };
}

/** What the agent may correct. */
export type BuildCorrection = "build-checks-failed" | "build-not-proven";
const FAILED: Readonly<Record<BuildCorrection, string>> = {
  "build-checks-failed":
    "The repository's checks fail with your commits and pass without them. Their output:",
  "build-not-proven":
    "No test shows that the change does what the plan asks: it has to fail without your change and pass with it. The host found:",
};

/** A rendered issue prompt, plus the maintainer comments size left out. */
export interface IssuePrompt extends RenderedPrompt {
  readonly omittedMaintainerComments: readonly OmittedMaintainerComment[];
}

function checkComment(comment: IssueComment): void {
  if (!isAccountId(comment.authorId)) {
    throw new TypeError("an issue comment must name an account id");
  }
  if (!POSTED_AT.test(comment.at) || Number.isNaN(Date.parse(comment.at))) {
    throw new TypeError("an issue comment must name when it was posted");
  }
  if (comment.clarification === true && comment.maintainer !== true) {
    throw new TypeError("only a maintainer's comment may be a clarification");
  }
}

function commentKind(comment: IssueComment): DataKind {
  if (comment.clarification === true) return "maintainer-clarification";
  return comment.maintainer === true ? "maintainer-comment" : "issue-comment";
}

function isCommentKind(kind: DataKind): boolean {
  return (
    kind === "issue-comment" || kind === "maintainer-comment" || kind === "maintainer-clarification"
  );
}

/**
 * The comments a prompt shows, in the issue's order. When there are more than
 * the cap, maintainers' comments go first, then the newest of the others.
 */
function shownOf(comments: readonly IssueComment[]): readonly IssueComment[] {
  if (comments.length <= MAX_ISSUE_COMMENTS) return comments;
  const newest = comments.map((comment, index) => ({ comment, index })).reverse();
  const ranked = [
    ...newest.filter(({ comment }) => comment.maintainer === true),
    ...newest.filter(({ comment }) => comment.maintainer !== true),
  ];
  return ranked
    .slice(0, MAX_ISSUE_COMMENTS)
    .sort((a, b) => a.index - b.index)
    .map(({ comment }) => comment);
}

function shownComments(issue: IssueBrief): readonly IssueComment[] {
  return shownOf(issue.comments);
}

function commentBlocks(issue: IssueBrief): DataBlock[] {
  return shownComments(issue).map((comment) => ({
    kind: commentKind(comment),
    text: comment.text,
    maxChars: ISSUE_COMMENT_CAP,
  }));
}

function issueBlocks(issue: IssueBrief): DataBlock[] {
  return [
    { kind: "issue-title", text: issue.title, maxChars: ISSUE_TITLE_CAP },
    { kind: "issue-description", text: issue.description, maxChars: ISSUE_BODY_CAP },
    ...commentBlocks(issue),
  ];
}

/** Host facts about the issue. Comment text never becomes one of these values. */
function issueRun(issue: IssueBrief): Readonly<Record<string, string>> {
  const maintainers = shownComments(issue).flatMap((comment, index) =>
    comment.maintainer === true ? [String(index + 1)] : [],
  );
  const omitted = issue.comments.length - shownComments(issue).length;
  return {
    ...(maintainers.length === 0 ? {} : { maintainerComments: maintainers.join(" ") }),
    ...(omitted === 0 ? {} : { omittedComments: String(omitted) }),
  };
}

function linesRun(maxChangedLines: number | undefined): Readonly<Record<string, string>> {
  if (maxChangedLines === undefined) return {};
  if (!Number.isSafeInteger(maxChangedLines) || maxChangedLines < 0) {
    throw new TypeError("maxChangedLines must be a non-negative integer");
  }
  return { maxChangedLines: String(maxChangedLines) };
}

/**
 * The accepted plan as one JSON object. `change` cannot invent a sibling
 * field. `noTest` is not here: the host writes it on Run.
 */
function acceptedPlanJson(plan: AcceptedPlan): string {
  return JSON.stringify({
    change: plan.change,
    files: [...plan.files],
    ...(plan.test === undefined ? {} : { test: { file: plan.test.file, name: plan.test.name } }),
    estimatedLines: plan.estimatedLines,
  });
}

/**
 * Cap on the accepted plan as JSON, in characters.
 *
 * It is the JSON of a plan at every schema maximum the builder is shown
 * (`change`, `files`, `test`, `estimatedLines`), each character escaped the
 * way `JSON.stringify` escapes the worst one (`\u0000` in text, `"` in a
 * path). Every plan `parsePlan` accepts fits, so a build prompt never cuts
 * one. A larger value is refused before rendering.
 */
export const ACCEPTED_PLAN_CAP = acceptedPlanJson({
  change: "\u0000".repeat(MAX_TEXT_CHARS),
  files: Array.from({ length: MAX_ITEMS }, () => '"'.repeat(MAX_LINE_CHARS)),
  test: { file: '"'.repeat(MAX_LINE_CHARS), name: "\u0000".repeat(MAX_LINE_CHARS) },
  estimatedLines: MAX_ESTIMATED_LINES,
}).length;

/** The host's fact that the plan has no test, or nothing when it names one. */
function planRun(plan: AcceptedPlan): Readonly<Record<string, string>> {
  if (plan.noTest === undefined) return {};
  return { noTest: plan.noTest };
}

function requireBudget(maxDataChars: number): number {
  if (!Number.isSafeInteger(maxDataChars) || maxDataChars < 0) {
    throw new TypeError("maxDataChars must be a non-negative integer");
  }
  return maxDataChars;
}

function requirePlan(plan: AcceptedPlan): string {
  const hasTest = plan.test !== undefined;
  if (hasTest === (plan.noTest !== undefined)) {
    throw new TypeError("an accepted plan has a test or a noTest reason, not both and not neither");
  }
  return acceptedPlanJson(plan);
}

function listed(values: readonly string[], label: string): string[] {
  if (!Array.isArray(values)) throw new TypeError(`${label} must be a list`);
  const lines: string[] = [];
  for (const value of values) {
    if (typeof value !== "string") throw new TypeError(`${label} must be text`);
    const line = value.replace(/\r\n?/gu, "\n").trim();
    if (line !== "") lines.push(line);
  }
  return lines;
}

function savedJson(saved: SavedWork): string {
  const files = listed(saved.files, "saved files");
  const commits = listed(saved.commits, "saved commits");
  if (files.length === 0 && commits.length === 0) {
    throw new TypeError("saved work must list a file or a commit");
  }
  return JSON.stringify({ files, commits });
}

/**
 * Maintainer comments the prompt did not show whole: past the comment cap,
 * or cut by a character budget. In the issue's order.
 */
function omittedMaintainers(
  comments: readonly IssueComment[],
  blocks: readonly DataBlock[],
  maxDataChars: number,
): readonly OmittedMaintainerComment[] {
  const shown = shownOf(comments);
  const cut = new Set<IssueComment>();
  let remaining = maxDataChars;
  let index = 0;
  for (const block of blocks) {
    const room = Math.min(remaining, block.maxChars ?? remaining);
    const source = block.text.replace(/\r\n?/gu, "\n");
    const kept = fitDataText(source, room);
    remaining -= kept.length;
    if (!isCommentKind(block.kind)) continue;
    const comment = shown[index];
    if (comment === undefined) throw new TypeError("a comment block has no comment");
    if (kept.length < source.length) cut.add(comment);
    index += 1;
  }
  if (index !== shown.length) throw new TypeError("comment blocks and comments disagree");
  const whole = new Set(shown.filter((comment) => !cut.has(comment)));
  return comments
    .filter((comment) => comment.maintainer === true && !whole.has(comment))
    .map(({ authorId, at }) => ({ authorId, at }));
}

function render(
  input: PlanPromptInput,
  data: readonly DataBlock[],
  extraRun: Readonly<Record<string, string>> = {},
): IssuePrompt {
  for (const comment of input.issue.comments) checkComment(comment);
  const hosted =
    input.instructions === undefined
      ? { run: {}, overlay: {} }
      : repoInstructionParts(input.instructions);
  const rendered = renderPrompt({
    template: input.template,
    ...hosted.overlay,
    data,
    maxDataChars: input.maxDataChars,
    run: {
      ...hosted.run,
      ...issueRun(input.issue),
      ...linesRun(input.maxChangedLines),
      ...extraRun,
    },
    nonce: input.nonce,
  });
  return {
    ...rendered,
    omittedMaintainerComments: omittedMaintainers(input.issue.comments, data, input.maxDataChars),
  };
}

/**
 * Renders the planner's prompt.
 *
 * Invariant: the title, the description and every comment are untrusted and
 * appear only inside a data fence. The host's word on which comments come
 * from maintainers, and which of those are clarifications, is the block
 * heading and `maintainerComments`, never text taken from the issue. Only a
 * maintainer's comment may be a clarification. A block that does not fit is
 * cut, and a maintainer comment left out for size is named on the result.
 */
export function renderPlanPrompt(input: PlanPromptInput): IssuePrompt {
  return render(input, issueBlocks(input.issue));
}

/** The end of `text`, from the start of a line when there is one in reach. */
function endOf(text: string, max: number): string {
  if (text.length <= max) return text;
  const end = text.slice(text.length - Math.max(0, max));
  const line = end.indexOf("\n");
  return line >= 0 && line < end.length / 2
    ? end.slice(line + 1)
    : end.replace(/^[\udc00-\udfff]/u, "");
}

const LEFT_OUT = "[the beginning of the output is left out]\n";

/** What failed stands at the end of an output, so its beginning is what is left out. `room` is what the plan left over. */
function failedBlocks({ failed, maxDataChars }: BuildPromptInput, room: number): DataBlock[] {
  if (failed === undefined) return [];
  const maxChars = Math.min(checkOutputRoom(maxDataChars), room);
  const head = `${FAILED[failed.code]}\n`;
  const output = failed.output.replace(/\r\n?/gu, "\n");
  const whole = head.length + output.length <= maxChars;
  const shown = whole ? output : LEFT_OUT + endOf(output, maxChars - head.length - LEFT_OUT.length);
  return [{ kind: "failed-host-check", text: head + shown, maxChars }];
}

/**
 * Renders the builder's prompt.
 *
 * Invariant: the accepted plan is JSON, quoted as data, ahead of the issue,
 * so a tight budget cuts the issue before the plan. A plan that would be cut
 * is refused instead, and the prompt is not rendered. When the plan has no
 * test, Run carries `noTest`, written here from the plan the host accepted.
 * The same quoting rules as {@link renderPlanPrompt} apply to the issue.
 *
 * @throws {TypeError} when the plan has both a test and `noTest`, or neither,
 * or `maxDataChars` is not a non-negative integer.
 */
export function renderBuildPrompt(input: BuildPromptInput): BuildPromptResult {
  const budget = requireBudget(input.maxDataChars);
  const plan = requirePlan(input.plan);
  if (plan.length > ACCEPTED_PLAN_CAP || plan.length > budget) {
    return { ok: false, why: "accepted-plan" };
  }
  return {
    ok: true,
    prompt: render(
      input,
      [
        { kind: "accepted-plan", text: plan, maxChars: ACCEPTED_PLAN_CAP },
        ...failedBlocks(input, budget - plan.length),
        ...issueBlocks(input.issue),
      ],
      planRun(input.plan),
    ),
  };
}

/**
 * The builder's prompt for a run that continues work the host saved.
 * Saved work is JSON (`files` and `commits`) and is refused when it would be
 * cut, including when the plan has already used the budget.
 *
 * @throws {TypeError} when the list is empty, or for the same plan errors as
 * {@link renderBuildPrompt}.
 */
export function renderContinueBuildPrompt(
  input: BuildPromptInput & { readonly saved: SavedWork },
): BuildPromptResult {
  const budget = requireBudget(input.maxDataChars);
  const plan = requirePlan(input.plan);
  if (plan.length > ACCEPTED_PLAN_CAP || plan.length > budget) {
    return { ok: false, why: "accepted-plan" };
  }
  const saved = savedJson(input.saved);
  if (saved.length > SAVED_WORK_CAP || plan.length + saved.length > budget) {
    return { ok: false, why: "saved-work" };
  }
  return {
    ok: true,
    prompt: render(
      input,
      [
        { kind: "accepted-plan", text: plan, maxChars: ACCEPTED_PLAN_CAP },
        { kind: "saved-work", text: saved, maxChars: SAVED_WORK_CAP },
        ...issueBlocks(input.issue),
      ],
      planRun(input.plan),
    ),
  };
}

/**
 * The one repair message for a plan or a build whose block did not parse.
 * It is the reviewer's repair message: the host's reason, then the previous
 * answer as quoted data.
 *
 * @throws {TypeError} if `nonce` is missing or not a valid nonce.
 */
export function repairIssuePrompt(
  failure: Extract<ParsedResult<never>, { ok: false }>,
  nonce: string,
  previousAnswer: string,
): string {
  return repairPrompt(failure, nonce, previousAnswer);
}
