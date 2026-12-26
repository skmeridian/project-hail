import type { ShadowListEntry } from "../core/shadowDecisionList.js";
import type { HeadStory, StoryFix, StoryReview } from "../pipeline/stores/shadowStory.js";
import { jsonDecision } from "./commands/decisions.js";

/** Raised when a field goes or means something else. A new field does not raise it. */
export const STORY_VERSION = 1;

function jsonReview(review: StoryReview, head: string): Record<string, unknown> {
  const { commit, source, runner, verdict, at, summary, findings } = review;
  return {
    ...{ commit, judged: commit === head ? "pushed-head" : "stored-fix" },
    ...{ source, runner, verdict, at, summary },
    findings: findings.map((finding) => ({
      ...{ id: finding.id, severity: finding.severity, category: finding.category ?? null },
      ...{ file: finding.file ?? null, line: finding.line ?? null },
      ...{ title: finding.title, body: finding.body },
    })),
  };
}

function jsonFix({ commit, change, at }: StoryFix): Record<string, unknown> {
  return {
    /** Null: it was too large to be kept. */
    ...{ commit, at },
    /** Of the whole change since the head on the code host. At most 500; `fileCount` counts all. */
    ...{ files: change?.files ?? null, fileCount: change?.fileCount ?? null },
    /** Whether `--fix` can write it, when it is the last one at the newest head. */
    patchStored: change?.hasPatch ?? false,
  };
}

function jsonHead(story: HeadStory, currentHead: string | null): Record<string, unknown> {
  const { head, decision, steps, comments, writes, kept, unkept } = story;
  return {
    ...{ head, current: head === currentHead },
    decision: decision === null ? null : jsonDecision(decision),
    reviews: steps.flatMap((step) => (step.kind === "review" ? [jsonReview(step, head)] : [])),
    fixes: steps.flatMap((step) => (step.kind === "fix" ? [jsonFix(step)] : [])),
    comments: comments.map(({ kind, at, text }) => ({ kind, at, text })),
    /** What else Hail would have done on the code host. The text of an answer is in `comments`. */
    writes: writes.map(({ kind, at, target }) => ({ kind, at, target })),
    /**
     * Work of runs that ended without a fix, and how an agent settled a conflict
     * (`settledConflict`). `hail patch export <id>` writes one to a file.
     */
    keptWork: kept.map(({ id, commit, bytes, at, settledConflict }) => ({
      ...{ id, commit, bytes, at, settledConflict },
    })),
    /** A settled conflict that could not be stored, and why. */
    unkeptConflict: unkept.map(({ why, at }) => ({ why, at })),
  };
}

/**
 * What `hail decisions show --json` prints: the same as for a person, for a
 * script that compares it with something else. Pure. The shape is a contract.
 *
 * Invariants: every commit on the code host that Hail worked on is in it,
 * the current one first; text of agents and people is only ever a value; and
 * the text of a patch is not in it.
 */
export function storyJson(
  entry: ShadowListEntry,
  stories: readonly HeadStory[],
): Record<string, unknown> {
  const { threadKey, repo, number, currentHead, closedAt, due } = entry;
  return {
    version: STORY_VERSION,
    ...{ thread: threadKey, repo, number, currentHead },
    /** Hail does not know whether it was merged or only closed. */
    closedAt,
    /** Why the current head has no decision; null when it has one. As in `hail decisions --json`. */
    due,
    /** Writes the last fix at the first of `heads` to a new file. */
    patchCommand: `hail decisions show ${repo}#${String(number)} --fix <file>`,
    heads: stories.map((story) => jsonHead(story, currentHead)),
  };
}
