/** What Hail writes into the pull request of a build, and into its one commit. */
import type { BuildResultFacts } from "../../core/buildItems.js";
import { defangTags } from "../../util/tags.js";
import { defuseReferences } from "../protocol/defuseReferences.js";
import { field, name, visibleWords } from "./issueNoticeText.js";

/** The placeholders of `build.pr_title`, written `{name}`. */
export const PULL_TITLE_PLACEHOLDERS = ["title", "issue"] as const;

const MAX_ISSUE_TITLE = 120;
const MAX_TITLE = 200;
const MOST_LINES = 20;
const MAX_LINE = 500;
/** A closing word right before a number closes that issue at the merge, whatever the build left open. */
const CLOSES =
  /\b(?:clos(?:e[sd]?|ing)|fix(?:e[sd]|ing)?|resolv(?:e[sd]?|ing)|implement(?:s|ed|ing)?)\b[\s:]*#\d/iu;

/** The one mark that switches off checks without brackets or stars. */
const noSkipLine = (text: string): string => text.replace(/\bskip-checks?\s*:/giu, "skip checks");

/**
 * The title of an issue for a commit message, where a stranger's words can
 * act: a mark in brackets such as `[skip ci]` switches off checks, a number
 * after a closing word closes an issue, and an account name notifies.
 */
export function plainTitle(text: string, tags: readonly string[]): string {
  const flat = defuseReferences(visibleWords(text).replace(/[*`]/gu, ""))
    // Without brackets and stars no code host or build service finds its mark.
    .replace(/[[{<]/gu, "(")
    .replace(/[\]}>]/gu, ")")
    .replace(/#/gu, "")
    // Only a single one inside a word stays, as in an address.
    .replace(/@+/gu, "@")
    .replace(/(^|[^\p{L}\p{N}])@/gu, "$1");
  // Once more: what was taken out can have stood inside a reference. A new step belongs before this one.
  const plain = defangTags(noSkipLine(defuseReferences(flat)), tags)
    .replace(/\s+/gu, " ")
    .trim();
  return Array.from(plain).slice(0, MAX_ISSUE_TITLE).join("").trim();
}

/** The title of the pull request, from the template of the repository. One line, and it closes nothing. */
export function pullTitle(input: {
  readonly template: string;
  readonly issue: number;
  readonly issueTitle: string;
  readonly tags: readonly string[];
}): string {
  const issue = String(input.issue);
  const values: Readonly<Record<string, string>> = {
    title: plainTitle(input.issueTitle, input.tags),
    issue,
  };
  const filled = input.template
    .replace(/\{(title|issue)\}/gu, (whole, key: string) => values[key] ?? whole)
    .replace(/\s+/gu, " ")
    .trim();
  const fits = values["title"] !== "" && Array.from(filled).length <= MAX_TITLE;
  return fits && !CLOSES.test(filled) ? filled : `Change for issue ${issue}`;
}

/** A condition that Hail lifts itself when the required checks prove it, in plain words. */
const PROVED_BY_CHECKS: Readonly<Record<string, string>> = {
  "red-base": "The checks fail on the base branch too.",
  "known-failures": "Some tests fail on the base branch too.",
  "not-proven": "No test that fails without the change could be shown.",
};

const list = (title: string, lines: readonly string[]): string[] => {
  const kept = lines.filter((line) => line !== "").slice(0, MOST_LINES);
  const more = lines.length - kept.length;
  if (kept.length === 0) return [];
  return [
    `${title}\n${[...kept, ...(more > 0 ? [`and ${String(more)} more`] : [])].map((line) => `- ${line}`).join("\n")}`,
  ];
};

/**
 * The description of the pull request. The words of the builder are bounded
 * and hold no reference, link or mark, so the one line of the host is all
 * that can close or name an issue.
 */
export function pullBody(input: {
  readonly issue: number;
  /** Whether the merge may close the issue. See `mayClose`. */
  readonly closes: boolean;
  readonly part: { readonly number: number; readonly parent: number } | null;
  readonly facts: BuildResultFacts;
  /** Of Hail's own making; it finds the pull request again. */
  readonly marker: string;
  readonly tags: readonly string[];
}): string {
  const { facts, tags } = input;
  // A squash can take the description into the commit message, where code is not code.
  const say = (value: string): string => noSkipLine(field(value, tags, MAX_LINE));
  const code = (value: string): string =>
    noSkipLine(
      name(
        visibleWords(value)
          .replace(/\[/gu, "(")
          .replace(/\]/gu, ")")
          .replace(/\*{2,}/gu, "*")
          .replace(/@+(?=[\p{L}\p{N}_-])/gu, "@ ")
          // Only the marker of the host is one, also for whoever searches the text.
          .replace(/<(?=!--)/gu, "< "),
      ),
    );
  const held = facts.holds.filter(({ kind }) => kind === "concern");
  const checks = facts.holds.flatMap(({ kind }) => PROVED_BY_CHECKS[kind] ?? []);
  const { part } = input;
  return [
    `${input.closes ? "Closes" : "Refers to"} #${String(input.issue)}.`,
    ...(input.closes ? [] : ["The merge leaves the issue open."]),
    ...(part === null ? [] : [`Part ${String(part.number)} of #${String(part.parent)}.`]),
    ...(facts.summary.trim() === "" ? [] : [`What the builder says: ${say(facts.summary)}`]),
    ...list("Left out:", facts.leftOut.map(say)),
    ...list(
      "Tests named for the change:",
      facts.tests.map((test) => `${code(test.name)} in ${code(test.file)}`),
    ),
    ...(facts.proof === null ? [] : [`Proof: ${say(facts.proof.reason)}`]),
    ...list("The required checks have to prove this before the merge:", [...new Set(checks)]),
    ...list(
      "A person has to decide before the merge:",
      held.map(({ text }) => say(text)),
    ),
    "Hail built this from the issue and opened it.",
    input.marker,
  ].join("\n\n");
}
