/**
 * The two model calls that turn an issue into a change: a read-only plan,
 * then a build of the accepted plan. Pure: text in, prompt out.
 * Nothing calls either yet.
 */
import { isAccountId } from "../../reviewers/shared.js";
import { fitDataText, renderPrompt } from "../prompts.js";
import type { DataBlock, DataKind, RenderedPrompt } from "../prompts.js";
import type { ParsedResult, PlanAnswer } from "../types.js";
import type { TrustedInstructions } from "./ports.js";
import { repairPrompt } from "./reviewPrompt.js";
import { repoInstructionParts } from "./repoInstructions.js";

/** Cap on the issue title, in characters. The rest is cut and marked. */
export const ISSUE_TITLE_CAP = 300;
/** Cap on the issue description, in characters. */
export const ISSUE_BODY_CAP = 16_000;
/** Cap on one comment, in characters. */
export const ISSUE_COMMENT_CAP = 2_000;
/** Cap on the accepted plan as rendered, in characters. */
export const ACCEPTED_PLAN_CAP = 8_000;
/** Cap on the saved-work block, in characters. */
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

/** The plan the host accepted. Its words are model output and stay in a data block. */
export type AcceptedPlan = Pick<PlanAnswer, "change" | "files" | "test" | "estimatedLines">;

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
}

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

function planText(plan: AcceptedPlan): string {
  const files = plan.files.length === 0 ? "(none)" : plan.files.join("\n");
  const test = plan.test === undefined ? "none" : `${plan.test.file}\n${plan.test.name}`;
  return [
    "Change:",
    plan.change,
    "",
    "Files:",
    files,
    "",
    "Test:",
    test,
    "",
    `Estimated lines: ${String(plan.estimatedLines)}`,
  ].join("\n");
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

function savedText(saved: SavedWork): string {
  const files = listed(saved.files, "saved files");
  const commits = listed(saved.commits, "saved commits");
  if (files.length === 0 && commits.length === 0) {
    throw new TypeError("saved work must list a file or a commit");
  }
  return [
    "Files:",
    files.length === 0 ? "(none)" : files.join("\n"),
    "",
    "Commits:",
    commits.length === 0 ? "(none)" : commits.join("\n"),
  ].join("\n");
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

function render(input: PlanPromptInput, data: readonly DataBlock[]): IssuePrompt {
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
    run: { ...hosted.run, ...issueRun(input.issue), ...linesRun(input.maxChangedLines) },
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

/**
 * Renders the builder's prompt.
 *
 * Invariant: the accepted plan is quoted as data, ahead of the issue, so a
 * tight budget cuts the issue before the plan. The same quoting rules as
 * {@link renderPlanPrompt} apply to the issue.
 */
export function renderBuildPrompt(input: BuildPromptInput): IssuePrompt {
  return render(input, [
    { kind: "accepted-plan", text: planText(input.plan), maxChars: ACCEPTED_PLAN_CAP },
    ...issueBlocks(input.issue),
  ]);
}

/**
 * The builder's prompt for a run that continues work the host saved.
 * The Saved work block lists the files and commits already there.
 *
 * @throws {TypeError} when the list is empty.
 */
export function renderContinueBuildPrompt(
  input: BuildPromptInput & { readonly saved: SavedWork },
): IssuePrompt {
  return render(input, [
    { kind: "accepted-plan", text: planText(input.plan), maxChars: ACCEPTED_PLAN_CAP },
    { kind: "saved-work", text: savedText(input.saved), maxChars: SAVED_WORK_CAP },
    ...issueBlocks(input.issue),
  ]);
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
