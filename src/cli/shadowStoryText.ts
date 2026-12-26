import type { ShadowListEntry } from "../core/shadowDecisionList.js";
import type { StoredShadowDecision } from "../core/shadowDecisions.js";
import { FIX_ANSWER_EFFECT } from "../pipeline/handlers/fixAnswer.js";
import { FIX_POST_EFFECT, THREAD_REPLY_EFFECT } from "../pipeline/handlers/fixAfter.js";
import { NOTICE_EFFECT } from "../pipeline/handlers/common.js";
import { CONFLICT_NOT_KEPT } from "../pipeline/handlers/syncPush.js";
import { SUMMON_EFFECT } from "../pipeline/handlers/externalChain.js";
import { REVIEW_POST_EFFECT } from "../pipeline/handlers/reviewPost.js";
import { UNPUSHED_SOURCE, INTERNAL_SOURCE } from "../pipeline/handlers/reviewAtHead.js";
import { SHADOW_FIX_SUMMARY_EFFECT } from "../pipeline/handlers/shadowLoop.js";
import type {
  HeadStory,
  StoryFix,
  StoryKeptWork,
  StoryReview,
  StoryUnkept,
} from "../pipeline/stores/shadowStory.js";
import type { StoryWrite, StoryWriteKind } from "../pipeline/stores/shadowWrites.js";
import { againstLine, dueSentence, openLine, OUTCOME_SENTENCE } from "./shadowWords.js";
import { quoted, visible } from "./untrustedText.js";

const time = (at: Date): string => `${at.toISOString().slice(0, 16).replace("T", " ")} UTC`;
const short = (sha: string): string => visible(sha.slice(0, 12));
const some = (count: number, one: string): string =>
  `${String(count)} ${one}${count === 1 ? "" : "s"}`;

/** What each held-back text is, for a person. An unknown kind is named by its code. */
const COMMENT: Readonly<Record<string, string>> = {
  [REVIEW_POST_EFFECT]: "The review",
  [FIX_POST_EFFECT]: "The fix",
  [SHADOW_FIX_SUMMARY_EFFECT]: "A further fix",
  [NOTICE_EFFECT]: "A notice",
  [THREAD_REPLY_EFFECT]: "An answer in a review thread",
  [SUMMON_EFFECT]: "The request to an external reviewer",
  [FIX_ANSWER_EFFECT]: "An answer to a command",
};

/** Which commit was searched for known security problems. The two can differ, so it is said. Pure. */
function scannedLine({ vulnerabilities, commitSha }: StoredShadowDecision): string[] {
  if (vulnerabilities === undefined) return [];
  const { commit, outcome } = vulnerabilities;
  const found = outcome === "clean" ? "found nothing that counts" : "found something that counts";
  const which =
    commit === commitSha
      ? `the fix ${short(commit)}`
      : `the pushed commit ${short(commit)}. The fix changes no file that it reads, so the result holds for the fix too`;
  return [`The search for known security problems ${found}. It looked at ${which}.`];
}

/** The decision in sentences, the codes behind them. Pure. */
function decisionLines(decision: StoredShadowDecision): string[] {
  const { outcome, because, onlyIf, commitSha, headSha, resolvedByFix } = decision;
  const what =
    commitSha === headSha
      ? `about the pushed commit ${short(headSha)}`
      : `about the fix ${short(commitSha)}, which Hail stored and did not push`;
  return [
    `${OUTCOME_SENTENCE[outcome]} [${outcome}]`,
    ...because.map(againstLine),
    ...(outcome === "would-merge-if" || onlyIf.length === 0 ? [] : ["Open besides:"]),
    ...onlyIf.map(openLine),
    ...(resolvedByFix === 0
      ? []
      : [`${some(resolvedByFix, "open review thread")} left out, because the fix answered it.`]),
    ...scannedLine(decision),
    `This is ${what}. Decided ${time(decision.decidedAt)}.`,
  ];
}

/** What Hail would have told people about a stop. It may quote others, so it is marked like their text. */
function noticeLines(notice: StoredShadowDecision["notice"]): string[] {
  if (notice === null) return [];
  return [
    "What Hail would have said about it:",
    ...quoted([notice.what, notice.why].join("\n")),
    ...(notice.actions.length === 0 ? [] : ["What a person can do:"]),
    ...notice.actions.flatMap((action) => quoted(`- ${action}`)),
    "",
  ];
}

function reviewLines(review: StoryReview, head: string): string[] {
  const { commit, source, verdict, runner, findings } = review;
  const what = commit === head ? "the pushed commit" : "the stored fix";
  const own = source === INTERNAL_SOURCE || source === UNPUSHED_SOURCE;
  const by = own ? (runner === null ? "" : ` by ${visible(runner)}`) : ` by ${visible(source)}`;
  const said = verdict === "pass" ? "passed" : "changes requested";
  return [
    `REVIEW of ${short(commit)}, ${what}${by}, ${time(review.at)}: ${said}, ${some(findings.length, "finding")}`,
    ...(review.summary.trim() === "" ? [] : quoted(review.summary)),
    ...findings.flatMap(({ id, severity, title, body, file, line }, index) => [
      `  finding ${String(index + 1)} of ${String(findings.length)}, ${severity}`,
      ...quoted(
        [
          id,
          ...(file === undefined ? [] : [`${file}${line === undefined ? "" : `:${String(line)}`}`]),
        ]
          .map((part) => part.replace(/[\r\n]+/gu, " "))
          .join("  "),
      ),
      ...quoted(title),
      ...(body.trim() === "" ? [] : quoted(body)),
    ]),
  ];
}

/** Why the change of a fix cannot be shown or written. */
export const NO_PATCH = {
  "too-large": "Its patch is larger than 5 MiB and was not stored.",
  none: "No patch is stored for it: an earlier version of Hail made it, it could not be made, or its time is over.",
  damaged: "Its stored patch is damaged (the digest does not match).",
} as const;

function fixLines({ commit, change, at }: StoryFix, hint: string): string[] {
  if (commit === null) {
    return [`FIX, ${time(at)}: too large to be kept, so Hail stopped here`];
  }
  const title = `FIX ${short(commit)}, stored and not pushed, ${time(at)}`;
  if (change === null) return [title, `  ${NO_PATCH.none}`];
  const { files, fileCount, hasPatch } = change;
  const counts = (added: number | null, deleted: number | null): string =>
    added === null || deleted === null ? "binary" : `+${String(added)} -${String(deleted)}`;
  const more = fileCount - files.length;
  return [
    `${title}: ${some(fileCount, "file")} changed since the pushed commit`,
    ...files.flatMap((file) =>
      quoted(`${counts(file.added, file.deleted).padEnd(10)} ${visible(file.path)}`),
    ),
    ...(more > 0 ? [`  and ${some(more, "more file")}`] : []),
    hasPatch ? `  To read it: ${hint}` : `  ${NO_PATCH["too-large"]}`,
  ];
}

const WRITE: Readonly<Record<StoryWriteKind, string>> = {
  push: "push a fix",
  "answer-thread": "answer a review thread",
  "resolve-thread": "resolve a review thread",
  "ask-reviewer": "ask an external reviewer",
  merge: "merge",
  enqueue: "put it into the merge queue",
  dequeue: "take it out of the merge queue",
  "delete-branch": "delete the branch",
};

/** What Hail would have done besides posting, each kind once with its count, in the order of time. */
function writeLines(writes: readonly StoryWrite[]): string[] {
  if (writes.length === 0) return [];
  const done = [...new Set(writes.map(({ kind }) => kind))].map((kind) => {
    const count = writes.filter((write) => write.kind === kind).length;
    return count === 1 ? WRITE[kind] : `${WRITE[kind]} (${String(count)} times)`;
  });
  return [`HAIL WOULD ALSO HAVE done this, and did not: ${done.join(", ")}.`, ""];
}

/** A settled conflict that was not stored, in the words of the job outcome. */
function unkeptLines(unkept: readonly StoryUnkept[]): string[] {
  if (unkept.length === 0) return [];
  return [...unkept.map(({ why }) => CONFLICT_NOT_KEPT[why].shown), ""];
}

/** Work that is stored and is no fix, each with the command that writes it to a file. */
function keptLines(kept: readonly StoryKeptWork[]): string[] {
  return [
    ...keptList(
      "A CONFLICT WITH THE BASE BRANCH that an agent settled. Hail would have pushed the merge. The patch shows what the agent made of both sides; it is to read, not to apply.",
      kept.filter(({ settledConflict }) => settledConflict),
    ),
    ...keptList(
      "WORK HAIL KEPT from a run that ended without a fix. Hail did not accept it, so read it before you use it.",
      kept.filter(({ settledConflict }) => !settledConflict),
    ),
  ];
}

function keptList(title: string, kept: readonly StoryKeptWork[]): string[] {
  if (kept.length === 0) return [];
  return [
    title,
    ...kept.map(
      ({ id, commit, bytes, at }) =>
        `  made on ${short(commit)}, ${String(bytes)} bytes, ${time(at)}. To write it to a file: hail patch export ${visible(id)}`,
    ),
    "",
  ];
}

/** The newest fix of a story that has a commit: with it come all fixes before it. */
export function lastFix(story: HeadStory): StoryFix | null {
  const fixes = story.steps.flatMap((step) => (step.kind === "fix" ? [step] : []));
  return fixes.findLast(({ commit }) => commit !== null) ?? null;
}

/** Said with a fix whose commit is not the current one of the pull request, or may not be. */
export function olderFix(remoteSha: string, currentHead: string | null): string | null {
  if (remoteSha === currentHead) return null;
  return currentHead === null
    ? "Hail does not know the current commit of the pull request, so this fix may be for an earlier one."
    : `The pull request has a newer commit, ${short(currentHead)}. This fix is for the earlier commit ${short(remoteSha)} and may not fit the newer one.`;
}

const LEGEND = [
  'Every line that begins with "  | " is text of an AI agent or of a comment, not a',
  "statement of Hail. Long lines are folded, and nothing is cut.",
  "",
];

/**
 * One commit on the code host: the decision, the rounds and the comments. Pure.
 *
 * Invariant: text of an agent stands in lines of its own, each behind the
 * mark of `quoted`. No line of Hail's holds any of it.
 */
function headLines(
  story: HeadStory,
  title: string,
  legend: readonly string[],
  hint: string,
): string[] {
  const { decision, steps, comments, writes, kept, unkept, head } = story;
  // One patch holds every fix since the pushed commit, so only the last one is written.
  const last = lastFix(story);
  return [
    title,
    ...(decision === null ? [] : decisionLines(decision)),
    "",
    ...legend,
    ...noticeLines(decision?.notice ?? null),
    ...steps.flatMap((step, index) => {
      const lines =
        step.kind === "review"
          ? reviewLines(step, head)
          : fixLines(step, step === last ? hint : "it is part of the last fix below");
      return [`${String(index + 1)}. ${lines[0] ?? ""}`, ...lines.slice(1), ""];
    }),
    ...keptLines(kept),
    ...unkeptLines(unkept),
    ...writeLines(writes),
    ...(comments.length === 0
      ? []
      : ["WHAT HAIL WOULD HAVE POSTED on the pull request. Nothing was posted.", ""]),
    ...comments.flatMap(({ kind, text, at }) => [
      `${COMMENT[kind] ?? `A comment [${visible(kind)}]`}, ${time(at)}`,
      ...quoted(text),
      "",
    ]),
  ];
}

/** What the command prints about a pull request that Hail took up in shadow mode. Pure. */
export function storyText(
  entry: ShadowListEntry,
  stories: readonly HeadStory[],
  all: boolean,
): string {
  const pr = visible(`${entry.repo}#${String(entry.number)}`);
  const { currentHead, due } = entry;
  const shown = all ? stories : stories.slice(0, 1);
  const rest = stories.length - shown.length;
  const atHead = stories.some((story) => story.head === currentHead);
  const intro: string[] = [];
  if (due !== null) {
    const commit = currentHead === null ? "" : ` ${short(currentHead)}`;
    intro.push(`${pr}: no decision yet about the current commit${commit}.`, dueSentence(due, time));
    if (shown.length > 0) {
      intro.push(atHead ? "So far:" : "What follows is about an earlier commit.");
    }
    intro.push("");
  }
  if (shown.length === 0) return `${intro.join("\n")}`;
  const older = shown[0] === undefined ? null : olderFix(shown[0].head, currentHead);
  const hint = `hail decisions show ${pr} --fix fix.patch${older === null ? "" : `\n  ${older}`}`;
  const body = shown.flatMap((story, index) => {
    const title = `${pr}, commit ${short(story.head)}`;
    // After the first decision, before the first text of somebody else.
    return index === 0
      ? headLines(story, title, LEGEND, hint)
      : headLines(
          story,
          title,
          [],
          "only the fix of the first commit here can be written to a file",
        );
  });
  const hidden = rest === 0 ? [] : [`${some(rest, "other commit")} not shown; use --all`, ""];
  return [...intro, ...body, ...hidden].join("\n");
}
