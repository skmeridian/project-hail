/**
 * Whether a change is still needed, when the base branch changed the same
 * files meanwhile. The host finds the files, the reviewer judges, and a
 * person decides. Hail closes nothing because of it. Pure.
 */
import { createHash } from "node:crypto";

import type { OutcomeWithFollowUps } from "../../core/followUps.js";
import type { JsonObject, VerdictRecord } from "../../core/types.js";
import { tagHint } from "../notices.js";
import type { NoticeContext } from "../notices.js";
import type { DataBlock } from "../prompts.js";
import type { Finding } from "../types.js";
import type { BaseChanges } from "./ports.js";
import {
  INTERNAL_SOURCE,
  SUPERSEDED_CATEGORY,
  isSuperseded,
  stopNotice,
  stopWith,
} from "./shared.js";

/** Cap on the list of files, in characters: the one part no setting bounds. */
const MAX_LIST_CHARS = 4_000;

/**
 * The question, as text of the instruction section. It is asked only with
 * the material of {@link baseChangeBlocks}, so a review without any pays
 * nothing for it, and it holds no text of the repository.
 */
export const STILL_NEEDED_QUESTION = `## Is this change still needed?

The base branch changed some of the same files after this branch left it. "Changes on the base branch" lists those files with the base's own diffs, which the diff under review does not contain. A file marked "in part" is shown only where the base worked nearest to this change, and one marked "name only" not at all.

Judge whether the base already does what this pull request sets out to do, also when it does so in another way. If it does, report exactly one finding with category \`${SUPERSEDED_CATEGORY}\` and severity \`MAJOR\`, with the base's file and line that does it, and say what of this change would still be needed. If the change is still needed, report nothing about this. If you cannot tell, say so in the summary. Review the change itself as usual.`;

/** What the base did to the same files, as one short id: equal ids are the same question. */
export function questionId(changes: BaseChanges): string {
  const { mergeBase, files } = changes;
  const what = files.map(({ path, blob }) => [path, blob]);
  return createHash("sha256")
    .update(JSON.stringify([mergeBase, what]))
    .digest("hex")
    .slice(0, 16);
}

/** The member of a verdict's `detail` that says the change is still needed, given what the base did: a {@link questionId}. */
const STILL_NEEDED_DETAIL = "stillNeededGiven";

/** The same member of a verdict that found the change superseded. */
const SUPERSEDED_DETAIL = "supersededGiven";

/** What a verdict records about the question: how it was answered, and for what state of the base's files. */
export function stillNeededDetail(
  asked: BaseChanges | null,
  findings: readonly Finding[],
): JsonObject {
  if (asked === null) return {};
  const member = findings.some(isSuperseded) ? SUPERSEDED_DETAIL : STILL_NEEDED_DETAIL;
  return { [member]: questionId(asked) };
}

/** The question a review answered with "superseded", or null when it did not. */
export function supersededQuestion({ detail }: Pick<VerdictRecord, "detail">): string | null {
  const question = detail[SUPERSEDED_DETAIL];
  return typeof question === "string" ? question : null;
}

/**
 * How many reviews of the pull request's commit `headSha` found the change
 * superseded before `record` was made, or so far. Whatever base they were
 * made on: so a repeated job counts the same after a change of the base. Pure.
 */
export function supersededBefore(
  history: readonly VerdictRecord[],
  headSha: string,
  record?: VerdictRecord,
): number {
  const earlier = record === undefined ? history : history.slice(0, history.indexOf(record));
  return earlier.filter(
    (row) =>
      row.source === INTERNAL_SOURCE && row.headSha === headSha && supersededQuestion(row) !== null,
  ).length;
}

/** Whether an earlier review answered this very question with "still needed". A later round does not pay for it again. */
export function answeredBefore(
  history: readonly Pick<VerdictRecord, "detail">[],
  changes: BaseChanges,
): boolean {
  const id = questionId(changes);
  return history.some(({ detail }) => detail[STILL_NEEDED_DETAIL] === id);
}

/** The base's side of the files changed on both sides, as untrusted data. None when there is no such file. */
export function baseChangeBlocks(changes: BaseChanges | null): DataBlock[] {
  if (changes === null) return [];
  const { files } = changes;
  const list = files
    .map(({ path, diff, partial }) =>
      diff === null ? `${path} (name only)` : partial ? `${path} (in part)` : path,
    )
    .join("\n");
  const names =
    list.length <= MAX_LIST_CHARS
      ? list
      : `${list.slice(0, list.lastIndexOf("\n", MAX_LIST_CHARS))}\n(${String(files.length)} files in all)`;
  const diffs = files.flatMap(({ diff }) => (diff === null ? [] : [diff]));
  return [{ kind: "base-diff", text: [names, ...diffs].join("\n\n") }];
}

/**
 * What the host makes of findings about a superseded change.
 *
 * Invariants:
 * - The category counts only when the question was asked. Otherwise it
 *   becomes `other` and the finding is an ordinary one, so a reviewer cannot keep a
 *   finding from the fixer by naming it so.
 * - A superseded finding always blocks: with a lower severity it would pass
 *   by unseen.
 */
export function settleSuperseded(findings: readonly Finding[], asked: boolean): Finding[] {
  return findings.map((finding) => {
    if (!isSuperseded(finding)) return finding;
    if (!asked) return { ...finding, category: "other" };
    return finding.severity === "MINOR" ? { ...finding, severity: "MAJOR" } : finding;
  });
}

/** The host's own sentence for the summary of a review that was asked the question, else the summary. */
export function withBaseChangeNote(summary: string, changes: BaseChanges | null): string {
  if (changes === null) return summary;
  const count = changes.files.length;
  const files = count === 1 ? "1 file" : `${String(count)} files`;
  const note = `The base branch also changed ${files} of this pull request since the two parted, so the review was asked whether the change is still needed.`;
  return summary === "" ? note : `${summary}\n\n${note}`;
}

/**
 * The host's own sentence for the summary where nobody knows what the base
 * did: the question could not be asked, and the reader must not take its
 * absence for "the base left the files alone".
 */
export function withUnknownBaseNote(summary: string): string {
  const note =
    "Hail could not tell whether the base branch changed files of this pull request, because the two have no commit in common. The review was not asked whether the change is still needed: a person should check that.";
  return summary === "" ? note : `${summary}\n\n${note}`;
}

/** The stop when the review says the base already does what the change is for. */
export function supersededStop(at: NoticeContext, reviewTag: string): OutcomeWithFollowUps {
  const notice = stopNotice(
    "gate-blocked",
    at,
    {
      reason: "change-superseded",
      what: "The review says that the base branch already does what this pull request is for.",
      why: "The base branch changed the same files after this branch left it. No fix was started, and Hail closes nothing: a person decides whether the change is still needed.",
    },
    [
      "Close the pull request if it is no longer needed.",
      `If it is still needed, comment ${tagHint(reviewTag)}. Hail then reviews this commit again without asking whether it is needed, and that review counts. It is asked again only when the base branch changes these files once more.`,
      "Or merge the base branch into it. Hail then reviews the new commit against the base as it is now.",
    ],
  );
  return stopWith(notice, "the change may be superseded; a person decides");
}
