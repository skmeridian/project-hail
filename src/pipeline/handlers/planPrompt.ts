/** Prompt assembly for the read-only issue planner. */
import { commentBrief } from "../build/brief.js";
import type { PlanComment } from "../build/brief.js";
import type { RenderedPrompt } from "../prompts.js";
import { renderPlanPrompt } from "./issuePrompt.js";
import type { IssueBrief, PlanPromptInput } from "./issuePrompt.js";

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

/** The comments that the planner and the builder may read: a maintainer wrote them and nobody else changed them. */
export function trustedComments(all: readonly PlanComment[]):
  | { readonly kind: "unread"; readonly reason: string }
  | {
      readonly kind: "read";
      readonly comments: IssueBrief["comments"];
      readonly leftOut: readonly string[];
    } {
  const ruling = commentBrief(all);
  if (ruling.unread) return { kind: "unread", reason: ruling.reason };
  const trusted = new Set(ruling.instructions);
  const comments = all
    .filter(({ id }) => trusted.has(id))
    .map(({ authorId, at, text }) => ({ authorId, at, text, maintainer: true }));
  return { kind: "read", comments, leftOut: ruling.leftOut };
}

/** Only comments with a trusted author and last editor enter the quoted prompt. */
export function renderPlannerPrompt(input: PlanPromptRequest): PlannerPrompt {
  const brief = trustedComments(input.issue.comments);
  if (brief.kind === "unread") return brief;
  const { comments, leftOut } = brief;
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
    leftOut,
  };
}
