/** Bounded, defanged issue notices for the issue build flow. */
import type { BuildItemState } from "../../core/buildItems.js";
import { explainReason } from "../../core/statusReasons.js";
import { redact } from "../../util/redact.js";
import { defangTags } from "../../util/tags.js";
import type { PlanAnswer } from "../types.js";
import { APPROVAL_REASONS } from "./issueReply.js";
import { defuseReferences } from "../protocol/defuseReferences.js";
import type { BuildResultFacts } from "../../core/buildItems.js";

export interface IssueNoticeInput {
  readonly reason: string;
  readonly state: BuildItemState;
  readonly planNumber: number;
  readonly plan: PlanAnswer | null;
  readonly ruling: {
    readonly concerns: readonly { readonly kind: string; readonly text: string }[];
    readonly partNumber?: number;
    /** A part that may have an issue nobody stored. */
    readonly unnoted?: { readonly part: number; readonly issue: number | null };
  } | null;
  readonly tags: { readonly approve: string; readonly answer: string };
  readonly labelName: string;
  /** The issue this one is a part of. */
  readonly parentIssue: number | null;
  /** What the builder said; quoted, never followed. */
  readonly resultFacts?: BuildResultFacts | null;
  /** The pull request of this round, and the branch it is opened from. */
  readonly pullNumber?: number | null;
  readonly branch?: string | null;
  readonly partIssues?: readonly {
    readonly number: number;
    readonly issue: number | null;
    readonly linked: boolean;
  }[];
}

const MAX_NOTICE = 6_000;
const MAX_FIELD = 700;

/**
 * The words of an untrusted value, without the characters nobody sees and
 * without secrets. A hidden character inside a token or a reference would
 * keep it from being found, so those go first, and with nothing in their
 * place. Line breaks and other spaces become one space.
 */
export function visibleWords(value: string): string {
  const seen = redact(value)
    .replace(/[\s\p{Z}]+/gu, " ")
    .replace(/[\p{C}\p{Default_Ignorable_Code_Point}]+/gu, "");
  return redact(seen);
}

/** Make an untrusted value plain, bounded display text, never a Markdown block. */
export function field(value: string, tags: readonly string[], max = MAX_FIELD): string {
  const plain = defuseReferences(visibleWords(value))
    // No link, no picture, no block: what an outsider wrote must not look like Hail's own.
    .replace(/\b(?:[a-z][a-z0-9+.-]*:\/\/|www\.)\S*/giu, " (link) ")
    .replace(/[<>`#*_{}|@[\]\\]/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();
  const defanged = defangTags(plain, tags).replace(/[\r\n\u2028\u2029]+/gu, " ");
  return Array.from(defanged).slice(0, max).join("").trim();
}

/** A name as code: nothing in it is Markdown, and no character of it is lost but a backtick. */
export function name(value: string, max = 200): string {
  const plain = defuseReferences(visibleWords(value)).replace(/`+/gu, " ").trim();
  const shown = Array.from(plain).slice(0, max).join("");
  return shown === "" ? "not available" : `\`${shown}\``;
}

function safeCount(value: number): string {
  return Number.isSafeInteger(value) && value >= 0 ? String(value) : "not available";
}

function shortPlan(plan: PlanAnswer | null, tags: readonly string[]): string[] {
  if (plan === null) return ["Plan details are not available."];
  const lines = [
    `Change: ${field(plan.change, tags)}.`,
    `Files: ${
      plan.files.length === 0
        ? "none"
        : plan.files
            .slice(0, 10)
            .map((file) => name(file))
            .join(", ")
    }${plan.files.length > 10 ? ` and ${plan.files.length - 10} more` : ""}.`,
    `Estimated size: ${safeCount(plan.estimatedLines)} changed lines.`,
    `Test: ${plan.test === undefined ? field(plan.noTest ?? "not available", tags) : `${name(plan.test.file)}, ${field(plan.test.name, tags, 300)}`}.`,
  ];
  if (plan.parts.length > 0) {
    lines.push("Parts:");
    plan.parts.slice(0, 10).forEach((part, index) => {
      lines.push(
        `${index + 1}. ${field(part.change, tags, 260)} (${safeCount(part.estimatedLines)} lines)`,
      );
    });
    if (plan.parts.length > 10) lines.push(`and ${plan.parts.length - 10} more parts.`);
  }
  lines.push(
    `Open question: ${plan.question === undefined ? "none" : `${field(plan.question, tags)}.`}`,
  );
  return lines;
}

function heading({ state, reason }: IssueNoticeInput): string {
  if (reason === "build-open") return "## The pull request is open";
  if (reason === "build-merged") return "## The pull request was merged";
  if (state === "question") return "## A decision is needed";
  if (state === "done" && reason === "build-split-done") return "## All parts are done";
  if (state === "done") return "## This issue is already done";
  if (state === "stopped") return "## This build stopped";
  return "## Issue build update";
}

function action(input: IssueNoticeInput): string[] {
  if (input.reason === "build-open")
    return ["The review goes on there. To stop it, take Hail's label off the pull request."];
  if (input.reason === "build-pull-goes-on")
    return ["To stop Hail there, take its label off the pull request, or close it."];
  if (input.reason === "build-merged") return ["Close this issue if no work remains."];
  if (input.state === "question") {
    if (["build-runs-lost", "build-turns-spent", "build-agent-blocked"].includes(input.reason)) {
      return [
        `Write \`${input.tags.answer}\` followed by your answer. Hail will plan again with it.`,
      ];
    }
    if (input.reason === "build-split-unsupported") {
      return [
        `Create the planned parts by hand, or write \`${input.tags.answer}\` followed by what should happen instead.`,
      ];
    }
    const approval =
      input.planNumber === 1 ? input.tags.approve : `${input.tags.approve} ${input.planNumber}`;
    const answer = `Write \`${input.tags.answer}\` followed by your answer. Hail then plans again with it.`;
    return APPROVAL_REASONS.has(input.reason)
      ? [`Write \`${approval}\` to approve this plan.`, answer]
      : [answer];
  }
  if (input.state === "stopped" && input.parentIssue !== null) {
    return [
      `The parts behind it do not start. To plan the rest again, a maintainer removes the ${name(input.labelName, 100)} label from #${String(input.parentIssue)} and sets it again.`,
    ];
  }
  if (input.state === "stopped") {
    if (input.reason === "build-no-change-partial")
      return [
        `Hail changed nothing. To have the rest built, write in the issue what is left to do, then remove the ${name(input.labelName, 100)} label and set it again. Close the issue if nothing is.`,
      ];
    return [
      `A maintainer can remove the ${name(input.labelName, 100)} label and set it again to start a new round.`,
    ];
  }
  if (input.reason === "build-split-done")
    return ["Hail does not close this issue. Close it when nothing else is left to do."];
  if (input.reason === "build-no-change")
    return ["Look at the issue and close it if no work remains. Hail does not close it."];
  if (input.state === "done") {
    const evidence = input.plan?.evidence ?? [];
    return [
      evidence.length === 0
        ? "The checked plan found that no work remains."
        : `Evidence: ${evidence
            .slice(0, 5)
            .map(
              (item) =>
                `${name(item.file)} line ${safeCount(item.line)}: ${field(item.quote, [], 240)}`,
            )
            .join("; ")}${evidence.length > 5 ? ` and ${evidence.length - 5} more` : ""}.`,
    ];
  }
  return [
    `Hail goes on by itself when this has passed. To stop it, remove the ${name(input.labelName, 100)} label.`,
  ];
}

/** The ends of a build that nobody understands without what the builder said. */
const OWN_WORDS: ReadonlySet<string> = new Set([
  ...["build-agent-blocked", "build-agent-too-large"],
  ...["build-no-change", "build-no-change-partial", "build-merged"],
]);

/** Render a bounded notice; only command lines constructed here remain active. */
export function renderIssueNotice(input: IssueNoticeInput): string {
  const reason = explainReason(input.reason).sentence;
  const tags = [input.tags.approve, input.tags.answer];
  const lines = [heading(input), "", reason];
  if (input.reason === "build-split-created") {
    const parts = input.partIssues ?? [];
    if (parts.length > 0) {
      lines.push(
        "",
        `Parts: ${parts.map(({ issue }) => (issue === null ? "not created" : `#${String(issue)}`)).join(", ")}.`,
      );
      if (parts.some(({ linked }) => !linked))
        lines.push("Some of them may not show as parts here. Hail keeps their order itself.");
    }
  }
  if (input.reason === "build-part-stopped" && input.ruling?.partNumber !== undefined) {
    lines.push("", `Part ${String(input.ruling.partNumber)} stopped; later parts did not start.`);
  }
  const unnoted = input.state === "stopped" ? input.ruling?.unnoted : undefined;
  if (unnoted !== undefined) {
    lines.push(
      "",
      unnoted.issue === null
        ? `Hail could not read whether an issue for part ${String(unnoted.part)} was created. If there is one, close it when it is not needed.`
        : `Hail had just created #${String(unnoted.issue)} for part ${String(unnoted.part)}. It will not work on it. Close it when it is not needed.`,
    );
  }
  if (input.state === "question") {
    lines.push("", ...shortPlan(input.plan, tags));
    const concerns = input.ruling?.concerns ?? [];
    if (concerns.length > 0) {
      lines.push("Concerns:");
      concerns.slice(0, 10).forEach((concern, index) => {
        lines.push(
          `${index + 1}. ${field(concern.kind, tags, 100)}: ${field(concern.text, tags, 300)}`,
        );
      });
      if (concerns.length > 10) lines.push(`and ${concerns.length - 10} more concerns.`);
    } else lines.push("Concerns: none.");
  } else if (input.state === "done" && input.reason !== "build-merged") {
    lines.push("", ...shortPlan(input.plan, tags));
  }
  const { resultFacts } = input;
  if (resultFacts !== undefined && resultFacts !== null && OWN_WORDS.has(input.reason)) {
    const said = resultFacts.summary.trim();
    lines.push("", "The builder's own words:", `> ${said === "" ? "none" : field(said, tags)}`);
    for (const left of resultFacts.leftOut.slice(0, 5))
      lines.push(">", `> Left out: ${field(left, tags, 300)}`);
  }
  const { pullNumber = null, branch = null } = input;
  if (input.reason === "build-open" && pullNumber !== null)
    lines.push("", `Hail opened #${String(pullNumber)}.`);
  else if (input.reason === "build-pull-goes-on" && pullNumber !== null)
    lines.push("", `Hail goes on with #${String(pullNumber)}.`);
  else if (input.state === "stopped" && pullNumber !== null)
    lines.push("", `Its pull request is #${String(pullNumber)}. Hail leaves it as it is.`);
  else if (input.state === "stopped" && branch !== null)
    lines.push("", `If the branch ${name(branch, 100)} exists, remove it when it is not needed.`);
  const rules = input.state === "stopped" ? (resultFacts?.rules ?? []) : [];
  if (rules.length > 0)
    lines.push(
      "",
      `Rules: ${rules
        .slice(0, 5)
        .map((rule) => name(rule, 60))
        .join(", ")}.`,
    );
  const prefix = lines.join("\n");
  const ending = action(input).join("\n");
  const available = MAX_NOTICE - ending.length - 2;
  const shortened =
    prefix.length <= available ? prefix : `${prefix.slice(0, available - 1).trimEnd()}…`;
  return `${shortened}\n\n${ending}`;
}

/** Short replies for malformed or misplaced approval commands. */
export function issueReplyText(
  code: "build-approve-number" | "build-approve-question" | "build-approve-nothing",
  input: {
    readonly planNumber: number;
    readonly tags: { readonly approve: string; readonly answer: string };
  },
): string {
  const approve =
    input.planNumber === 1 ? input.tags.approve : `${input.tags.approve} ${input.planNumber}`;
  if (code === "build-approve-question")
    return `This plan still has an open question. Write \`${input.tags.answer}\` followed by your answer; approval does not answer it.`;
  if (code === "build-approve-nothing")
    return "There is no approval to record for this issue state.";
  return `To approve this plan, write \`${approve}\` on its own line.`;
}
