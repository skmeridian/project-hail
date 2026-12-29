/** Prompt assembly for the read-only issue planner. */
import { commentBrief } from "../build/brief.js";
import type { BriefComment } from "../build/brief.js";
import type { RenderedPrompt } from "../prompts.js";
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

export type PlannerPrompt =
  /** A role or a comment could not be read: read again before a run is paid for. */
  | { readonly kind: "unread"; readonly reason: string }
  | {
      readonly kind: "prompt";
      readonly prompt: RenderedPrompt;
      /** Maintainer comments that somebody else edited, by id. The planner did not see them. */
      readonly leftOut: readonly string[];
    };

/** Only comments with a trusted author and last editor enter the quoted prompt. */
export function renderPlannerPrompt(input: PlanPromptRequest): PlannerPrompt {
  const ruling = commentBrief(input.issue.comments);
  if (ruling.unread) return { kind: "unread", reason: ruling.reason };
  const trusted = new Set(ruling.instructions);
  const comments = input.issue.comments
    .filter(({ id }) => trusted.has(id))
    .map(({ authorId, at, text }) => ({ authorId, at, text, maintainer: true }));
  const rendered = renderPlanPrompt({
    ...input,
    issue: { title: input.issue.title, description: input.issue.description, comments },
  });
  const omitted = String(input.issue.comments.length - comments.length);
  return {
    kind: "prompt",
    prompt: {
      ...rendered,
      text: `${rendered.text}\n\n${omitted} comment(s) were left out, because a maintainer did not write them or somebody else edited them.`,
    },
    leftOut: ruling.leftOut,
  };
}
