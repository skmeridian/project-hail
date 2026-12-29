/** Prompt assembly for the read-only issue planner. */
import { commentBrief } from "../build/brief.js";
import type { BriefComment } from "../build/brief.js";
import { maintains } from "../build/facts.js";
import { renderPlanPrompt } from "./issuePrompt.js";
import type { IssueBrief, PlanPromptInput } from "./issuePrompt.js";

export interface PlanComment extends BriefComment {
  readonly text: string;
  readonly at: string;
  readonly authorId: string;
}

export interface PlanPromptRequest extends Omit<PlanPromptInput, "issue"> {
  readonly issue: Omit<IssueBrief, "comments"> & { readonly comments: readonly PlanComment[] };
}

/** Only comments with trusted author and last editor enter the quoted prompt. */
export function renderPlannerPrompt(input: PlanPromptRequest) {
  const ruling = commentBrief(input.issue.comments);
  const trusted = new Set(ruling.instructions);
  const comments = input.issue.comments
    .filter(({ id }) => trusted.has(id))
    .map(({ authorId, at, text }) => ({ authorId, at, text, maintainer: true }));
  const rendered = renderPlanPrompt({
    ...input,
    issue: { title: input.issue.title, description: input.issue.description, comments },
  });
  const strangerCount = input.issue.comments.filter(({ by, lastEditor }) => {
    const authorTrusted = by.ok && maintains(by.value);
    const editorTrusted =
      lastEditor.state === "never edited" ||
      (lastEditor.state === "account" &&
        lastEditor.account.ok &&
        maintains(lastEditor.account.value));
    return !authorTrusted || !editorTrusted;
  }).length;
  return {
    ...rendered,
    text: `${rendered.text}\n\n${String(strangerCount)} non-maintainer or untrusted comment(s) were omitted.`,
  };
}
